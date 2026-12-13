"""Build a compact, first-paint JSON story summary for the frontend."""

from __future__ import annotations

import argparse
import json
import logging
from pathlib import Path
from typing import Any, Iterable

import pandas as pd

from src.analysis.statistical_tests import chi_square_2x2
from src.export.schemas import canonical_subfield

LOGGER = logging.getLogger(__name__)
GENDER_CONFIDENCE_GATE = 0.95
DEFAULT_MIN_YEAR = 2020


def _clean(value: Any, default: str = "") -> str:
    if value is None or pd.isna(value):
        return default
    text = str(value).strip()
    return text if text else default


def _number(value: Any, default: float = 0.0) -> float:
    if value is None or pd.isna(value):
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    return number if number == number else default


def _integer(value: Any, default: int = 0) -> int:
    number = _number(value, float(default))
    return int(number)


def _read_csv(path: Path) -> pd.DataFrame:
    if not path.is_file():
        LOGGER.warning("Optional CSV is missing: %s", path)
        return pd.DataFrame()
    try:
        return pd.read_csv(path, keep_default_na=False)
    except (FileNotFoundError, pd.errors.EmptyDataError, OSError) as error:
        LOGGER.warning("Could not read %s: %s", path, error)
        return pd.DataFrame()


def _read_parquet(path: Path) -> pd.DataFrame:
    if not path.is_file():
        LOGGER.warning("Optional Parquet file is missing: %s", path)
        return pd.DataFrame()
    try:
        return pd.read_parquet(path)
    except (ImportError, FileNotFoundError, OSError, ValueError) as error:
        LOGGER.warning("Could not read %s: %s", path, error)
        return pd.DataFrame()


def _column(frame: pd.DataFrame, *names: str) -> pd.Series:
    for name in names:
        if name in frame.columns:
            return frame[name]
    return pd.Series("", index=frame.index, dtype="object")


def _first_existing(frame: pd.DataFrame, names: Iterable[str], default: str = "") -> str:
    for name in names:
        if name in frame.columns:
            value = frame[name]
            if not value.empty:
                return _clean(value.iloc[0], default)
    return default


def _normalise_gender(value: Any) -> str:
    gender = _clean(value, "unknown").lower().replace("-", "_").replace(" ", "_")
    if gender in {"female", "male", "non_binary"}:
        return gender
    return "unknown"


def _normalise_country(value: Any) -> str:
    country = _clean(value, "UNKNOWN").upper()
    if country in {"UK", "GBR"}:
        return "GB"
    if len(country) == 2 and country.isalpha():
        return country
    return "UNKNOWN"


def _pct(numerator: int, denominator: int) -> float:
    if denominator <= 0:
        return 0.0
    return round(100.0 * numerator / denominator, 6)


def _gender_counts(frame: pd.DataFrame) -> dict[str, int]:
    if frame.empty:
        return {"female": 0, "male": 0, "non_binary": 0, "unknown": 0}
    if "_gender" in frame.columns:
        gender = frame["_gender"].map(_normalise_gender)
    else:
        gender = _column(frame, "gender", "inferred_gender").map(_normalise_gender)
    if "gender_confidence" in frame.columns:
        confidence = pd.to_numeric(frame["gender_confidence"], errors="coerce").fillna(0.0)
        gender = gender.mask(confidence < GENDER_CONFIDENCE_GATE, "unknown")
    gender_values = gender.astype(str).tolist()
    return {
        label: sum(1 for value in gender_values if value == label)
        for label in ("female", "male", "non_binary", "unknown")
    }


def _load_author_frame(root: Path) -> pd.DataFrame:
    parquet = _read_parquet(root / "frontend" / "public" / "data" / "authors_enriched.parquet")
    if not parquet.empty:
        return parquet
    return _read_csv(root / "data" / "processed" / "arxiv_authors_final.csv")


def _load_paper_frame(root: Path) -> pd.DataFrame:
    parquet = _read_parquet(root / "frontend" / "public" / "data" / "papers.parquet")
    if not parquet.empty:
        return parquet
    return _read_csv(root / "data" / "interim" / "arxiv_papers.csv")


def build_coverage(root: Path, authors: pd.DataFrame, summary: pd.DataFrame) -> list[dict[str, Any]]:
    summary_by_subfield: dict[str, pd.Series] = {}
    if not summary.empty:
        subfield_col = "subfield"
        if subfield_col in summary.columns:
            summary_by_subfield = {
                _clean(row["subfield"]): row
                for row in summary.to_dict(orient="records")
                if _clean(row["subfield"])
            }

    if not authors.empty:
        subfield_series = _column(authors, "subfield").map(
            lambda value: canonical_subfield(_clean(value, "unknown"))
        )
        subfields = sorted({value for value in subfield_series if value and value != "unknown"})
        author_data = authors.copy()
        author_data["_subfield"] = subfield_series
        author_data["_gender"] = _column(author_data, "gender", "inferred_gender").map(_normalise_gender)
        if "gender_confidence" in author_data.columns:
            confidence = pd.to_numeric(author_data["gender_confidence"], errors="coerce").fillna(0.0)
            author_data["_gender"] = author_data["_gender"].mask(
                confidence < GENDER_CONFIDENCE_GATE, "unknown"
            )
    else:
        subfields = sorted(summary_by_subfield)
        author_data = pd.DataFrame()

    coverage: list[dict[str, Any]] = []
    for subfield in subfields:
        if author_data.empty:
            row = summary_by_subfield[subfield]
            known_count = _integer(row.get("known_author_count", 0))
            total_count = _integer(row.get("total_author_count", row.get("known_author_count", 0)))
            female_pct = _number(row.get("first_author_female_pct", row.get("female_pct", 0.0)))
            male_pct = max(0.0, 100.0 - female_pct) if total_count else 0.0
            unknown_pct = _number(row.get("unknown_pct", 0.0))
        else:
            frame = author_data[author_data["_subfield"].eq(subfield)]
            counts = _gender_counts(frame)
            total_count = len(frame)
            known_count = counts["female"] + counts["male"] + counts["non_binary"]
            female_pct = _pct(counts["female"], total_count)
            male_pct = _pct(counts["male"], total_count)
            unknown_pct = _pct(counts["unknown"], total_count)

        summary_row = summary_by_subfield.get(subfield)
        macro_cluster = ""
        if summary_row is not None:
            macro_cluster = _clean(summary_row.get("macro_cluster"), "")
        elif not authors.empty:
            matches = author_data.loc[author_data["_subfield"].eq(subfield), "macro_cluster"]
            macro_cluster = _clean(matches.iloc[0], "unknown") if not matches.empty else "unknown"

        coverage.append({
            "subfield": subfield,
            "macro_cluster": macro_cluster or "unknown",
            "female_pct": round(female_pct, 6),
            "male_pct": round(male_pct, 6),
            "unknown_pct": round(unknown_pct, 6),
            "known_count": known_count,
            "total_count": total_count,
        })
    return coverage


def build_segregation(
    root: Path, authors: pd.DataFrame
) -> dict[str, Any]:
    contrast_path = root / "data" / "processed" / "macro_cluster_contrast.csv"
    contrast = _read_csv(contrast_path)
    macro_averages: dict[str, float] = {}
    chi_square_tests: list[dict[str, Any]] = []

    if not contrast.empty:
        row = contrast.iloc[0]
        macro_averages = {
            "applied_socio_technical": round(
                _number(row.get("applied_female_rate", 0.0)) * 100
                if _number(row.get("applied_female_rate", 0.0)) <= 1
                else _number(row.get("applied_female_rate", 0.0)),
                6,
            ),
            "core_infrastructure": round(
                _number(row.get("core_female_rate", 0.0)) * 100
                if _number(row.get("core_female_rate", 0.0)) <= 1
                else _number(row.get("core_female_rate", 0.0)),
                6,
            ),
            "rate_difference": round(
                _number(row.get("rate_difference", 0.0)) * 100
                if abs(_number(row.get("rate_difference", 0.0))) <= 1
                else _number(row.get("rate_difference", 0.0)),
                6,
            ),
        }

    if not macro_averages and not authors.empty:
        author_data = authors.copy()
        author_data["_gender"] = _column(author_data, "gender", "inferred_gender").map(_normalise_gender)
        for cluster in ("applied_socio_technical", "core_infrastructure"):
            frame = author_data[_column(author_data, "macro_cluster").eq(cluster)]
            counts = _gender_counts(frame.rename(columns={"_gender": "gender"}))
            known = counts["female"] + counts["male"] + counts["non_binary"]
            macro_averages[cluster] = _pct(counts["female"], known)
        macro_averages["rate_difference"] = round(
            macro_averages["applied_socio_technical"]
            - macro_averages["core_infrastructure"],
            6,
        )

    chi_path = root / "data" / "processed" / "subfield_chi_square_tests.csv"
    chi = _read_csv(chi_path)
    if not chi.empty:
        for row in chi.to_dict(orient="records"):
            chi_square_tests.append({
                "author_order": _clean(row.get("author_order"), "unknown"),
                "chi2_statistic": _number(row.get("chi2_statistic")),
                "p_value": _number(row.get("p_value")),
                "degrees_of_freedom": _integer(row.get("degrees_of_freedom")),
                "subfield_count": _integer(row.get("subfield_count")),
            })

    contrast_stats: dict[str, Any] = {}
    if not contrast.empty:
        row = contrast.iloc[0]
        contrast_stats = {
            "z_statistic": _number(row.get("z_statistic")),
            "p_value": _number(row.get("p_value")),
            "applied_known_first_authors": _integer(row.get("applied_known_first_authors")),
            "core_known_first_authors": _integer(row.get("core_known_first_authors")),
        }

    return {
        "macro_cluster_averages": macro_averages,
        "chi_square_tests": chi_square_tests,
        "contrast": contrast_stats,
    }


def build_pipeline_dropoff(
    root: Path, authors: pd.DataFrame | None = None
) -> list[dict[str, Any]]:
    representation = _read_csv(
        root / "data" / "processed" / "subfield_representation_summary.csv"
    )
    notes: dict[str, str] = {}
    if not representation.empty and "subfield" in representation.columns:
        for row in representation.to_dict(orient="records"):
            subfield = canonical_subfield(_clean(row.get("subfield")))
            if subfield:
                notes[subfield] = _clean(
                    row.get("hypothesized_female_representation"),
                    "No cohort note available",
                )

    if authors is not None and not authors.empty and "author_order" in authors.columns:
        frame = authors.copy()
        frame["_subfield"] = _column(frame, "subfield").map(
            lambda value: canonical_subfield(_clean(value, "unknown"))
        )
        frame["_gender"] = _column(frame, "gender", "inferred_gender").map(_normalise_gender)
        if "gender_confidence" in frame.columns:
            confidence = pd.to_numeric(frame["gender_confidence"], errors="coerce").fillna(0.0)
            frame["_gender"] = frame["_gender"].mask(confidence < GENDER_CONFIDENCE_GATE, "unknown")
        frame["_order"] = _column(frame, "author_order").map(lambda v: _clean(v).lower())
        known = frame[frame["_gender"].isin({"female", "male"}) & frame["_order"].isin({"first", "last"})]
        result: list[dict[str, Any]] = []
        for subfield in sorted(s for s in known["_subfield"].unique() if s and s != "unknown"):
            sub = known[known["_subfield"].eq(subfield)]
            first_sub = sub[sub["_order"].eq("first")]
            last_sub = sub[sub["_order"].eq("last")]
            f_first = int(first_sub["_gender"].eq("female").sum())
            m_first = int(first_sub["_gender"].eq("male").sum())
            f_last = int(last_sub["_gender"].eq("female").sum())
            m_last = int(last_sub["_gender"].eq("male").sum())
            n_first = f_first + m_first
            n_last = f_last + m_last
            if n_first == 0 or n_last == 0:
                continue
            p_first = f_first / n_first
            p_last = f_last / n_last
            _, p_value = chi_square_2x2([[f_first, m_first], [f_last, m_last]])
            result.append({
                "subfield": subfield,
                "p_first": round(p_first, 6),
                "p_last": round(p_last, 6),
                "delta": round(p_first - p_last, 6),
                "p_value": round(float(p_value), 6),
                "cohort_notes": notes.get(subfield),
            })
        if result:
            return result

    path = root / "data" / "processed" / "seniority_dropoff.csv"
    dropoff = _read_csv(path)
    if dropoff.empty:
        return []

    result = []
    for row in dropoff.to_dict(orient="records"):
        subfield = canonical_subfield(_clean(row.get("subfield"), "unknown"))
        result.append({
            "subfield": subfield,
            "p_first": _number(row.get("p_first")),
            "p_last": _number(row.get("p_last")),
            "delta": _number(row.get("delta")),
            "p_value": _number(row.get("p_value")),
            "cohort_notes": notes.get(subfield),
        })
    return result


def build_country_summary(authors: pd.DataFrame) -> dict[str, dict[str, Any]]:
    if authors.empty:
        return {}

    frame = authors.copy()
    countries = _column(frame, "country_code", "country")
    frame["country_code"] = countries.map(_normalise_country).astype("object")
    frame["subfield"] = _column(frame, "subfield").map(
        lambda value: canonical_subfield(_clean(value, "unknown"))
    ).astype("object")
    frame["_gender"] = _column(frame, "gender", "inferred_gender").map(_normalise_gender)
    if "gender_confidence" in frame.columns:
        confidence = pd.to_numeric(frame["gender_confidence"], errors="coerce").fillna(0.0)
        frame["_gender"] = frame["_gender"].mask(confidence < GENDER_CONFIDENCE_GATE, "unknown")

    # Expand multi-affiliation rows via all_countries so whole & fractional counts are accurate
    expanded_rows: list[dict[str, Any]] = []
    for row in frame.to_dict(orient="records"):
        all_raw = _clean(row.get("all_countries"), "")
        if all_raw:
            row_countries = [
                _normalise_country(c)
                for c in all_raw.split("|")
                if _normalise_country(c) not in {"", "UNKNOWN"}
            ]
        else:
            primary = _normalise_country(row.get("country_code"))
            row_countries = [primary] if primary not in {"", "UNKNOWN"} else []
        row_countries = list(dict.fromkeys(row_countries))
        if not row_countries:
            continue
        weight = 1.0 / len(row_countries)
        for code in row_countries:
            expanded_rows.append({**row, "country_code": code, "_frac_weight": weight})

    if not expanded_rows:
        return {}
    exp = pd.DataFrame(expanded_rows)
    if "paper_id" in exp.columns:
        paper_weight_sum = exp.groupby("paper_id")["_frac_weight"].transform("sum")
        exp["_paper_frac_weight"] = exp["_frac_weight"] / paper_weight_sum.where(
            paper_weight_sum > 0, 1.0
        )
    else:
        exp["_paper_frac_weight"] = 0.0

    grouped_subfields = exp.groupby(
        ["country_code", "subfield"], sort=False, observed=True
    )
    subfield_counts = grouped_subfields.agg(author_count=("subfield", "size"))
    subfield_counts["paper_count"] = (
        grouped_subfields["paper_id"].nunique()
        if "paper_id" in exp.columns
        else 0
    )

    result: dict[str, dict[str, Any]] = {}
    for country in sorted(exp["country_code"].unique()):
        country_frame = exp[exp["country_code"].eq(country)]
        gender_counts = _gender_counts(country_frame)
        author_count = len(country_frame)
        frac_author_count = round(float(country_frame["_frac_weight"].sum()), 2)
        paper_count = (
            country_frame["paper_id"].nunique()
            if "paper_id" in country_frame.columns
            else 0
        )
        frac_paper_count = round(float(country_frame["_paper_frac_weight"].sum()), 2)

        binary_mask = country_frame["_gender"].isin({"female", "male"})
        frac_female = float(
            country_frame.loc[country_frame["_gender"].eq("female"), "_frac_weight"].sum()
        )
        frac_binary = float(country_frame.loc[binary_mask, "_frac_weight"].sum())
        female_fractional_pct = (
            round(100.0 * frac_female / frac_binary, 4) if frac_binary > 0 else 0.0
        )

        if "country_source" in country_frame.columns:
            src_series = country_frame["country_source"].astype(str).str.lower()
            ror_count = int(
                src_series.isin({"openalex_ror", "openalex_raw_ror_v2", "arxiv_html_author_ror", "arxiv_html_paper_ror"}).sum()
            )
            html_count = int(src_series.str.startswith("arxiv_html").sum())
            tld_count = int(src_series.str.contains("email").sum())
            # Fall back to has_ror when country_source was not populated
            if ror_count == 0 and "has_ror" in country_frame.columns:
                ror_count = int(country_frame["has_ror"].fillna(False).astype(bool).sum())
        else:
            html_count = 0
            if "has_ror" in country_frame.columns:
                ror_count = int(country_frame["has_ror"].fillna(False).astype(bool).sum())
            else:
                ror_series = _column(country_frame, "ror_id", "ror")
                ror_count = int(
                    ror_series.map(
                        lambda value: bool(_clean(value) and _clean(value).upper() not in {"UNKNOWN", "N/A", "NA"})
                    ).sum()
                )
            if "tld" in country_frame.columns:
                tld_series = _column(country_frame, "tld")
                tld_count = int(tld_series.map(lambda value: bool(_clean(value))).sum())
            elif "top_level_domain" in country_frame.columns:
                tld_series = _column(country_frame, "top_level_domain")
                tld_count = int(tld_series.map(lambda value: bool(_clean(value))).sum())
            else:
                tld_count = max(0, author_count - ror_count)

        country_subfields = subfield_counts.xs(country, level="country_code")
        country_subfields = country_subfields.loc[
            country_subfields.index != "unknown"
        ].sort_values(
            ["paper_count", "author_count"],
            ascending=[False, False],
            kind="stable",
        )
        top_subfields = [
            {
                "subfield": subfield,
                "label": subfield.replace("_", " "),
                "paper_count": int(row["paper_count"]),
                "share_pct": round(
                    100.0 * int(row["paper_count"]) / paper_count, 1
                )
                if paper_count
                else 0.0,
            }
            for subfield, row in country_subfields.head(4).iterrows()
        ]

        age_series = _column(country_frame, "academic_cohort")
        ages = age_series.map(lambda value: _clean(value, "unknown").lower())
        ages_5yr = _column(country_frame, "academic_cohort_5yr").map(
            lambda value: _clean(value, "unknown").lower()
        )
        if "academic_age" in country_frame.columns:
            numeric_ages = pd.to_numeric(country_frame["academic_age"], errors="coerce")
            for index, age in numeric_ages.items():
                if pd.isna(age) or age < 0:
                    continue
                cohort = "junior" if age <= 3 else "mid" if age <= 7 else "senior"
                if index in ages.index and ages.loc[index] in {"", "unknown"}:
                    ages.loc[index] = cohort
                cohort5 = (
                    "0-4"
                    if age <= 4
                    else "5-9"
                    if age <= 9
                    else "10-14"
                    if age <= 14
                    else "15+"
                )
                if index in ages_5yr.index and ages_5yr.loc[index] in {"", "unknown"}:
                    ages_5yr.loc[index] = cohort5

        result[country] = {
            "paper_count": int(paper_count),
            "author_count": author_count,
            "fractional_author_count": frac_author_count,
            "fractional_paper_count": frac_paper_count,
            "ror_share": _pct(ror_count, author_count),
            "html_share": _pct(html_count, author_count),
            "tld_share": _pct(tld_count, author_count),
            "unknown_pct": _pct(gender_counts["unknown"], author_count),
            "female_pct": _pct(gender_counts["female"], author_count),
            "female_fractional_pct": female_fractional_pct,
            "male_pct": _pct(gender_counts["male"], author_count),
            "top_subfields": top_subfields,
            "academic_age_breakdown": {
                "junior": int(ages.eq("junior").sum()),
                "mid": int(ages.eq("mid").sum()),
                "senior": int(ages.eq("senior").sum()),
            },
            "academic_age_5yr_breakdown": {
                "0-4": int(ages_5yr.eq("0-4").sum()),
                "5-9": int(ages_5yr.eq("5-9").sum()),
                "10-14": int(ages_5yr.eq("10-14").sum()),
                "15+": int(ages_5yr.eq("15+").sum()),
            },
        }
    return result


def build_alphabetical_summary(root: Path, authors: pd.DataFrame) -> list[dict[str, Any]]:
    alpha_csv = _read_csv(root / "data" / "processed" / "alphabetical_order_sensitivity.csv")
    if not alpha_csv.empty:
        return [
            {
                "subfield": canonical_subfield(_clean(row.get("subfield"), "unknown")),
                "multi_author_papers": _integer(row.get("multi_author_papers", 0)),
                "observed_alpha_pct": _number(row.get("observed_alpha_pct", 0.0)),
                "expected_random_alpha_pct": _number(row.get("expected_random_alpha_pct", 0.0)),
                "excess_intentional_alpha_pct": _number(row.get("excess_intentional_alpha_pct", 0.0)),
            }
            for row in alpha_csv.to_dict(orient="records")
            if _clean(row.get("subfield"))
        ]
    if authors.empty or "is_paper_alphabetical" not in authors.columns or "paper_id" not in authors.columns:
        return []
    frame = authors.copy()
    frame["_subfield"] = _column(frame, "subfield").map(
        lambda v: canonical_subfield(_clean(v, "unknown"))
    )
    paper_level = frame.drop_duplicates(subset=["paper_id", "_subfield"])
    rows: list[dict[str, Any]] = []
    for subfield, grp in paper_level.groupby("_subfield", sort=True):
        if not subfield or subfield == "unknown":
            continue
        obs_pct = round(100.0 * float(grp["is_paper_alphabetical"].fillna(False).astype(bool).mean()), 2)
        rows.append(
            {
                "subfield": str(subfield),
                "multi_author_papers": int(len(grp)),
                "observed_alpha_pct": obs_pct,
                "expected_random_alpha_pct": 0.0,
                "excess_intentional_alpha_pct": 0.0,
            }
        )
    return rows


def build_story_summary(project_root: str | Path = ".") -> dict[str, Any]:
    root = Path(project_root)
    authors = _load_author_frame(root)
    papers = _load_paper_frame(root)

    representation = _read_csv(
        root / "data" / "processed" / "subfield_representation_summary.csv"
    )
    authors_output = root / "frontend" / "public" / "data" / "authors_enriched.parquet"
    papers_output = root / "frontend" / "public" / "data" / "papers.parquet"

    if not authors.empty:
        author_gender = _gender_counts(authors)
        total_authors = len(authors)
        overall_unknown_pct = _pct(author_gender["unknown"], total_authors)
        c_series = _column(authors, "country_code", "country").map(_normalise_country)
        country_coverage_pct = round(100.0 * float(c_series.ne("UNKNOWN").mean()), 2)
        age_series = pd.to_numeric(
            authors["academic_age"] if "academic_age" in authors.columns else pd.Series(-1, index=authors.index),
            errors="coerce",
        ).fillna(-1)
        age_coverage_pct = round(100.0 * float(age_series.ge(0).mean()), 2)
    else:
        total_authors = 0
        overall_unknown_pct = 0.0
        country_coverage_pct = 0.0
        age_coverage_pct = 0.0

    if not papers.empty:
        paper_id_column = "paper_id" if "paper_id" in papers.columns else None
        total_papers = int(papers[paper_id_column].nunique()) if paper_id_column else len(papers)
    else:
        total_papers = 0

    date_start = "2020-01-01"
    date_end = "present"
    if not papers.empty and "publication_date" in papers.columns:
        valid_dates = sorted(
            _clean(value) for value in papers["publication_date"].tolist() if _clean(value)
        )
        if valid_dates:
            date_start = valid_dates[0]
            date_end = valid_dates[-1]
    elif not authors.empty and "publication_year" in authors.columns:
        years = pd.to_numeric(authors["publication_year"], errors="coerce").dropna().astype(int)
        if not years.empty:
            date_start = f"{int(years.min())}-01-01"
            date_end = f"{int(years.max())}-12-31"

    summary = {
        "corpusMeta": {
            "date_window": {
                "start": date_start,
                "end": date_end,
            },
            "total_papers": total_papers,
            "total_authors": total_authors,
            "overall_unknown_pct": overall_unknown_pct,
            "overall_unknown_rate": overall_unknown_pct / 100.0,
            "country_coverage_pct": country_coverage_pct,
            "age_coverage_pct": age_coverage_pct,
            "gender_engine": "nomquamgender",
            "gender_confidence_gate": GENDER_CONFIDENCE_GATE,
            "gender_confidence_gate_p": GENDER_CONFIDENCE_GATE,
            "parquet_file_sizes": {
                "authors_enriched": int(authors_output.stat().st_size) if authors_output.is_file() else 0,
                "papers": int(papers_output.stat().st_size) if papers_output.is_file() else 0,
            },
        },
        "coverageBySubfield": build_coverage(root, authors, representation),
        "segregation": build_segregation(root, authors),
        "pipelineDropoff": build_pipeline_dropoff(root, authors),
        "countrySummary": build_country_summary(authors),
        "alphabeticalSummary": build_alphabetical_summary(root, authors),
    }
    return summary


def write_story_summary(
    project_root: str | Path = ".",
    output_path: str | Path | None = None,
) -> Path:
    root = Path(project_root)
    destination = (
        Path(output_path)
        if output_path is not None
        else root / "frontend" / "public" / "data" / "story_summary.json"
    )
    destination.parent.mkdir(parents=True, exist_ok=True)
    payload = build_story_summary(root)
    destination.write_text(
        json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    LOGGER.info("Wrote story summary -> %s", destination)
    return destination


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Export the pre-aggregated frontend story payload."
    )
    parser.add_argument(
        "--project-root",
        type=Path,
        default=Path.cwd(),
        help="Project root containing processed data and frontend data.",
    )
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    destination = write_story_summary(args.project_root, args.output)
    country_summary = json.loads(
        destination.read_text(encoding="utf-8")
    )["countrySummary"]
    print("Country top subfields (distinct paper counts):")
    for country in ("US", "CN", "IN", "GB", "DE"):
        rows = country_summary.get(country, {}).get("top_subfields", [])
        top = ", ".join(
            f"{row['subfield']} ({row['paper_count']})" for row in rows[:3]
        )
        print(f"  {country}: {top or 'none'}")


if __name__ == "__main__":
    main()
