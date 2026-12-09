"""Stratified batch OpenAlex enrichment across all canonical subfields."""

from __future__ import annotations

import argparse
import logging
import re
import time
import unicodedata
from collections import defaultdict
from pathlib import Path
from typing import Any

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import requests

from src.enrichment.countries import is_iso_country_code
from src.export.schemas import (
    AUTHORS_ENRICHED_SCHEMA,
    PAPERS_SCHEMA,
    canonical_subfield,
)
from src.export.story_summary_builder import write_story_summary

LOGGER = logging.getLogger(__name__)
OPENALEX_WORKS_URL = "https://api.openalex.org/works"
ARXIV_ID_RE = re.compile(r"arxiv\.org/(?:abs|pdf)/([0-9]{4}\.[0-9]{4,5})", re.IGNORECASE)


def _norm_name(name: str) -> str:
    decomposed = unicodedata.normalize("NFKD", name)
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return " ".join(re.sub(r"[^a-z0-9 ]+", " ", ascii_only.lower()).split())


def _extract_arxiv_id(work: dict[str, Any]) -> str | None:
    for location in work.get("locations") or []:
        url = str(location.get("landing_page_url") or "")
        match = ARXIV_ID_RE.search(url)
        if match:
            return match.group(1)
    return None


def _extract_author_affiliations(work: dict[str, Any]) -> dict[str, tuple[str, bool]]:
    """Map normalized author display names on a work to (ISO2 country, has_ror)."""
    mapping: dict[str, tuple[str, bool]] = {}
    for authorship in work.get("authorships") or []:
        author_obj = authorship.get("author") or {}
        display_name = str(author_obj.get("display_name") or "").strip()
        if not display_name:
            continue
        countries = [
            str(code).strip().upper()
            for code in (authorship.get("countries") or [])
            if is_iso_country_code(str(code).strip().upper())
        ]
        institutions = authorship.get("institutions") or []
        has_ror = any(bool(inst.get("ror")) for inst in institutions if isinstance(inst, dict))
        if not countries:
            for inst in institutions:
                if isinstance(inst, dict):
                    code = str(inst.get("country_code") or "").strip().upper()
                    if is_iso_country_code(code):
                        countries.append(code)
                        break
        if countries:
            mapping[_norm_name(display_name)] = (countries[0], has_ror)
    return mapping


def _batch_fetch_works(
    paper_ids: list[str],
    session: requests.Session,
    *,
    rate_limit_delay: float = 0.15,
    timeout_seconds: float = 20.0,
) -> dict[str, dict[str, tuple[str, bool]]]:
    """Fetch OpenAlex works in batches of 25 via landing_page_url filter."""
    results: dict[str, dict[str, tuple[str, bool]]] = {}
    batch_size = 25
    for offset in range(0, len(paper_ids), batch_size):
        batch = paper_ids[offset : offset + batch_size]
        urls = "|".join(f"https://arxiv.org/abs/{pid}" for pid in batch)
        for attempt in range(3):
            try:
                response = session.get(
                    OPENALEX_WORKS_URL,
                    params={
                        "filter": f"locations.landing_page_url:{urls}",
                        "per-page": 50,
                        "select": "id,locations,authorships",
                    },
                    timeout=timeout_seconds,
                )
                if response.status_code == 429:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                if not response.ok:
                    LOGGER.warning("OpenAlex HTTP %d on batch %d", response.status_code, offset)
                    break
                payload = response.json()
                for work in payload.get("results") or []:
                    arxiv_id = _extract_arxiv_id(work)
                    if arxiv_id:
                        aff = _extract_author_affiliations(work)
                        if aff:
                            results[arxiv_id] = aff
                break
            except requests.RequestException as exc:
                LOGGER.warning("OpenAlex request error on batch %d: %s", offset, exc)
                time.sleep(1.0 * (attempt + 1))
        time.sleep(rate_limit_delay)
    return results


def enrich_parquet_stratified(
    project_root: str | Path = ".",
    *,
    max_per_subfield: int = 150,
    mailto: str = "mapping-ai-research@users.noreply.github.com",
    rate_limit_delay: float = 0.15,
) -> tuple[int, int]:
    """Normalize subfields to canonical 11, preserve ROR links, and run stratified OpenAlex enrichment."""
    root = Path(project_root)
    data_dir = root / "frontend" / "public" / "data"
    authors_path = data_dir / "authors_enriched.parquet"
    papers_path = data_dir / "papers.parquet"
    csv_path = root / "data" / "processed" / "arxiv_authors_final.csv"

    authors_df = pd.read_parquet(authors_path)
    papers_df = pd.read_parquet(papers_path)

    # Normalize subfields to canonical 11 slugs
    authors_df["subfield"] = authors_df["subfield"].astype(str).map(canonical_subfield)
    papers_df["subfield"] = papers_df["subfield"].astype(str).map(canonical_subfield)

    if "has_ror" not in authors_df.columns:
        authors_df["has_ror"] = False
    else:
        authors_df["has_ror"] = authors_df["has_ror"].fillna(False).astype(bool)

    # Restore any known ROR links from arxiv_authors_final.csv
    if csv_path.is_file():
        csv_df = pd.read_csv(csv_path, usecols=lambda c: c in {"paper_id", "subfield", "full_name", "ror_id"}, dtype=str, keep_default_na=False)
        if {"paper_id", "full_name", "ror_id"}.issubset(csv_df.columns):
            ror_keys = {
                (str(r["paper_id"]).strip(), _norm_name(str(r["full_name"])))
                for r in csv_df.to_dict(orient="records")
                if str(r["ror_id"]).strip() and str(r["ror_id"]).strip().upper() not in {"UNKNOWN", "N/A", "NA"}
            }
            if ror_keys:
                matched_ror = [
                    (str(pid).strip(), _norm_name(str(name))) in ror_keys
                    for pid, name in zip(authors_df["paper_id"], authors_df["full_name"])
                ]
                authors_df["has_ror"] = authors_df["has_ror"] | pd.Series(matched_ror, index=authors_df.index)

    # Deduplicate rows after canonical slug normalization, keeping enriched rows first
    authors_df["_has_country"] = authors_df["country_code"].astype(str).ne("UNKNOWN")
    authors_df = (
        authors_df.sort_values(["_has_country", "has_ror", "gender_confidence"], ascending=False)
        .drop_duplicates(subset=["paper_id", "subfield", "author_order", "full_name"], keep="first")
        .drop(columns=["_has_country"])
        .reset_index(drop=True)
    )
    papers_df = (
        papers_df.drop_duplicates(subset=["paper_id", "subfield"], keep="first")
        .reset_index(drop=True)
    )

    # Pick stratified candidate papers per subfield that still have UNKNOWN country codes
    by_subfield: dict[str, list[str]] = defaultdict(list)
    unknown_mask = authors_df["country_code"].astype(str).eq("UNKNOWN")
    for subfield, group in authors_df.loc[unknown_mask].groupby("subfield", sort=True):
        paper_ids = group["paper_id"].astype(str).drop_duplicates().tolist()
        by_subfield[str(subfield)] = paper_ids[:max_per_subfield]

    # Interleave round-robin across all subfields so partial runs stay balanced
    ordered_candidates: list[str] = []
    seen_ids: set[str] = set()
    max_len = max((len(v) for v in by_subfield.values()), default=0)
    for idx in range(max_len):
        for subfield in sorted(by_subfield):
            items = by_subfield[subfield]
            if idx < len(items) and items[idx] not in seen_ids:
                seen_ids.add(items[idx])
                ordered_candidates.append(items[idx])

    enriched_authors = 0
    if ordered_candidates and max_per_subfield > 0:
        session = requests.Session()
        session.headers.update({"User-Agent": f"gendered-ai-research (mailto:{mailto})"})
        LOGGER.info(
            "Querying OpenAlex for %d stratified papers across %d subfields...",
            len(ordered_candidates),
            len(by_subfield),
        )
        work_map = _batch_fetch_works(
            ordered_candidates, session, rate_limit_delay=rate_limit_delay
        )
        LOGGER.info("Matched %d / %d papers in OpenAlex", len(work_map), len(ordered_candidates))

        country_list = authors_df["country_code"].astype(str).tolist()
        ror_list = authors_df["has_ror"].astype(bool).tolist()
        for row_idx, (pid, full_name) in enumerate(
            zip(authors_df["paper_id"].astype(str), authors_df["full_name"].astype(str))
        ):
            if country_list[row_idx] != "UNKNOWN":
                continue
            aff_by_name = work_map.get(pid)
            if not aff_by_name:
                continue
            norm = _norm_name(full_name)
            match = aff_by_name.get(norm)
            if match is None and norm:
                parts = norm.split()
                if len(parts) >= 2:
                    surname, first_init = parts[-1], parts[0][0]
                    candidates = [
                        val
                        for cand_name, val in aff_by_name.items()
                        if cand_name
                        and cand_name.split()[-1] == surname
                        and cand_name.split()[0].startswith(first_init)
                    ]
                    if len(candidates) == 1:
                        match = candidates[0]
            if match is not None:
                country_list[row_idx] = match[0]
                ror_list[row_idx] = bool(match[1])
                enriched_authors += 1

        authors_df["country_code"] = country_list
        authors_df["has_ror"] = ror_list

    # Write schema-validated Parquet tables
    author_table = pa.Table.from_pandas(
        authors_df[AUTHORS_ENRICHED_SCHEMA.names],
        schema=AUTHORS_ENRICHED_SCHEMA,
        preserve_index=False,
    )
    paper_table = pa.Table.from_pandas(
        papers_df[PAPERS_SCHEMA.names],
        schema=PAPERS_SCHEMA,
        preserve_index=False,
    )
    pq.write_table(
        author_table,
        authors_path,
        compression="snappy",
        use_dictionary=["subfield", "macro_cluster", "author_order", "gender", "country_code", "academic_cohort"],
    )
    pq.write_table(
        paper_table,
        papers_path,
        compression="snappy",
        use_dictionary=["primary_category", "subfield", "macro_cluster"],
    )
    write_story_summary(root)
    total_known = int(authors_df["country_code"].astype(str).ne("UNKNOWN").sum())
    return enriched_authors, total_known


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Normalize subfields and run stratified OpenAlex country/ROR enrichment."
    )
    parser.add_argument("--project-root", type=Path, default=Path.cwd())
    parser.add_argument("--max-per-subfield", type=int, default=150)
    parser.add_argument("--rate-limit-delay", type=float, default=0.15)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    added, total_known = enrich_parquet_stratified(
        args.project_root,
        max_per_subfield=args.max_per_subfield,
        rate_limit_delay=args.rate_limit_delay,
    )
    print(f"Newly enriched authors: {added} | Total authors with country codes: {total_known}")


if __name__ == "__main__":
    main()
