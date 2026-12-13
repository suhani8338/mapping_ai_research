"""Normalize pipeline CSV outputs into compact, validated Parquet datasets."""

from __future__ import annotations

import argparse
import logging
import math
from pathlib import Path
from typing import Any

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from src.analysis.statistical_tests import is_alphabetical_authors
from src.enrichment.countries import is_iso_country_code
from src.enrichment.openalex_client import DEFAULT_AGE_5YR_BRACKETS, cohort_for_age
from src.export.schemas import (
    AUTHORS_ENRICHED_SCHEMA,
    GENDER_LABELS,
    PAPERS_SCHEMA,
    canonical_subfield,
)

LOGGER = logging.getLogger(__name__)
AUTHOR_ORDER_LABELS = frozenset({"first", "middle", "last", "sole"})
MAX_AUTHORS_PARQUET_BYTES = 15_000_000


def _read_csv(path: Path, required: set[str]) -> pd.DataFrame:
    if not path.is_file():
        raise FileNotFoundError(f"Required input CSV does not exist: {path}")
    frame = pd.read_csv(path, dtype=str, keep_default_na=False)
    missing = required.difference(frame.columns)
    if missing:
        raise ValueError(f"{path} is missing required columns: {', '.join(sorted(missing))}")
    return frame


def _clean_text(value: Any, default: str = "") -> str:
    if value is None or pd.isna(value):
        return default
    result = str(value).strip()
    return result if result else default


def _integer(value: Any, *, field: str, default: int) -> int:
    text = _clean_text(value)
    if not text:
        return default
    try:
        number = int(text)
    except (TypeError, ValueError) as error:
        raise ValueError(f"{field} must be an integer, got {value!r}") from error
    return number


def _bounded_integer(
    value: Any, *, field: str, default: int, minimum: int, maximum: int
) -> int:
    number = _integer(value, field=field, default=default)
    if not minimum <= number <= maximum:
        raise ValueError(f"{field} must be between {minimum} and {maximum}, got {number}")
    return number


def _gender(value: Any, *, row_number: int) -> str:
    label = _clean_text(value, "unknown").lower()
    if label not in GENDER_LABELS:
        raise ValueError(
            f"Invalid inferred_gender at author CSV row {row_number}: {label!r}"
        )
    return label


def _confidence(value: Any, *, row_number: int) -> float:
    text = _clean_text(value)
    if not text:
        return 0.0
    try:
        confidence = float(text)
    except ValueError as error:
        raise ValueError(
            f"Invalid confidence at author CSV row {row_number}: {value!r}"
        ) from error
    if not 0.0 <= confidence <= 1.0:
        raise ValueError(
            f"Confidence at author CSV row {row_number} must be between 0 and 1"
        )
    return confidence


def _optional_float(value: Any, *, fallback: float | None = None) -> float:
    if value is None or (isinstance(value, float) and math.isnan(value)):
        return math.nan if fallback is None else float(fallback)
    if isinstance(value, str) and not value.strip():
        return math.nan if fallback is None else float(fallback)
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return math.nan if fallback is None else float(fallback)
    return parsed if math.isfinite(parsed) else (math.nan if fallback is None else float(fallback))


def _bool_value(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if value is None or (isinstance(value, float) and math.isnan(value)):
        return default
    text = str(value).strip().lower()
    if text in {"true", "1", "yes"}:
        return True
    if text in {"false", "0", "no", ""}:
        return False
    return default


def _publication_date(value: Any, *, row_number: int) -> str:
    text = _clean_text(value)
    try:
        return pd.Timestamp(text).date().isoformat()
    except (TypeError, ValueError) as error:
        raise ValueError(
            f"Invalid published date at paper CSV row {row_number}: {value!r}"
        ) from error


def _arrow_table(
    rows: list[dict[str, Any]], schema: pa.Schema, *, dataset: str
) -> pa.Table:
    try:
        return pa.Table.from_pylist(rows, schema=schema)
    except (pa.ArrowException, OverflowError) as error:
        raise ValueError(f"Could not convert {dataset} rows to the declared schema") from error


def _merge_rows(
    existing_rows: list[dict[str, Any]],
    new_rows: list[dict[str, Any]],
    key_fields: tuple[str, ...],
) -> list[dict[str, Any]]:
    merged: dict[tuple[Any, ...], dict[str, Any]] = {}
    for row in (*existing_rows, *new_rows):
        merged[tuple(row[field] for field in key_fields)] = row
    return list(merged.values())


def build_parquet(
    project_root: str | Path = ".",
    *,
    authors_csv: str | Path | None = None,
    papers_csv: str | Path | None = None,
    output_dir: str | Path | None = None,
    append: bool = False,
) -> tuple[Path, Path]:
    """Build Parquet datasets from pipeline CSVs, optionally merging an existing batch."""
    root = Path(project_root)
    author_path = Path(authors_csv) if authors_csv is not None else (
        root / "data" / "processed" / "arxiv_authors_final.csv"
    )
    paper_path = Path(papers_csv) if papers_csv is not None else (
        root / "data" / "interim" / "arxiv_papers.csv"
    )
    destination = Path(output_dir) if output_dir is not None else (
        root / "frontend" / "public" / "data"
    )
    author_output = destination / "authors_enriched.parquet"
    paper_output = destination / "papers.parquet"

    authors = _read_csv(
        author_path,
        {"paper_id", "subfield", "macro_cluster", "author_order", "full_name"},
    )
    papers = _read_csv(
        paper_path,
        {"paper_id", "subfield", "macro_cluster", "published", "title", "authors"},
    )

    paper_by_key: dict[tuple[str, str], dict[str, Any]] = {}
    paper_rows_by_key: dict[tuple[str, str], dict[str, Any]] = {}
    for row_number, row in enumerate(papers.to_dict(orient="records"), start=2):
        paper_id = _clean_text(row["paper_id"])
        raw_subfield = _clean_text(row["subfield"])
        subfield = canonical_subfield(raw_subfield)
        key = (paper_id, subfield)
        if not paper_id or not subfield:
            raise ValueError(f"Paper CSV row {row_number} has an empty paper_id or subfield")
        if key in paper_by_key and raw_subfield == subfield:
            raise ValueError(
                f"Duplicate paper_id/subfield at paper CSV row {row_number}: {key}"
            )
        publication_date = _publication_date(row["published"], row_number=row_number)
        listed_authors = [
            name.strip()
            for name in _clean_text(row["authors"]).split("|")
            if name.strip()
        ]
        paper = {
            "paper_id": paper_id,
            "subfield": subfield,
            "macro_cluster": _clean_text(row["macro_cluster"], "unknown"),
            "publication_year": int(publication_date[:4]),
            "is_paper_alphabetical": _bool_value(
                row.get("is_paper_alphabetical"),
                default=is_alphabetical_authors(listed_authors),
            ),
        }
        paper_by_key[key] = paper
        paper_rows_by_key[key] = {
            "paper_id": paper_id,
            "title": _clean_text(row["title"], "Unknown"),
            "primary_category": _clean_text(row.get("primary_category"), "UNKNOWN"),
            "subfield": subfield,
            "macro_cluster": paper["macro_cluster"],
            "publication_date": publication_date,
            "arxiv_url": f"https://arxiv.org/abs/{paper_id}",
            "total_authors": _bounded_integer(
                len(listed_authors),
                field=f"total_authors at paper CSV row {row_number}",
                default=0,
                minimum=0,
                maximum=32767,
            ),
        }
    paper_rows = list(paper_rows_by_key.values())

    author_rows: list[dict[str, Any]] = []
    for row_number, row in enumerate(authors.to_dict(orient="records"), start=2):
        key = (
            _clean_text(row["paper_id"]),
            canonical_subfield(_clean_text(row["subfield"])),
        )
        paper = paper_by_key.get(key)
        if paper is None:
            raise ValueError(
                f"Author CSV row {row_number} does not match a paper by paper_id/subfield: {key}"
            )
        order = _clean_text(row["author_order"]).lower()
        if order not in AUTHOR_ORDER_LABELS:
            raise ValueError(
                f"Invalid author_order at author CSV row {row_number}: {order!r}"
            )
        country = _clean_text(row.get("country_code", row.get("country")), "UNKNOWN").upper()
        country = country if is_iso_country_code(country) else "UNKNOWN"
        all_countries_raw = _clean_text(row.get("all_countries"), "")
        valid_all_countries = [
            c.strip().upper()
            for c in all_countries_raw.split("|")
            if is_iso_country_code(c.strip().upper())
        ]
        if not valid_all_countries and country != "UNKNOWN":
            valid_all_countries = [country]
        valid_all_countries = list(dict.fromkeys(valid_all_countries))
        all_countries = "|".join(valid_all_countries)
        default_weight = round(1.0 / len(valid_all_countries), 6) if valid_all_countries else 0.0
        country_weight = _optional_float(row.get("country_weight"), fallback=default_weight)
        if not valid_all_countries:
            country_weight = 0.0
        age = _bounded_integer(
            row.get("academic_age"),
            field=f"academic_age at author CSV row {row_number}",
            default=-1,
            minimum=-1,
            maximum=32767,
        )
        ror_value = _clean_text(row.get("ror_id", row.get("ror")), "")
        has_ror = bool(
            ror_value and ror_value.upper() not in {"UNKNOWN", "N/A", "NA"}
        )
        gender_val = _gender(row.get("inferred_gender"), row_number=row_number)
        conf_val = _confidence(row.get("confidence"), row_number=row_number)
        default_fprob = (
            conf_val
            if gender_val == "female"
            else (1.0 - conf_val)
            if gender_val == "male"
            else math.nan
        )
        female_prob = _optional_float(row.get("female_prob"), fallback=default_fprob)
        country_source = _clean_text(
            row.get("country_source"),
            "openalex_ror" if has_ror else ("openalex_institution" if country != "UNKNOWN" else "unknown"),
        ).lower()
        cohort_5yr = _clean_text(
            row.get("academic_cohort_5yr"),
            cohort_for_age(age, DEFAULT_AGE_5YR_BRACKETS) if age >= 0 else "unknown",
        ).lower()
        age_source = _clean_text(
            row.get("age_source"),
            "openalex_counts_by_year" if age >= 0 else "unknown",
        ).lower()
        author_rows.append(
            {
                "paper_id": key[0],
                "subfield": key[1],
                "macro_cluster": _clean_text(
                    row["macro_cluster"], paper["macro_cluster"]
                ),
                "publication_year": paper["publication_year"],
                "author_order": order,
                "is_paper_alphabetical": _bool_value(
                    row.get("is_paper_alphabetical"),
                    default=paper["is_paper_alphabetical"],
                ),
                "full_name": _clean_text(row["full_name"], "unknown"),
                "gender": gender_val,
                "gender_confidence": conf_val,
                "female_prob": female_prob,
                "country_code": country,
                "all_countries": all_countries,
                "country_source": country_source,
                "country_weight": country_weight,
                "academic_age": age,
                "academic_cohort": _clean_text(
                    row.get("academic_cohort"), "unknown"
                ).lower(),
                "academic_cohort_5yr": cohort_5yr,
                "age_source": age_source,
                "has_ror": has_ror,
            }
        )

    if append:
        existing_outputs = (author_output.is_file(), paper_output.is_file())
        if existing_outputs[0] != existing_outputs[1]:
            raise ValueError(
                "Cannot append unless both existing author and paper Parquet files are present"
            )
        if all(existing_outputs):
            existing_authors = []
            for existing in pq.read_table(author_output).to_pylist():
                ex_country = str(existing.get("country_code", "UNKNOWN"))
                ex_all = str(existing.get("all_countries") or ("" if ex_country == "UNKNOWN" else ex_country))
                ex_has_ror = bool(existing.get("has_ror", False))
                ex_age = int(existing.get("academic_age", -1))
                ex_gender = str(existing.get("gender", "unknown"))
                ex_conf = float(existing.get("gender_confidence", 0.0))
                ex_fprob = existing.get("female_prob")
                if ex_fprob is None:
                    ex_fprob = ex_conf if ex_gender == "female" else (1.0 - ex_conf) if ex_gender == "male" else math.nan
                ex_c_list = [c for c in ex_all.split("|") if c]
                existing_authors.append(
                    {
                        **existing,
                        "subfield": canonical_subfield(str(existing["subfield"])),
                        "is_paper_alphabetical": bool(existing.get("is_paper_alphabetical", False)),
                        "female_prob": float(ex_fprob) if ex_fprob is not None else math.nan,
                        "all_countries": ex_all,
                        "country_source": str(
                            existing.get(
                                "country_source",
                                "openalex_ror" if ex_has_ror else ("openalex_institution" if ex_country != "UNKNOWN" else "unknown"),
                            )
                        ),
                        "country_weight": float(
                            existing.get(
                                "country_weight",
                                (1.0 / len(ex_c_list)) if ex_c_list else 0.0,
                            )
                        ),
                        "academic_cohort_5yr": str(
                            existing.get(
                                "academic_cohort_5yr",
                                cohort_for_age(ex_age, DEFAULT_AGE_5YR_BRACKETS) if ex_age >= 0 else "unknown",
                            )
                        ),
                        "age_source": str(
                            existing.get(
                                "age_source",
                                "openalex_counts_by_year" if ex_age >= 0 else "unknown",
                            )
                        ),
                        "has_ror": ex_has_ror,
                    }
                )
            existing_papers = [
                {
                    **existing,
                    "subfield": canonical_subfield(str(existing["subfield"])),
                }
                for existing in pq.read_table(paper_output).to_pylist()
            ]
            author_rows = _merge_rows(
                existing_authors,
                author_rows,
                ("paper_id", "subfield", "author_order", "full_name"),
            )
            paper_rows = _merge_rows(
                existing_papers, paper_rows, ("paper_id", "subfield")
            )

    for dataset, rows, schema in (
        ("authors", author_rows, AUTHORS_ENRICHED_SCHEMA),
        ("papers", paper_rows, PAPERS_SCHEMA),
    ):
        for field in schema:
            if field.type == pa.int16():
                for row_number, row in enumerate(rows, start=2):
                    value = row[field.name]
                    if not -32768 <= value <= 32767:
                        raise ValueError(
                            f"{field.name} at {dataset} row {row_number} exceeds int16 range"
                        )

    author_table = _arrow_table(author_rows, AUTHORS_ENRICHED_SCHEMA, dataset="authors")
    paper_table = _arrow_table(paper_rows, PAPERS_SCHEMA, dataset="papers")
    destination.mkdir(parents=True, exist_ok=True)
    dictionary_columns = [
        "subfield",
        "macro_cluster",
        "author_order",
        "gender",
        "country_code",
        "country_source",
        "academic_cohort",
        "academic_cohort_5yr",
        "age_source",
    ]
    pq.write_table(
        author_table,
        author_output,
        compression="snappy",
        use_dictionary=dictionary_columns,
    )
    pq.write_table(
        paper_table,
        paper_output,
        compression="snappy",
        use_dictionary=["primary_category", "subfield", "macro_cluster"],
    )
    author_output_size = author_output.stat().st_size
    if author_output_size >= MAX_AUTHORS_PARQUET_BYTES:
        raise ValueError(
            "authors_enriched.parquet must be below "
            f"{MAX_AUTHORS_PARQUET_BYTES} bytes; got {author_output_size}"
        )

    author_frame = pd.DataFrame(author_rows)
    unknown_rates = (
        author_frame.assign(is_unknown=author_frame["gender"].eq("unknown"))
        .groupby("subfield", sort=True)["is_unknown"]
        .mean()
    )
    print(f"Authors: {len(author_rows)} rows -> {author_output}")
    print(f"Papers: {len(paper_rows)} rows -> {paper_output}")
    print("Unclassified author rates by subfield:")
    for subfield, rate in unknown_rates.items():
        print(f"  {subfield}: {rate:.1%}")
    return author_output, paper_output


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Build frontend Parquet datasets from processed pipeline CSVs."
    )
    parser.add_argument(
        "--project-root",
        type=Path,
        default=Path.cwd(),
        help="Project root containing data/interim and data/processed.",
    )
    parser.add_argument("--authors-csv", type=Path)
    parser.add_argument("--papers-csv", type=Path)
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument(
        "--append",
        action="store_true",
        help="Merge the CSV batch into existing Parquet files without duplicate records.",
    )
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    build_parquet(
        args.project_root,
        authors_csv=args.authors_csv,
        papers_csv=args.papers_csv,
        output_dir=args.output_dir,
        append=args.append,
    )


if __name__ == "__main__":
    main()
