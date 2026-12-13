"""Full-corpus & stratified batch enrichment across all three classification axes.

Upgrades the static Parquet datasets and peer-review robustness CSVs with:
1. Gender inference via nomquamgender (36-source ensemble) + gender-guesser fallback
   and continuous female_prob for P>=0.90 vs P>=0.95 & fractional sensitivity.
2. Point-in-time OpenAlex works enrichment via batched arXiv DataCite DOIs
   (doi:10.48550/arxiv.<id>) + landing_page_url fallback, capturing ALL listed
   affiliations for whole & fractional country counts, plus ROR v2 chosen=true
   matching on unmatched raw_affiliation_strings and arXiv LaTeXML HTML
   (ltx_authors) + academic email/ccTLD fallback for papers missing OpenAlex text.
3. Batched OpenAlex /authors enrichment for plausibility-guarded academic age
   (filtering 1900 sentinels and >50yr non-ORCID homonym spans), dual cohort
   schemes ([0-3, 4-7, 8+] and 5-year [0-4, 5-9, 10-14, 15+]), plus per-paper
   alphabetical authorship detection.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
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

from src.analysis.robustness import (
    build_academic_age_robustness,
    build_alphabetical_order_sensitivity,
    build_country_representation_summary,
    build_gender_sensitivity_table,
)
from src.analysis.statistical_tests import is_alphabetical_authors
from src.enrichment.arxiv_html_extractor import ArxivHtmlAffiliationExtractor
from src.enrichment.countries import is_iso_country_code
from src.enrichment.openalex_client import (
    DEFAULT_AGE_5YR_BRACKETS,
    DEFAULT_AGE_RG2020_BRACKETS,
    cohort_for_age,
    extract_plausible_first_year,
)
from src.enrichment.ror_matcher import RorAffiliationMatcher
from src.export.schemas import (
    AUTHORS_ENRICHED_SCHEMA,
    PAPERS_SCHEMA,
    canonical_subfield,
)
from src.export.story_summary_builder import write_story_summary
from src.inference.name_parser import parse_name
from src.inference.probabilistic_tagger import GenderInferenceEngine

LOGGER = logging.getLogger(__name__)
OPENALEX_WORKS_URL = "https://api.openalex.org/works"
OPENALEX_AUTHORS_URL = "https://api.openalex.org/authors"
ARXIV_ID_RE = re.compile(r"arxiv\.org/(?:abs|pdf)/([0-9]{4}\.[0-9]{4,5})", re.IGNORECASE)
ARXIV_DOI_RE = re.compile(r"10\.48550/arxiv\.([0-9]{4}\.[0-9]{4,5})", re.IGNORECASE)
LEGACY_AGE_BRACKETS: dict[str, tuple[int, int | None]] = {
    "junior": (0, 3),
    "mid": (4, 7),
    "senior": (8, None),
}


def _norm_name(name: str) -> str:
    decomposed = unicodedata.normalize("NFKD", name)
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return " ".join(re.sub(r"[^a-z0-9 ]+", " ", ascii_only.lower()).split())


def _extract_arxiv_id(work: dict[str, Any]) -> str | None:
    doi = str(work.get("doi") or "")
    m = ARXIV_DOI_RE.search(doi)
    if m:
        return m.group(1)
    for location in work.get("locations") or []:
        url = str(location.get("landing_page_url") or "")
        match = ARXIV_ID_RE.search(url)
        if match:
            return match.group(1)
    return None


def _extract_work_authors(
    work: dict[str, Any],
) -> dict[str, dict[str, Any]]:
    """Map normalized author display names on a work to all affiliations, RORs, raw strings, and OpenAlex author ID."""
    mapping: dict[str, dict[str, Any]] = {}
    for authorship in work.get("authorships") or []:
        author_obj = authorship.get("author") or {}
        display_name = str(author_obj.get("display_name") or "").strip()
        if not display_name:
            continue
        author_id = str(author_obj.get("id") or "").strip()
        if not author_id.startswith("https://openalex.org/A"):
            author_id = ""
        countries: list[str] = []
        rors: list[str] = []
        institutions = authorship.get("institutions") or []
        for inst in institutions:
            if not isinstance(inst, dict):
                continue
            code = str(inst.get("country_code") or "").strip().upper()
            if is_iso_country_code(code) and code not in countries:
                countries.append(code)
            ror = str(inst.get("ror") or "").strip()
            if ror and ror not in rors:
                rors.append(ror)
        has_direct_country = False
        for code_raw in authorship.get("countries") or []:
            code = str(code_raw).strip().upper()
            if is_iso_country_code(code) and code not in countries:
                countries.append(code)
                has_direct_country = True
        raw_strings = [
            str(s).strip()
            for s in (authorship.get("raw_affiliation_strings") or [])
            if isinstance(s, str) and s.strip()
        ]
        source = (
            "openalex_ror"
            if rors
            else ("openalex_raw_country" if has_direct_country else "openalex_institution")
            if countries
            else "unknown"
        )
        mapping[_norm_name(display_name)] = {
            "author_id": author_id,
            "countries": countries,
            "rors": rors,
            "raw_strings": raw_strings,
            "source": source,
        }
    return mapping


def _batch_fetch_works(
    paper_ids: list[str],
    session: requests.Session,
    *,
    rate_limit_delay: float = 0.1,
    timeout_seconds: float = 20.0,
) -> dict[str, dict[str, dict[str, Any]]]:
    """Fetch OpenAlex works in batches of 25 via arXiv DataCite DOI first, then landing_page_url."""
    results: dict[str, dict[str, dict[str, Any]]] = {}
    batch_size = 25

    def _run_batches(ids_to_query: list[str], mode: str) -> None:
        total_batches = (len(ids_to_query) + batch_size - 1) // batch_size
        for batch_num, offset in enumerate(range(0, len(ids_to_query), batch_size), start=1):
            batch = ids_to_query[offset : offset + batch_size]
            if mode == "doi":
                flt = "doi:" + "|".join(f"10.48550/arxiv.{pid}" for pid in batch)
            else:
                flt = "locations.landing_page_url:" + "|".join(
                    f"https://arxiv.org/abs/{pid}" for pid in batch
                )
            for attempt in range(3):
                try:
                    response = session.get(
                        OPENALEX_WORKS_URL,
                        params={
                            "filter": flt,
                            "per-page": 50,
                            "select": "id,doi,locations,authorships",
                        },
                        timeout=timeout_seconds,
                    )
                    if response.status_code == 429:
                        time.sleep(1.5 * (attempt + 1))
                        continue
                    if not response.ok:
                        LOGGER.warning(
                            "OpenAlex %s HTTP %d on batch %d/%d",
                            mode,
                            response.status_code,
                            batch_num,
                            total_batches,
                        )
                        break
                    payload = response.json()
                    for work in payload.get("results") or []:
                        arxiv_id = _extract_arxiv_id(work)
                        if arxiv_id and arxiv_id not in results:
                            parsed = _extract_work_authors(work)
                            if parsed:
                                results[arxiv_id] = parsed
                    break
                except requests.RequestException as exc:
                    LOGGER.warning("OpenAlex %s error on batch %d: %s", mode, batch_num, exc)
                    time.sleep(1.0 * (attempt + 1))
            if batch_num % 40 == 0:
                LOGGER.info(
                    "OpenAlex %s progress: batch %d/%d (%d works matched)",
                    mode,
                    batch_num,
                    total_batches,
                    len(results),
                )
            time.sleep(rate_limit_delay)

    _run_batches(paper_ids, "doi")
    remaining = [pid for pid in paper_ids if pid not in results]
    if remaining:
        LOGGER.info(
            "OpenAlex DOI pass matched %d/%d; querying landing_page_url for %d remaining...",
            len(results),
            len(paper_ids),
            len(remaining),
        )
        _run_batches(remaining, "url")
    return results


def _batch_fetch_author_profiles(
    author_ids: list[str],
    session: requests.Session,
    *,
    min_plausible_year: int = 1960,
    rate_limit_delay: float = 0.1,
    timeout_seconds: float = 20.0,
) -> dict[str, tuple[int | None, int | None, str, str, str]]:
    """Fetch OpenAlex author histories in batches of 50 via filter=openalex:A1|A2|..."""
    profiles: dict[str, tuple[int | None, int | None, str, str, str]] = {}
    short_ids = list(
        dict.fromkeys(
            aid.rsplit("/", 1)[-1]
            for aid in author_ids
            if isinstance(aid, str) and aid.startswith("https://openalex.org/A")
        )
    )
    batch_size = 50
    total_batches = (len(short_ids) + batch_size - 1) // batch_size
    for batch_num, offset in enumerate(range(0, len(short_ids), batch_size), start=1):
        batch = short_ids[offset : offset + batch_size]
        flt = "openalex:" + "|".join(batch)
        for attempt in range(3):
            try:
                response = session.get(
                    OPENALEX_AUTHORS_URL,
                    params={
                        "filter": flt,
                        "per-page": 50,
                        "select": "id,orcid,counts_by_year,works_count",
                    },
                    timeout=timeout_seconds,
                )
                if response.status_code == 429:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                if not response.ok:
                    LOGGER.warning(
                        "OpenAlex /authors HTTP %d on batch %d/%d",
                        response.status_code,
                        batch_num,
                        total_batches,
                    )
                    break
                payload = response.json()
                for author_obj in payload.get("results") or []:
                    aid = str(author_obj.get("id") or "").strip()
                    if aid:
                        profiles[aid] = extract_plausible_first_year(
                            author_obj, min_plausible_year=min_plausible_year
                        )
                break
            except requests.RequestException as exc:
                LOGGER.warning("OpenAlex /authors error on batch %d: %s", batch_num, exc)
                time.sleep(1.0 * (attempt + 1))
        if batch_num % 50 == 0:
            LOGGER.info(
                "OpenAlex /authors progress: batch %d/%d (%d profiles loaded)",
                batch_num,
                total_batches,
                len(profiles),
            )
        time.sleep(rate_limit_delay)
    return profiles


def _match_author_entry(
    by_name: dict[str, dict[str, Any]], full_name: str
) -> dict[str, Any] | None:
    norm = _norm_name(full_name)
    if norm in by_name:
        return by_name[norm]
    if norm:
        parts = norm.split()
        if len(parts) >= 2:
            surname, first_init = parts[-1], parts[0][0]
            candidates = [
                val
                for cand_name, val in by_name.items()
                if cand_name
                and cand_name.split()[-1] == surname
                and cand_name.split()[0].startswith(first_init)
            ]
            if len(candidates) == 1:
                return candidates[0]
    return None


def _reclassify_gender_nomquamgender(authors_df: pd.DataFrame) -> None:
    """Re-infer gender with nomquamgender (36-source ensemble) + gender-guesser fallback."""
    engine = GenderInferenceEngine(
        confidence_threshold=0.95,
        min_sample_count=100,
        primary_engine="nomquamgender",
    )
    cache: dict[str, tuple[str, float, float]] = {}
    new_gender: list[str] = []
    new_conf: list[float] = []
    new_fprob: list[float] = []

    existing_genders = authors_df["gender"].astype(str).tolist()
    existing_confs = pd.to_numeric(authors_df["gender_confidence"], errors="coerce").fillna(0.0).tolist()
    for full_name, cur_gender, cur_conf in zip(
        authors_df["full_name"].astype(str), existing_genders, existing_confs
    ):
        # Preserve Tier 1 explicit pronoun non_binary classifications
        if cur_gender == "non_binary":
            new_gender.append("non_binary")
            new_conf.append(float(cur_conf))
            new_fprob.append(math.nan)
            continue
        parsed = parse_name(full_name)
        given = parsed.given_name
        if not given:
            new_gender.append("unknown")
            new_conf.append(0.0)
            new_fprob.append(math.nan)
            continue
        key = given.casefold()
        if key not in cache:
            res = engine.infer(given)
            fprob = math.nan if res.female_prob is None else float(res.female_prob)
            cache[key] = (res.inferred_gender, float(res.confidence), fprob)
        g, c, fp = cache[key]
        new_gender.append(g)
        new_conf.append(c)
        new_fprob.append(fp)

    authors_df["gender"] = new_gender
    authors_df["gender_confidence"] = new_conf
    authors_df["female_prob"] = new_fprob


def _annotate_alphabetical_papers(
    authors_df: pd.DataFrame, root: Path
) -> dict[tuple[str, str], bool]:
    paper_alpha: dict[tuple[str, str], bool] = {}
    interim_csv = root / "data" / "interim" / "arxiv_papers.csv"
    if interim_csv.is_file():
        interim = pd.read_csv(
            interim_csv,
            usecols=lambda c: c in {"paper_id", "subfield", "authors"},
            dtype=str,
            keep_default_na=False,
        )
        for row in interim.to_dict(orient="records"):
            pid = str(row.get("paper_id") or "").strip()
            sub = canonical_subfield(str(row.get("subfield") or ""))
            names = [n.strip() for n in str(row.get("authors") or "").split("|") if n.strip()]
            if pid and sub:
                paper_alpha[(pid, sub)] = is_alphabetical_authors(names)

    # Fill any papers only present in Parquet
    for (pid, sub), grp in authors_df.groupby(["paper_id", "subfield"], sort=False, observed=True):
        key = (str(pid), str(sub))
        if key not in paper_alpha:
            names = grp["full_name"].astype(str).tolist()
            paper_alpha[key] = is_alphabetical_authors(names)

    authors_df["is_paper_alphabetical"] = [
        paper_alpha.get((str(pid), str(sub)), False)
        for pid, sub in zip(authors_df["paper_id"], authors_df["subfield"])
    ]
    return paper_alpha


def _ensure_new_columns(authors_df: pd.DataFrame) -> None:
    if "has_ror" not in authors_df.columns:
        authors_df["has_ror"] = False
    else:
        authors_df["has_ror"] = authors_df["has_ror"].fillna(False).astype(bool)

    if "is_paper_alphabetical" not in authors_df.columns:
        authors_df["is_paper_alphabetical"] = False
    if "female_prob" not in authors_df.columns:
        authors_df["female_prob"] = math.nan
    if "all_countries" not in authors_df.columns:
        authors_df["all_countries"] = [
            "" if str(c) == "UNKNOWN" else str(c)
            for c in authors_df["country_code"].astype(str)
        ]
    if "country_source" not in authors_df.columns:
        authors_df["country_source"] = [
            "openalex_ror" if ror else ("openalex_institution" if str(c) != "UNKNOWN" else "unknown")
            for c, ror in zip(authors_df["country_code"].astype(str), authors_df["has_ror"])
        ]
    if "country_weight" not in authors_df.columns:
        authors_df["country_weight"] = [
            round(1.0 / len(ac.split("|")), 6) if ac else 0.0
            for ac in authors_df["all_countries"].astype(str)
        ]
    if "academic_cohort_5yr" not in authors_df.columns:
        authors_df["academic_cohort_5yr"] = [
            cohort_for_age(int(a), DEFAULT_AGE_5YR_BRACKETS) if int(a) >= 0 else "unknown"
            for a in pd.to_numeric(authors_df["academic_age"], errors="coerce").fillna(-1)
        ]
    if "age_source" not in authors_df.columns:
        authors_df["age_source"] = [
            "openalex_counts_by_year" if int(a) >= 0 else "unknown"
            for a in pd.to_numeric(authors_df["academic_age"], errors="coerce").fillna(-1)
        ]


def enrich_parquet_stratified(
    project_root: str | Path = ".",
    *,
    max_per_subfield: int = 150,
    max_html_papers: int | None = 300,
    reclassify_gender: bool = True,
    enrich_ages: bool = True,
    enable_ror_api: bool = True,
    enable_html_fallback: bool = True,
    mailto: str = "mapping-ai-research@users.noreply.github.com",
    rate_limit_delay: float = 0.1,
    html_delay: float = 0.3,
    min_plausible_first_year: int = 1960,
    max_career_span_without_orcid: int = 50,
) -> tuple[int, int]:
    """Enrich Parquet datasets across gender, country/ROR/HTML, and academic age.

    Pass `max_per_subfield=0` to enrich the entire corpus without a per-subfield cap.
    """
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
    _ensure_new_columns(authors_df)

    # Restore any known ROR links from arxiv_authors_final.csv
    if csv_path.is_file():
        csv_df = pd.read_csv(
            csv_path,
            usecols=lambda c: c in {"paper_id", "subfield", "full_name", "ror_id"},
            dtype=str,
            keep_default_na=False,
        )
        if {"paper_id", "full_name", "ror_id"}.issubset(csv_df.columns):
            ror_keys = {
                (str(r["paper_id"]).strip(), _norm_name(str(r["full_name"])))
                for r in csv_df.to_dict(orient="records")
                if str(r["ror_id"]).strip()
                and str(r["ror_id"]).strip().upper() not in {"UNKNOWN", "N/A", "NA"}
            }
            if ror_keys:
                matched_ror = [
                    (str(pid).strip(), _norm_name(str(name))) in ror_keys
                    for pid, name in zip(authors_df["paper_id"], authors_df["full_name"])
                ]
                authors_df["has_ror"] = authors_df["has_ror"] | pd.Series(
                    matched_ror, index=authors_df.index
                )

    # Deduplicate rows after canonical slug normalization, keeping enriched rows first
    authors_df["_has_country"] = authors_df["country_code"].astype(str).ne("UNKNOWN")
    authors_df["_has_age"] = pd.to_numeric(authors_df["academic_age"], errors="coerce").fillna(-1).ge(0)
    authors_df = (
        authors_df.sort_values(
            ["_has_country", "_has_age", "has_ror", "gender_confidence"],
            ascending=False,
        )
        .drop_duplicates(
            subset=["paper_id", "subfield", "author_order", "full_name"], keep="first"
        )
        .drop(columns=["_has_country", "_has_age"])
        .reset_index(drop=True)
    )
    papers_df = (
        papers_df.drop_duplicates(subset=["paper_id", "subfield"], keep="first")
        .reset_index(drop=True)
    )

    if reclassify_gender:
        LOGGER.info("Re-classifying %d author rows via nomquamgender ensemble...", len(authors_df))
        _reclassify_gender_nomquamgender(authors_df)

    _annotate_alphabetical_papers(authors_df, root)

    # Select papers needing OpenAlex enrichment (missing country OR missing academic age)
    by_subfield: dict[str, list[str]] = defaultdict(list)
    needs_work = authors_df["country_code"].astype(str).eq("UNKNOWN") | (
        pd.to_numeric(authors_df["academic_age"], errors="coerce").fillna(-1).lt(0)
        if enrich_ages
        else False
    )
    for subfield, group in authors_df.loc[needs_work].groupby("subfield", sort=True):
        paper_ids = group["paper_id"].astype(str).drop_duplicates().tolist()
        by_subfield[str(subfield)] = (
            paper_ids if max_per_subfield <= 0 else paper_ids[:max_per_subfield]
        )

    # Round-robin interleave across subfields so partial runs stay balanced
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
    row_author_ids: list[str] = [""] * len(authors_df)
    row_orcids: list[str] = ["UNKNOWN"] * len(authors_df)
    row_flags: list[str] = ["none"] * len(authors_df)
    row_cohorts_rg: list[str] = ["unknown"] * len(authors_df)

    session = requests.Session()
    session.headers.update({"User-Agent": f"gendered-ai-research (mailto:{mailto})"})
    ror_cache_path = root / "data" / "interim" / "ror_cache.json"
    ror_matcher = (
        RorAffiliationMatcher(
            session=session,
            rate_limit_delay=rate_limit_delay,
            cache_path=ror_cache_path,
        )
        if enable_ror_api
        else None
    )

    country_list = authors_df["country_code"].astype(str).tolist()
    all_countries_list = authors_df["all_countries"].astype(str).tolist()
    source_list = authors_df["country_source"].astype(str).tolist()
    weight_list = pd.to_numeric(authors_df["country_weight"], errors="coerce").fillna(0.0).tolist()
    ror_list = authors_df["has_ror"].astype(bool).tolist()
    age_list = pd.to_numeric(authors_df["academic_age"], errors="coerce").fillna(-1).astype(int).tolist()
    cohort_list = authors_df["academic_cohort"].astype(str).tolist()
    cohort_5yr_list = authors_df["academic_cohort_5yr"].astype(str).tolist()
    age_source_list = authors_df["age_source"].astype(str).tolist()
    pub_year_list = pd.to_numeric(authors_df["publication_year"], errors="coerce").fillna(0).astype(int).tolist()

    if ordered_candidates:
        LOGGER.info(
            "Querying OpenAlex (arXiv DOI + URL) for %d papers across %d subfields...",
            len(ordered_candidates),
            len(by_subfield),
        )
        work_map = _batch_fetch_works(
            ordered_candidates, session, rate_limit_delay=rate_limit_delay
        )
        LOGGER.info("Matched %d / %d papers in OpenAlex", len(work_map), len(ordered_candidates))

        for row_idx, (pid, full_name) in enumerate(
            zip(authors_df["paper_id"].astype(str), authors_df["full_name"].astype(str))
        ):
            by_name = work_map.get(pid)
            if not by_name:
                continue
            entry = _match_author_entry(by_name, full_name)
            if entry is None:
                continue
            if entry["author_id"]:
                row_author_ids[row_idx] = entry["author_id"]

            if country_list[row_idx] == "UNKNOWN":
                countries = list(entry["countries"])
                rors = list(entry["rors"])
                src = entry["source"]
                if not countries and ror_matcher is not None and entry["raw_strings"]:
                    for raw_str in entry["raw_strings"]:
                        matched = ror_matcher.match(raw_str)
                        if matched is not None:
                            if matched.country_code not in countries:
                                countries.append(matched.country_code)
                            if matched.ror_id not in rors:
                                rors.append(matched.ror_id)
                    if countries:
                        src = "openalex_raw_ror_v2"
                if countries:
                    country_list[row_idx] = countries[0]
                    all_countries_list[row_idx] = "|".join(countries)
                    source_list[row_idx] = src
                    weight_list[row_idx] = round(1.0 / len(countries), 6)
                    ror_list[row_idx] = bool(rors)
                    enriched_authors += 1

        # Batched OpenAlex /authors lookup for academic age, ORCID, and dual cohorts
        if enrich_ages:
            ids_needing_age = [
                aid
                for row_idx, aid in enumerate(row_author_ids)
                if aid and age_list[row_idx] < 0
            ]
            unique_ids = list(dict.fromkeys(ids_needing_age))
            if unique_ids:
                LOGGER.info(
                    "Fetching OpenAlex /authors histories for %d unique authors...",
                    len(unique_ids),
                )
                author_profiles = _batch_fetch_author_profiles(
                    unique_ids,
                    session,
                    min_plausible_year=min_plausible_first_year,
                    rate_limit_delay=rate_limit_delay,
                )
                for row_idx, aid in enumerate(row_author_ids):
                    if not aid or age_list[row_idx] >= 0:
                        continue
                    prof = author_profiles.get(aid)
                    if prof is None:
                        continue
                    first_year, _, orcid, age_src, flag = prof
                    row_orcids[row_idx] = orcid
                    row_flags[row_idx] = flag
                    pub_yr = pub_year_list[row_idx]
                    if first_year is None or pub_yr <= 0:
                        continue
                    if pub_yr < first_year:
                        row_flags[row_idx] = "negative_age_and_error"
                        continue
                    span = pub_yr - first_year
                    if span > max_career_span_without_orcid and orcid == "UNKNOWN":
                        row_flags[row_idx] = "implausible_homonym_suspect"
                        continue
                    age_list[row_idx] = span
                    cohort_list[row_idx] = cohort_for_age(span, LEGACY_AGE_BRACKETS)
                    cohort_5yr_list[row_idx] = cohort_for_age(span, DEFAULT_AGE_5YR_BRACKETS)
                    row_cohorts_rg[row_idx] = cohort_for_age(span, DEFAULT_AGE_RG2020_BRACKETS)
                    age_source_list[row_idx] = age_src

    # arXiv HTML fallback for papers still missing country metadata after OpenAlex
    if enable_html_fallback:
        still_unknown_pids: list[str] = []
        seen_html: set[str] = set()
        for row_idx, pid in enumerate(authors_df["paper_id"].astype(str)):
            if country_list[row_idx] == "UNKNOWN" and pid not in seen_html:
                seen_html.add(pid)
                still_unknown_pids.append(pid)
        if max_html_papers is not None and max_html_papers >= 0:
            still_unknown_pids = still_unknown_pids[:max_html_papers]

        if still_unknown_pids:
            LOGGER.info(
                "Running arXiv HTML (ltx_authors) + ROR v2 + email fallback on %d papers...",
                len(still_unknown_pids),
            )
            html_extractor = ArxivHtmlAffiliationExtractor(
                ror_matcher=ror_matcher or RorAffiliationMatcher(session=session, cache_path=ror_cache_path),
                session=session,
                delay_seconds=html_delay,
            )
            html_results = {}
            for idx_h, pid in enumerate(still_unknown_pids, start=1):
                res = html_extractor.extract_paper(pid)
                if res is not None:
                    html_results[pid] = res
                if idx_h % 100 == 0:
                    LOGGER.info(
                        "arXiv HTML progress: %d/%d checked (%d resolved)",
                        idx_h,
                        len(still_unknown_pids),
                        len(html_results),
                    )
                    if ror_matcher is not None:
                        ror_matcher.save_cache()

            for row_idx, (pid, full_name) in enumerate(
                zip(authors_df["paper_id"].astype(str), authors_df["full_name"].astype(str))
            ):
                if country_list[row_idx] != "UNKNOWN":
                    continue
                res = html_results.get(pid)
                if res is None:
                    continue
                norm = _norm_name(full_name)
                if norm in res.by_author:
                    countries, rors, src = res.by_author[norm]
                elif res.paper_countries:
                    countries = list(res.paper_countries)
                    rors = list(res.paper_rors)
                    src = res.paper_source
                else:
                    continue
                if countries:
                    country_list[row_idx] = countries[0]
                    all_countries_list[row_idx] = "|".join(countries)
                    source_list[row_idx] = src
                    weight_list[row_idx] = round(1.0 / len(countries), 6)
                    ror_list[row_idx] = bool(rors)
                    enriched_authors += 1

    if ror_matcher is not None:
        ror_matcher.save_cache()

    authors_df["country_code"] = country_list
    authors_df["all_countries"] = all_countries_list
    authors_df["country_source"] = source_list
    authors_df["country_weight"] = weight_list
    authors_df["has_ror"] = ror_list
    authors_df["academic_age"] = age_list
    authors_df["academic_cohort"] = cohort_list
    authors_df["academic_cohort_5yr"] = cohort_5yr_list
    authors_df["age_source"] = age_source_list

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
        use_dictionary=[
            "subfield",
            "macro_cluster",
            "author_order",
            "gender",
            "country_code",
            "country_source",
            "academic_cohort",
            "academic_cohort_5yr",
            "age_source",
        ],
    )
    pq.write_table(
        paper_table,
        papers_path,
        compression="snappy",
        use_dictionary=["primary_category", "subfield", "macro_cluster"],
    )

    # Also export peer-review robustness CSVs from the enriched corpus
    processed_dir = root / "data" / "processed"
    processed_dir.mkdir(parents=True, exist_ok=True)
    rob_frame = authors_df.copy()
    rob_frame["orcid"] = row_orcids
    rob_frame["age_plausibility_flag"] = row_flags
    rob_frame["academic_cohort_rg2020"] = [
        cohort_for_age(int(a), DEFAULT_AGE_RG2020_BRACKETS) if int(a) >= 0 else "unknown"
        for a in age_list
    ]
    build_gender_sensitivity_table(rob_frame, thresholds=(0.90, 0.95)).to_csv(
        processed_dir / "gender_sensitivity_analysis.csv", index=False
    )
    build_country_representation_summary(rob_frame).to_csv(
        processed_dir / "country_representation_summary.csv", index=False
    )
    build_academic_age_robustness(rob_frame).to_csv(
        processed_dir / "academic_age_robustness.csv", index=False
    )
    interim_csv = root / "data" / "interim" / "arxiv_papers.csv"
    if interim_csv.is_file():
        interim_papers = pd.read_csv(interim_csv, dtype=str, keep_default_na=False)
        interim_papers["subfield"] = interim_papers["subfield"].map(canonical_subfield)
        build_alphabetical_order_sensitivity(rob_frame, interim_papers).to_csv(
            processed_dir / "alphabetical_order_sensitivity.csv", index=False
        )

    write_story_summary(root)
    total_known = int(authors_df["country_code"].astype(str).ne("UNKNOWN").sum())
    return enriched_authors, total_known


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Enrich Parquet datasets across gender (nomquamgender), country (OpenAlex+ROR+arXiv HTML), and academic age."
    )
    parser.add_argument("--project-root", type=Path, default=Path.cwd())
    parser.add_argument(
        "--max-per-subfield",
        type=int,
        default=150,
        help="Max papers per subfield to query in OpenAlex (0 = entire corpus).",
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="Enrich the entire corpus (equivalent to --max-per-subfield 0).",
    )
    parser.add_argument(
        "--max-html-papers",
        type=int,
        default=300,
        help="Max remaining unknown-country papers to parse via arXiv HTML (-1 = all).",
    )
    parser.add_argument("--rate-limit-delay", type=float, default=0.1)
    parser.add_argument("--html-delay", type=float, default=0.3)
    parser.add_argument("--skip-gender", action="store_true")
    parser.add_argument("--skip-ages", action="store_true")
    parser.add_argument("--skip-html", action="store_true")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    max_sub = 0 if args.all else args.max_per_subfield
    max_html = None if args.max_html_papers < 0 else args.max_html_papers
    added, total_known = enrich_parquet_stratified(
        args.project_root,
        max_per_subfield=max_sub,
        max_html_papers=max_html,
        reclassify_gender=not args.skip_gender,
        enrich_ages=not args.skip_ages,
        enable_html_fallback=not args.skip_html,
        rate_limit_delay=args.rate_limit_delay,
        html_delay=args.html_delay,
    )
    print(f"Newly enriched authors: {added} | Total authors with country codes: {total_known}")


if __name__ == "__main__":
    main()
