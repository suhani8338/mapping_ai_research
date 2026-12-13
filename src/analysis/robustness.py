"""Peer-review robustness tables for gender sensitivity, fractional country counting, academic age, alphabetical ordering, and audit metrics."""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Any

import pandas as pd

from src.analysis.statistical_tests import (
    expected_random_alphabetical_prob,
    is_alphabetical_authors,
)
from src.validation.evaluation_metrics import santamaria_audit_metrics


def _female_prob_series(authors: pd.DataFrame) -> pd.Series:
    if "female_prob" in authors.columns:
        return pd.to_numeric(authors["female_prob"], errors="coerce")
    gender_col = "inferred_gender" if "inferred_gender" in authors.columns else "gender"
    conf_col = "confidence" if "confidence" in authors.columns else "gender_confidence"
    genders = authors[gender_col].astype(str).str.lower()
    confs = pd.to_numeric(authors[conf_col], errors="coerce")
    probs = pd.Series(math.nan, index=authors.index, dtype="float64")
    probs = probs.mask(genders.eq("female") & confs.notna(), confs)
    probs = probs.mask(genders.eq("male") & confs.notna(), 1.0 - confs)
    return probs


def _effective_binary_at_gate(
    authors: pd.DataFrame, female_probs: pd.Series, gate: float
) -> pd.Series:
    gender_col = "inferred_gender" if "inferred_gender" in authors.columns else "gender"
    conf_col = "confidence" if "confidence" in authors.columns else "gender_confidence"
    raw_gender = authors[gender_col].astype(str).str.lower()
    confs = pd.to_numeric(authors[conf_col], errors="coerce").fillna(0.0)

    labels = pd.Series("unknown", index=authors.index, dtype="object")
    # Preserve Tier 1 explicit pronoun non-binary / binary labels where confidence == 1.0
    if "validation_tier" in authors.columns:
        tier1 = pd.to_numeric(authors["validation_tier"], errors="coerce").fillna(0).eq(1)
        labels = labels.mask(tier1 & raw_gender.isin(["female", "male", "non_binary"]), raw_gender)

    has_prob = female_probs.notna() & labels.eq("unknown")
    labels = labels.mask(has_prob & (female_probs >= gate), "female")
    labels = labels.mask(has_prob & ((1.0 - female_probs) >= gate), "male")

    fallback = (~has_prob) & labels.eq("unknown") & confs.ge(gate) & raw_gender.isin(["female", "male"])
    labels = labels.mask(fallback, raw_gender)
    return labels


def build_gender_sensitivity_table(
    authors: pd.DataFrame,
    *,
    thresholds: Sequence[float] = (0.90, 0.95),
) -> pd.DataFrame:
    """Compare female share and unknown rates across confidence gates, fractional weights, and country strata."""
    if authors.empty:
        return pd.DataFrame(
            columns=[
                "stratum_type",
                "stratum",
                "total_authors",
                "fractional_n",
                "fractional_female_pct",
            ]
        )

    female_probs = _female_prob_series(authors)
    gated_labels = {
        float(gate): _effective_binary_at_gate(authors, female_probs, float(gate))
        for gate in thresholds
    }

    def _summarize(stratum_type: str, stratum_name: str, idx: pd.Index) -> dict[str, Any]:
        total = len(idx)
        probs = female_probs.loc[idx].dropna()
        row: dict[str, Any] = {
            "stratum_type": stratum_type,
            "stratum": stratum_name,
            "total_authors": total,
            "fractional_n": int(len(probs)),
            "fractional_female_pct": (
                round(float(probs.mean()) * 100.0, 4) if len(probs) else math.nan
            ),
        }
        for gate, labels in gated_labels.items():
            tag = f"p{int(round(gate * 100))}"
            sub = labels.loc[idx]
            f_cnt = int(sub.eq("female").sum())
            m_cnt = int(sub.eq("male").sum())
            known = f_cnt + m_cnt
            row[f"{tag}_known_count"] = known
            row[f"{tag}_female_pct"] = (
                round(100.0 * f_cnt / known, 4) if known else math.nan
            )
            row[f"{tag}_unknown_pct"] = (
                round(100.0 * (total - known) / total, 4) if total else math.nan
            )
        return row

    rows: list[dict[str, Any]] = [_summarize("overall", "all", authors.index)]
    if "subfield" in authors.columns:
        for subfield, grp in authors.groupby("subfield", sort=True, observed=True):
            rows.append(_summarize("subfield", str(subfield), grp.index))
    if "macro_cluster" in authors.columns:
        for cluster, grp in authors.groupby("macro_cluster", sort=True, observed=True):
            rows.append(_summarize("macro_cluster", str(cluster), grp.index))

    country_col = "country" if "country" in authors.columns else "country_code"
    if country_col in authors.columns:
        for country, grp in authors.groupby(country_col, sort=True, observed=True):
            code = str(country).strip().upper() or "UNKNOWN"
            if len(grp) >= 5 or code == "UNKNOWN":
                rows.append(_summarize("country", code, grp.index))

    return pd.DataFrame(rows)


def build_country_representation_summary(authors: pd.DataFrame) -> pd.DataFrame:
    """Compute whole and author-level fractional country counts plus attribution provenance."""
    columns = [
        "country_code",
        "whole_author_count",
        "fractional_author_count",
        "whole_paper_count",
        "fractional_paper_count",
        "known_gender_whole",
        "female_whole_pct",
        "female_fractional_pct",
        "unknown_gender_pct",
        "openalex_ror_count",
        "arxiv_html_count",
        "email_count",
    ]
    if authors.empty:
        return pd.DataFrame(columns=columns)

    gender_col = "inferred_gender" if "inferred_gender" in authors.columns else "gender"
    country_col = "country" if "country" in authors.columns else "country_code"
    source_col = "country_source" if "country_source" in authors.columns else None

    expanded: list[dict[str, Any]] = []
    for row in authors.to_dict(orient="records"):
        all_raw = str(row.get("all_countries") or "").strip()
        if all_raw:
            countries = [c.strip().upper() for c in all_raw.split("|") if c.strip()]
        else:
            primary = str(row.get(country_col) or "UNKNOWN").strip().upper()
            countries = [primary] if primary else ["UNKNOWN"]
        countries = list(dict.fromkeys(countries)) or ["UNKNOWN"]
        weight = 1.0 / len(countries) if countries != ["UNKNOWN"] else 1.0
        gender = str(row.get(gender_col) or "unknown").strip().lower()
        source = str(row.get(source_col) or "unknown").strip().lower() if source_col else "unknown"
        paper_id = str(row.get("paper_id") or "")
        for code in countries:
            expanded.append(
                {
                    "country_code": code,
                    "paper_id": paper_id,
                    "weight": weight,
                    "gender": gender,
                    "source": source,
                }
            )

    exp_df = pd.DataFrame(expanded)
    # Fractional paper weights: each paper sums to 1.0 across its authors' country weights
    paper_totals = exp_df.groupby("paper_id")["weight"].transform("sum")
    exp_df["paper_frac_weight"] = exp_df["weight"] / paper_totals.where(paper_totals > 0, 1.0)

    rows: list[dict[str, Any]] = []
    for code, grp in exp_df.groupby("country_code", sort=True):
        whole_authors = int(len(grp))
        frac_authors = float(grp["weight"].sum())
        whole_papers = int(grp["paper_id"].nunique())
        frac_papers = float(grp["paper_frac_weight"].sum())

        binary = grp[grp["gender"].isin(["female", "male"])]
        f_whole = int(binary["gender"].eq("female").sum())
        known_whole = int(len(binary))
        f_frac = float(binary.loc[binary["gender"].eq("female"), "weight"].sum())
        known_frac = float(binary["weight"].sum())
        unknown_cnt = int(grp["gender"].eq("unknown").sum())

        src = grp["source"]
        rows.append(
            {
                "country_code": str(code),
                "whole_author_count": whole_authors,
                "fractional_author_count": round(frac_authors, 4),
                "whole_paper_count": whole_papers,
                "fractional_paper_count": round(frac_papers, 4),
                "known_gender_whole": known_whole,
                "female_whole_pct": round(100.0 * f_whole / known_whole, 4) if known_whole else math.nan,
                "female_fractional_pct": round(100.0 * f_frac / known_frac, 4) if known_frac else math.nan,
                "unknown_gender_pct": round(100.0 * unknown_cnt / whole_authors, 4) if whole_authors else math.nan,
                "openalex_ror_count": int(src.str.startswith("openalex").sum()),
                "arxiv_html_count": int(src.str.startswith("arxiv_html").sum()),
                "email_count": int(src.str.contains("email").sum()),
            }
        )

    return pd.DataFrame(rows, columns=columns).sort_values(
        "fractional_author_count", ascending=False
    ).reset_index(drop=True)


def build_academic_age_robustness(authors: pd.DataFrame) -> pd.DataFrame:
    """Summarize continuous academic age, 3 cohort schemes, plausibility flags, and ORCID subset."""
    if authors.empty:
        return pd.DataFrame()

    gender_col = "inferred_gender" if "inferred_gender" in authors.columns else "gender"

    def _summarize(stratum: str, frame: pd.DataFrame) -> dict[str, Any]:
        ages = pd.to_numeric(frame.get("academic_age", pd.Series(-1, index=frame.index)), errors="coerce").fillna(-1)
        valid_mask = ages >= 0
        valid_ages = ages[valid_mask]
        cohorts_legacy = frame.get("academic_cohort", pd.Series("unknown", index=frame.index)).astype(str).str.lower()
        cohorts_5yr = frame.get("academic_cohort_5yr", pd.Series("unknown", index=frame.index)).astype(str).str.lower()
        cohorts_rg = frame.get("academic_cohort_rg2020", pd.Series("unknown", index=frame.index)).astype(str).str.lower()
        flags = frame.get("age_plausibility_flag", pd.Series("none", index=frame.index)).astype(str).str.lower()
        orcids = frame.get("orcid", pd.Series("UNKNOWN", index=frame.index)).astype(str)
        orcid_frame = frame[orcids.ne("UNKNOWN") & orcids.ne("") & valid_mask]
        orcid_binary = orcid_frame[orcid_frame[gender_col].astype(str).str.lower().isin(["female", "male"])]

        return {
            "subfield": stratum,
            "total_authors": int(len(frame)),
            "known_age_count": int(valid_mask.sum()),
            "age_coverage_pct": round(100.0 * valid_mask.mean(), 4) if len(frame) else math.nan,
            "median_age": round(float(valid_ages.median()), 2) if len(valid_ages) else math.nan,
            "iqr_p25_age": round(float(valid_ages.quantile(0.25)), 2) if len(valid_ages) else math.nan,
            "iqr_p75_age": round(float(valid_ages.quantile(0.75)), 2) if len(valid_ages) else math.nan,
            "legacy_junior_0_3": int(cohorts_legacy.eq("junior").sum()),
            "legacy_mid_4_7": int(cohorts_legacy.eq("mid").sum()),
            "legacy_senior_8plus": int(cohorts_legacy.eq("senior").sum()),
            "cohort_5yr_0_4": int(cohorts_5yr.eq("0-4").sum()),
            "cohort_5yr_5_9": int(cohorts_5yr.eq("5-9").sum()),
            "cohort_5yr_10_14": int(cohorts_5yr.eq("10-14").sum()),
            "cohort_5yr_15plus": int(cohorts_5yr.eq("15+").sum()),
            "rg2020_junior_lt5": int(cohorts_rg.eq("junior").sum()),
            "rg2020_early_5_14": int(cohorts_rg.eq("early_career").sum()),
            "rg2020_mid_15_29": int(cohorts_rg.eq("mid_career").sum()),
            "rg2020_late_30plus": int(cohorts_rg.eq("late_career").sum()),
            "flag_sentinel_1900": int(flags.eq("sentinel_1900_filtered").sum()),
            "flag_pre_1960": int(flags.eq("pre_1960_filtered").sum()),
            "flag_homonym_span_gt50": int(flags.eq("implausible_homonym_suspect").sum()),
            "flag_negative_age": int(flags.eq("negative_age_and_error").sum()),
            "flag_arxiv_left_censored": int(flags.eq("left_censored_arxiv").sum()),
            "orcid_known_age_count": int(len(orcid_frame)),
            "orcid_female_pct": (
                round(100.0 * float(orcid_binary[gender_col].astype(str).str.lower().eq("female").mean()), 4)
                if len(orcid_binary)
                else math.nan
            ),
        }

    rows = [_summarize("all", authors)]
    if "subfield" in authors.columns:
        for subfield, grp in authors.groupby("subfield", sort=True, observed=True):
            rows.append(_summarize(str(subfield), grp))
    return pd.DataFrame(rows)


def build_alphabetical_order_sensitivity(
    authors: pd.DataFrame,
    papers: pd.DataFrame,
) -> pd.DataFrame:
    """Measure observed vs. 1/n! expected alphabetical authorship and seniority drop-off sensitivity."""
    if authors.empty or papers.empty:
        return pd.DataFrame()

    gender_col = "inferred_gender" if "inferred_gender" in authors.columns else "gender"
    paper_alpha: dict[tuple[str, str], tuple[bool, int]] = {}
    for row in papers.to_dict(orient="records"):
        pid = str(row.get("paper_id") or "")
        sub = str(row.get("subfield") or "")
        raw_authors = str(row.get("authors") or "")
        names = [n.strip() for n in raw_authors.split("|") if n.strip()]
        n_auth = len(names)
        is_alpha = (
            bool(row["is_paper_alphabetical"])
            if "is_paper_alphabetical" in row and pd.notna(row["is_paper_alphabetical"])
            else is_alphabetical_authors(names)
        )
        paper_alpha[(pid, sub)] = (is_alpha, n_auth)

    work_authors = authors.copy()
    if "is_paper_alphabetical" not in work_authors.columns:
        work_authors["is_paper_alphabetical"] = [
            paper_alpha.get((str(pid), str(sub)), (False, 0))[0]
            for pid, sub in zip(work_authors["paper_id"], work_authors["subfield"])
        ]

    rows: list[dict[str, Any]] = []
    for subfield, sub_papers in papers.groupby("subfield", sort=True, observed=True):
        multi_alpha = 0
        multi_total = 0
        expected_sum = 0.0
        for row in sub_papers.to_dict(orient="records"):
            pid = str(row.get("paper_id") or "")
            is_alpha, n_auth = paper_alpha.get((pid, str(subfield)), (False, 0))
            if n_auth >= 2:
                multi_total += 1
                if is_alpha:
                    multi_alpha += 1
                expected_sum += expected_random_alphabetical_prob(n_auth)
        obs_rate = multi_alpha / multi_total if multi_total else math.nan
        exp_rate = expected_sum / multi_total if multi_total else math.nan
        excess_rate = (
            max(0.0, (obs_rate - exp_rate) / (1.0 - exp_rate))
            if multi_total and exp_rate < 1.0
            else math.nan
        )

        sub_auth = work_authors[work_authors["subfield"].astype(str).eq(str(subfield))]

        def _role_rates(frame: pd.DataFrame) -> tuple[float, float, float]:
            binary = frame[frame[gender_col].astype(str).str.lower().isin(["female", "male"])]
            first = binary[binary["author_order"].astype(str).str.lower().eq("first")]
            last = binary[binary["author_order"].astype(str).str.lower().eq("last")]
            p_f = float(first[gender_col].astype(str).str.lower().eq("female").mean()) if len(first) else math.nan
            p_l = float(last[gender_col].astype(str).str.lower().eq("female").mean()) if len(last) else math.nan
            delta = p_f - p_l if math.isfinite(p_f) and math.isfinite(p_l) else math.nan
            return p_f, p_l, delta

        p_f_all, p_l_all, delta_all = _role_rates(sub_auth)
        non_alpha = sub_auth[~sub_auth["is_paper_alphabetical"].fillna(False).astype(bool)]
        p_f_na, p_l_na, delta_na = _role_rates(non_alpha)

        rows.append(
            {
                "subfield": str(subfield),
                "multi_author_papers": multi_total,
                "alphabetical_papers": multi_alpha,
                "observed_alpha_pct": round(obs_rate * 100.0, 2) if math.isfinite(obs_rate) else math.nan,
                "expected_random_alpha_pct": round(exp_rate * 100.0, 2) if math.isfinite(exp_rate) else math.nan,
                "excess_intentional_alpha_pct": round(excess_rate * 100.0, 2) if math.isfinite(excess_rate) else math.nan,
                "p_first_all": round(p_f_all, 6) if math.isfinite(p_f_all) else math.nan,
                "p_last_all": round(p_l_all, 6) if math.isfinite(p_l_all) else math.nan,
                "delta_all": round(delta_all, 6) if math.isfinite(delta_all) else math.nan,
                "p_first_non_alpha": round(p_f_na, 6) if math.isfinite(p_f_na) else math.nan,
                "p_last_non_alpha": round(p_l_na, 6) if math.isfinite(p_l_na) else math.nan,
                "delta_non_alpha": round(delta_na, 6) if math.isfinite(delta_na) else math.nan,
            }
        )

    return pd.DataFrame(rows)


def build_audit_evaluation_table(audit: pd.DataFrame) -> pd.DataFrame:
    """Compute Santamaria & Mihaljevic (2018) audit metrics on human-reviewed records."""
    if audit.empty or "reviewer_label" not in audit.columns or "inferred_gender" not in audit.columns:
        return pd.DataFrame(
            columns=[
                "stratum_type",
                "stratum",
                "n_total",
                "n_classified",
                "error_coded",
                "error_coded_without_na",
                "na_coded",
                "error_gender_bias",
            ]
        )
    reviewed = audit[audit["reviewer_label"].astype(str).str.strip().ne("")]
    if reviewed.empty:
        return pd.DataFrame(
            columns=[
                "stratum_type",
                "stratum",
                "n_total",
                "n_classified",
                "error_coded",
                "error_coded_without_na",
                "na_coded",
                "error_gender_bias",
            ]
        )

    rows = [
        {
            "stratum_type": "overall",
            "stratum": "all",
            **santamaria_audit_metrics(
                reviewed["reviewer_label"], reviewed["inferred_gender"]
            ),
        }
    ]
    if "subfield" in reviewed.columns:
        for subfield, grp in reviewed.groupby("subfield", sort=True):
            rows.append(
                {
                    "stratum_type": "subfield",
                    "stratum": str(subfield),
                    **santamaria_audit_metrics(
                        grp["reviewer_label"], grp["inferred_gender"]
                    ),
                }
            )
    return pd.DataFrame(rows)
