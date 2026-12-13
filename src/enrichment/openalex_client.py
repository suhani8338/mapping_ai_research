"""OpenAlex works and author lookup for point-in-time affiliation and academic age enrichment."""

from __future__ import annotations

import logging
import re
import time
import unicodedata
from collections.abc import Mapping, Sequence
from math import isfinite
from typing import Any, Protocol

import requests

from src.enrichment.arxiv_html_extractor import ArxivHtmlAffiliationExtractor
from src.enrichment.countries import is_iso_country_code
from src.enrichment.email_domains import resolve_country_from_email
from src.enrichment.ror_matcher import RorAffiliationMatcher
from src.ingestion.arxiv_client import ArxivClient

OPENALEX_API_URL = "https://api.openalex.org"
LOGGER = logging.getLogger(__name__)

DEFAULT_AGE_5YR_BRACKETS: dict[str, tuple[int, int | None]] = {
    "0-4": (0, 4),
    "5-9": (5, 9),
    "10-14": (10, 14),
    "15+": (15, None),
}
DEFAULT_AGE_RG2020_BRACKETS: dict[str, tuple[int, int | None]] = {
    "junior": (0, 4),
    "early_career": (5, 14),
    "mid_career": (15, 29),
    "late_career": (30, None),
}

UNKNOWN_AUTHOR_METADATA: dict[str, Any] = {
    "openalex_author_id": "UNKNOWN",
    "orcid": "UNKNOWN",
    "country": "UNKNOWN",
    "all_countries": "",
    "ror_id": "UNKNOWN",
    "all_ror_ids": "",
    "country_source": "unknown",
    "country_weight": 0.0,
    "first_publication_year": -1,
    "first_year_min2": -1,
    "academic_age": -1,
    "academic_cohort": "unknown",
    "academic_cohort_5yr": "unknown",
    "academic_cohort_rg2020": "unknown",
    "age_source": "unknown",
    "age_plausibility_flag": "none",
}


class ArxivAuthorSearch(Protocol):
    def query(
        self,
        search_query: str,
        *,
        start: int = 0,
        max_results: int = 100,
        sort_by: str = "relevance",
        sort_order: str = "descending",
    ) -> list[dict[str, Any]]: ...


def _normalized_text(value: str) -> str:
    decomposed = unicodedata.normalize("NFKD", value)
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return " ".join(re.sub(r"[^a-z0-9 ]+", " ", ascii_only.casefold()).split())


def _valid_ror(ror_id: Any) -> str | None:
    if isinstance(ror_id, str) and re.fullmatch(
        r"https://ror\.org/[0-9a-z]{9}",
        ror_id.strip(),
        flags=re.IGNORECASE,
    ):
        return ror_id.strip()
    return None


def cohort_for_age(
    academic_age: int,
    brackets: Mapping[str, Sequence[int | None]],
) -> str:
    if academic_age < 0:
        return "unknown"
    for cohort, bounds in brackets.items():
        if bounds[0] <= academic_age and (
            bounds[1] is None or academic_age <= bounds[1]
        ):
            return cohort
    return "unknown"


def extract_plausible_first_year(
    author_payload: Mapping[str, Any] | None,
    *,
    min_plausible_year: int = 1960,
) -> tuple[int | None, int | None, str, str, str]:
    """Return (first_year, first_year_min2, orcid, age_source, plausibility_flag).

    Live OpenAlex author objects expose `counts_by_year` (not `summary_stats.first_publication_year`)
    and occasionally contain `1900` sentinel entries or pre-1960 homonym merges.
    """
    if not isinstance(author_payload, Mapping):
        return None, None, "UNKNOWN", "unknown", "none"

    orcid_raw = author_payload.get("orcid")
    orcid = (
        orcid_raw.strip()
        if isinstance(orcid_raw, str) and orcid_raw.strip()
        else "UNKNOWN"
    )
    has_orcid = orcid != "UNKNOWN"

    # Legacy/mock field check first for backward compatibility with existing fixtures
    stats = author_payload.get("summary_stats")
    direct_year = (
        stats.get("first_publication_year")
        if isinstance(stats, Mapping)
        else None
    )
    if direct_year is None:
        direct_year = author_payload.get("first_publication_year")
    if isinstance(direct_year, int) and not isinstance(direct_year, bool):
        if direct_year <= 1900:
            return None, None, orcid, "unknown", "sentinel_1900_filtered"
        if direct_year < min_plausible_year and not has_orcid:
            return None, None, orcid, "unknown", "pre_1960_filtered"
        source = "openalex_orcid" if has_orcid else "openalex_first_year"
        return direct_year, direct_year, orcid, source, "none"

    counts_by_year = author_payload.get("counts_by_year")
    if not isinstance(counts_by_year, list) or not counts_by_year:
        return None, None, orcid, "unknown", "none"

    flag = "none"
    plausible_rows: list[tuple[int, int]] = []
    for row in counts_by_year:
        if not isinstance(row, Mapping):
            continue
        year = row.get("year")
        works = row.get("works_count", 1)
        if not isinstance(year, int) or isinstance(year, bool):
            continue
        works_int = works if isinstance(works, int) and not isinstance(works, bool) else 1
        if works_int <= 0:
            continue
        if year <= 1900:
            flag = "sentinel_1900_filtered"
            continue
        if year < min_plausible_year and not has_orcid:
            flag = "pre_1960_filtered"
            continue
        plausible_rows.append((year, works_int))

    if not plausible_rows:
        return None, None, orcid, "unknown", flag

    first_year = min(y for y, _ in plausible_rows)
    min2_years = [y for y, w in plausible_rows if w >= 2]
    first_year_min2 = min(min2_years) if min2_years else first_year
    source = "openalex_orcid" if has_orcid else "openalex_counts_by_year"
    return first_year, first_year_min2, orcid, source, flag


class OpenAlexClient:
    """Resolve paper identifiers, all point-in-time affiliations, and plausibility-guarded academic age."""

    def __init__(
        self,
        *,
        mailto: str = "",
        rate_limit_delay: float = 0.1,
        academic_age_brackets: Mapping[str, Sequence[int | None]] | None = None,
        academic_age_5yr_brackets: Mapping[str, Sequence[int | None]] | None = None,
        academic_age_rg2020_brackets: Mapping[str, Sequence[int | None]] | None = None,
        min_plausible_first_year: int = 1960,
        max_career_span_without_orcid: int = 50,
        session: requests.Session | None = None,
        arxiv_client: ArxivAuthorSearch | None = None,
        ror_matcher: RorAffiliationMatcher | None = None,
        html_extractor: ArxivHtmlAffiliationExtractor | None = None,
        timeout_seconds: float = 20.0,
    ) -> None:
        if not isinstance(mailto, str):
            raise TypeError("mailto must be a string")
        if (
            isinstance(rate_limit_delay, bool)
            or not isinstance(rate_limit_delay, (int, float))
            or not isfinite(rate_limit_delay)
            or rate_limit_delay < 0
        ):
            raise ValueError("rate_limit_delay must be finite and non-negative")
        if (
            isinstance(timeout_seconds, bool)
            or not isinstance(timeout_seconds, (int, float))
            or not isfinite(timeout_seconds)
            or timeout_seconds <= 0
        ):
            raise ValueError("timeout_seconds must be positive")
        self._mailto = mailto
        self._rate_limit_delay = float(rate_limit_delay)
        self._session = session or requests.Session()
        if self._mailto and hasattr(self._session, "headers"):
            self._session.headers.update(
                {"User-Agent": f"gendered-ai-research (mailto:{self._mailto})"}
            )
        self._timeout_seconds = timeout_seconds
        self._last_request_at: float | None = None
        self._works: dict[str, Mapping[str, Any] | None] = {}
        self._author_profiles: dict[str, tuple[int | None, int | None, str, str, str]] = {}
        self._arxiv_first_publication_years: dict[str, int | None] = {}
        self._arxiv_client = (
            arxiv_client if arxiv_client is not None else ArxivClient()
        )
        self._ror_matcher = ror_matcher
        self._html_extractor = html_extractor
        self._min_plausible_year = int(min_plausible_first_year)
        self._max_career_span_without_orcid = int(max_career_span_without_orcid)
        self._brackets = dict(
            academic_age_brackets
            or {"junior": (0, 3), "mid": (4, 7), "senior": (8, None)}
        )
        self._brackets_5yr = dict(academic_age_5yr_brackets or DEFAULT_AGE_5YR_BRACKETS)
        self._brackets_rg2020 = dict(
            academic_age_rg2020_brackets or DEFAULT_AGE_RG2020_BRACKETS
        )
        self._validate_brackets(self._brackets)
        self._validate_brackets(self._brackets_5yr)
        self._validate_brackets(self._brackets_rg2020)

    @staticmethod
    def _validate_brackets(
        brackets: Mapping[str, Sequence[int | None]],
    ) -> None:
        if not brackets or any(
            not isinstance(name, str)
            or not name
            or not isinstance(bounds, (list, tuple))
            or len(bounds) != 2
            or not isinstance(bounds[0], int)
            or isinstance(bounds[0], bool)
            or (
                bounds[1] is not None
                and (
                    not isinstance(bounds[1], int)
                    or isinstance(bounds[1], bool)
                )
            )
            or bounds[0] < 0
            or (
                bounds[1] is not None
                and bounds[0] > bounds[1]
            )
            for name, bounds in brackets.items()
        ):
            raise ValueError("academic_age_brackets must map names to valid [min, max] pairs")
        ordered = sorted(
            (
                bounds[0],
                float("inf") if bounds[1] is None else bounds[1],
                name,
            )
            for name, bounds in brackets.items()
        )
        for previous, following in zip(ordered, ordered[1:]):
            if following[0] <= previous[1]:
                raise ValueError("academic_age_brackets must not overlap")

    def _get_json(
        self,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
    ) -> Any:
        if self._last_request_at is not None:
            remaining = self._rate_limit_delay - (time.monotonic() - self._last_request_at)
            if remaining > 0:
                time.sleep(remaining)
        query = dict(params or {})
        if self._mailto:
            query["mailto"] = self._mailto
        response = self._session.get(
            f"{OPENALEX_API_URL}{path}",
            params=query,
            timeout=self._timeout_seconds,
        )
        self._last_request_at = time.monotonic()
        if response.status_code in {404, 429}:
            LOGGER.warning(
                "OpenAlex returned HTTP %d for %s; retaining unknown metadata",
                response.status_code,
                path,
            )
            return None
        response.raise_for_status()
        return response.json()

    def _lookup_work(
        self, *, arxiv_id: str, title: str, doi: str = ""
    ) -> Mapping[str, Any] | None:
        return self._lookup_work_by_identifier(
            arxiv_id=arxiv_id,
            title=title,
            doi=doi,
        )

    def _lookup_work_by_identifier(
        self, *, arxiv_id: str, title: str, doi: str = ""
    ) -> Mapping[str, Any] | None:
        normalized_doi = doi.strip().lower()
        if normalized_doi:
            normalized_doi = re.sub(r"^https?://(dx\.)?doi\.org/", "", normalized_doi)
            payload = self._get_json(
                "/works",
                params={"filter": f"doi:{normalized_doi}", "per-page": 50},
            )
            results = payload.get("results") if isinstance(payload, Mapping) else None
            matches = [
                work for work in results or [] if isinstance(work, Mapping)
            ] if isinstance(results, list) else []
            if len(matches) == 1:
                return matches[0]
            if matches:
                exact_doi_matches = [
                    work
                    for work in matches
                    if isinstance(work.get("doi"), str)
                    and work["doi"].rstrip("/").lower().endswith(normalized_doi)
                ]
                if len(exact_doi_matches) == 1:
                    return exact_doi_matches[0]

        arxiv_suffix = arxiv_id.strip().lower().removeprefix("arxiv:")
        arxiv_suffix = re.sub(r"v\d+$", "", arxiv_suffix)
        if arxiv_suffix:
            # Prefer arXiv's DataCite DOI first (higher recall on merged/published works)
            arxiv_doi = f"10.48550/arxiv.{arxiv_suffix}"
            payload = self._get_json(
                "/works",
                params={"filter": f"doi:{arxiv_doi}", "per-page": 50},
            )
            if payload is None:
                return None
            results = payload.get("results") if isinstance(payload, Mapping) else None
            candidates = [
                work for work in results or [] if isinstance(work, Mapping)
            ] if isinstance(results, list) else []
            if candidates:
                exact_matches = [
                    work
                    for work in candidates
                    if self._work_matches_arxiv(work, arxiv_suffix)
                    or (
                        isinstance(work.get("doi"), str)
                        and arxiv_doi in work["doi"].lower()
                    )
                    or (
                        title.strip()
                        and isinstance(work.get("title"), str)
                        and _normalized_text(work["title"]) == _normalized_text(title)
                    )
                ]
                if len(exact_matches) == 1:
                    return exact_matches[0]
                if len(candidates) == 1:
                    return candidates[0]
                return None

            # Fallback to landing_page_url when arXiv DOI was not indexed
            payload = self._get_json(
                "/works",
                params={
                    "filter": (
                        "locations.landing_page_url:"
                        f"https://arxiv.org/abs/{arxiv_suffix}"
                    ),
                    "per-page": 50,
                },
            )
            if payload is None:
                return None
            results = payload.get("results") if isinstance(payload, Mapping) else None
            candidates = [
                work for work in results or [] if isinstance(work, Mapping)
            ] if isinstance(results, list) else []
            exact_matches = [
                work
                for work in candidates
                if self._work_matches_arxiv(work, arxiv_suffix)
                or (
                    title.strip()
                    and isinstance(work.get("title"), str)
                    and _normalized_text(work["title"]) == _normalized_text(title)
                )
            ]
            if len(exact_matches) == 1:
                return exact_matches[0]
            if candidates:
                return None

        if not title.strip():
            return None
        payload = self._get_json(
            "/works",
            params={"search": title.strip(), "per-page": 50},
        )
        results = payload.get("results") if isinstance(payload, Mapping) else None
        exact_matches = [
            work
            for work in results or []
            if isinstance(work, Mapping)
            and isinstance(work.get("title"), str)
            and _normalized_text(work["title"]) == _normalized_text(title)
        ] if isinstance(results, list) else []
        return exact_matches[0] if len(exact_matches) == 1 else None

    @staticmethod
    def _work_matches_arxiv(work: Mapping[str, Any], arxiv_suffix: str) -> bool:
        urls = [
            str(location.get("landing_page_url", "")).lower()
            for location in work.get("locations", [])
            if isinstance(location, Mapping)
        ] if isinstance(work.get("locations"), list) else []
        return any(
            re.search(
                rf"(?:arxiv\.org/(?:abs|pdf)/){re.escape(arxiv_suffix)}(?:v\d+)?(?:\.pdf)?(?:$|[?#])",
                url,
            )
            for url in urls
        )

    def _find_work(self, paper: Mapping[str, Any]) -> Mapping[str, Any] | None:
        paper_id = str(paper.get("paper_id", "")).strip()
        if paper_id in self._works:
            return self._works[paper_id]
        title = paper.get("title")
        title = title if isinstance(title, str) else ""
        arxiv_id = str(paper.get("arxiv_id", paper_id))
        doi = paper.get("doi")
        doi = doi if isinstance(doi, str) else ""
        work = self._lookup_work_by_identifier(
            arxiv_id=arxiv_id,
            title=title,
            doi=doi,
        )
        self._works[paper_id] = work
        return work

    def _author_profile_stats(
        self, author_id: str
    ) -> tuple[int | None, int | None, str, str, str]:
        if author_id in self._author_profiles:
            return self._author_profiles[author_id]
        payload = self._get_json(
            f"/authors/{author_id.rsplit('/', 1)[-1]}",
        )
        result = extract_plausible_first_year(
            payload, min_plausible_year=self._min_plausible_year
        )
        self._author_profiles[author_id] = result
        return result

    def _first_publication_year(self, author_id: str) -> int | None:
        return self._author_profile_stats(author_id)[0]

    def _arxiv_first_publication_year(self, author_name: str) -> int | None:
        cache_key = _normalized_text(author_name)
        if cache_key in self._arxiv_first_publication_years:
            return self._arxiv_first_publication_years[cache_key]
        escaped_name = author_name.replace("\\", "\\\\").replace('"', '\\"')
        papers = self._arxiv_client.query(
            f'au:"{escaped_name}"',
            start=0,
            max_results=100,
            sort_by="submittedDate",
            sort_order="ascending",
        )
        matching_years = [
            int(str(paper.get("published", ""))[:4])
            for paper in papers
            if isinstance(paper, Mapping)
            and isinstance(paper.get("authors"), list)
            and any(
                isinstance(name, str)
                and _normalized_text(name) == cache_key
                for name in paper["authors"]
            )
            and str(paper.get("published", ""))[:4].isdigit()
        ]
        result = min(matching_years) if matching_years else None
        self._arxiv_first_publication_years[cache_key] = result
        return result

    @staticmethod
    def _country_from_email(email: object) -> str:
        country, _ = resolve_country_from_email(email)
        return country

    def _affiliations_from_authorship(
        self,
        authorship: Mapping[str, Any],
        email: object,
    ) -> tuple[list[str], list[str], str]:
        """Extract ALL point-in-time countries & RORs from an OpenAlex authorship."""
        countries: list[str] = []
        rors: list[str] = []

        institutions = authorship.get("institutions")
        if isinstance(institutions, list):
            for inst in institutions:
                if not isinstance(inst, Mapping):
                    continue
                code = str(inst.get("country_code") or "").strip().upper()
                if is_iso_country_code(code) and code not in countries:
                    countries.append(code)
                ror = _valid_ror(inst.get("ror"))
                if ror and ror not in rors:
                    rors.append(ror)

        # OpenAlex may populate authorship.countries directly from raw address strings
        raw_countries = authorship.get("countries")
        has_direct_country = False
        if isinstance(raw_countries, list):
            for raw_code in raw_countries:
                code = str(raw_code or "").strip().upper()
                if is_iso_country_code(code) and code not in countries:
                    countries.append(code)
                    has_direct_country = True

        if countries:
            source = "openalex_ror" if rors else ("openalex_raw_country" if has_direct_country else "openalex_institution")
            return countries, rors, source

        # Fallback: match OpenAlex raw_affiliation_strings via ROR v2 chosen=true
        raw_strings = authorship.get("raw_affiliation_strings")
        if self._ror_matcher is not None and isinstance(raw_strings, list):
            for raw_str in raw_strings:
                if not isinstance(raw_str, str):
                    continue
                matched = self._ror_matcher.match(raw_str)
                if matched is not None:
                    if matched.country_code not in countries:
                        countries.append(matched.country_code)
                    if matched.ror_id not in rors:
                        rors.append(matched.ror_id)
            if countries:
                return countries, rors, "openalex_raw_ror_v2"

        email_country, email_source = resolve_country_from_email(email)
        if email_country != "UNKNOWN":
            return [email_country], [], email_source
        return [], [], "unknown"

    @classmethod
    def _country_from_affiliation(
        cls, authorship: Mapping[str, Any], email: object
    ) -> tuple[str, str]:
        institutions = authorship.get("institutions")
        first_institution = (
            institutions[0]
            if isinstance(institutions, list)
            and institutions
            and isinstance(institutions[0], Mapping)
            else None
        )
        country_code = (
            first_institution.get("country_code")
            if isinstance(first_institution, Mapping)
            else None
        )
        ror_id = (
            _valid_ror(first_institution.get("ror"))
            if isinstance(first_institution, Mapping)
            else None
        )
        return (
            country_code
            if is_iso_country_code(country_code)
            else cls._country_from_email(email),
            ror_id or "UNKNOWN",
        )

    @staticmethod
    def _match_authorship(
        authorships: Sequence[Any], full_name: str
    ) -> Mapping[str, Any] | None:
        target = _normalized_text(full_name)
        if not target:
            return None
        exact = [
            authorship
            for authorship in authorships
            if isinstance(authorship, Mapping)
            and isinstance(authorship.get("author"), Mapping)
            and isinstance(authorship["author"].get("display_name"), str)
            and _normalized_text(authorship["author"]["display_name"]) == target
        ]
        if len(exact) == 1:
            return exact[0]
        if len(exact) > 1:
            return None

        parts = target.split()
        if len(parts) < 2:
            return None
        surname, first_init = parts[-1], parts[0][0]
        fuzzy = []
        for authorship in authorships:
            if not (
                isinstance(authorship, Mapping)
                and isinstance(authorship.get("author"), Mapping)
                and isinstance(authorship["author"].get("display_name"), str)
            ):
                continue
            cand_norm = _normalized_text(authorship["author"]["display_name"])
            cand_parts = cand_norm.split()
            if (
                len(cand_parts) >= 2
                and cand_parts[-1] == surname
                and cand_parts[0].startswith(first_init)
            ):
                fuzzy.append(authorship)
        return fuzzy[0] if len(fuzzy) == 1 else None

    def get_paper_affiliations(
        self, arxiv_id: str, title: str
    ) -> list[dict[str, Any]]:
        """Return matched OpenAlex authorships or an empty list when unresolved."""
        work = self._lookup_work(arxiv_id=arxiv_id, title=title)
        if work is None:
            return []
        authorships = work.get("authorships")
        return (
            [dict(authorship) for authorship in authorships if isinstance(authorship, Mapping)]
            if isinstance(authorships, list)
            else []
        )

    def get_author_career_stats(
        self,
        openalex_author_id: str,
        *,
        pub_year: int | None = None,
    ) -> dict[str, Any]:
        """Fetch first publication year and derive plausibility-guarded age/cohorts."""
        first_year, first_year_min2, orcid, age_source, flag = self._author_profile_stats(
            openalex_author_id
        )
        return self._build_career_dict(
            first_year=first_year,
            first_year_min2=first_year_min2,
            pub_year=pub_year,
            orcid=orcid,
            age_source=age_source,
            flag=flag,
        )

    def _build_career_dict(
        self,
        *,
        first_year: int | None,
        first_year_min2: int | None,
        pub_year: int | None,
        orcid: str,
        age_source: str,
        flag: str,
    ) -> dict[str, Any]:
        if (
            first_year is None
            or not isinstance(pub_year, int)
            or isinstance(pub_year, bool)
        ):
            return {
                "orcid": orcid,
                "first_publication_year": first_year if first_year is not None else -1,
                "first_year_min2": first_year_min2 if first_year_min2 is not None else -1,
                "academic_age": -1,
                "academic_cohort": "unknown",
                "academic_cohort_5yr": "unknown",
                "academic_cohort_rg2020": "unknown",
                "age_source": "unknown",
                "age_plausibility_flag": flag,
            }
        if pub_year < first_year:
            return {
                "orcid": orcid,
                "first_publication_year": first_year,
                "first_year_min2": first_year_min2 if first_year_min2 is not None else -1,
                "academic_age": -1,
                "academic_cohort": "unknown",
                "academic_cohort_5yr": "unknown",
                "academic_cohort_rg2020": "unknown",
                "age_source": age_source,
                "age_plausibility_flag": "negative_age_and_error",
            }
        academic_age = pub_year - first_year
        if academic_age > self._max_career_span_without_orcid and orcid == "UNKNOWN":
            return {
                "orcid": orcid,
                "first_publication_year": first_year,
                "first_year_min2": first_year_min2 if first_year_min2 is not None else -1,
                "academic_age": -1,
                "academic_cohort": "unknown",
                "academic_cohort_5yr": "unknown",
                "academic_cohort_rg2020": "unknown",
                "age_source": age_source,
                "age_plausibility_flag": "implausible_homonym_suspect",
            }
        return {
            "orcid": orcid,
            "first_publication_year": first_year,
            "first_year_min2": first_year_min2 if first_year_min2 is not None else first_year,
            "academic_age": academic_age,
            "academic_cohort": self._cohort_for_age(academic_age),
            "academic_cohort_5yr": cohort_for_age(academic_age, self._brackets_5yr),
            "academic_cohort_rg2020": cohort_for_age(academic_age, self._brackets_rg2020),
            "age_source": age_source,
            "age_plausibility_flag": flag,
        }

    def _cohort_for_age(self, academic_age: int) -> str:
        return cohort_for_age(academic_age, self._brackets)

    def enrich_authors(
        self,
        papers: Sequence[Mapping[str, Any]],
        authors: Sequence[Mapping[str, Any]],
    ) -> dict[str, dict[str, Any]]:
        """Return OpenAlex + optional ROR/arXiv-HTML metadata keyed by record_id."""
        papers_by_id = {
            str(paper.get("paper_id", "")): paper
            for paper in papers
            if paper.get("paper_id") is not None
        }
        work_cache: dict[str, Mapping[str, Any] | None] = {}
        metadata_by_record: dict[str, dict[str, Any]] = {}

        for author in authors:
            record_id = str(author.get("record_id", ""))
            paper_id = str(author.get("paper_id", ""))
            paper = papers_by_id.get(paper_id)
            if paper is None:
                metadata_by_record[record_id] = dict(UNKNOWN_AUTHOR_METADATA)
                continue
            if paper_id not in work_cache:
                work_cache[paper_id] = self._find_work(paper)
            work = work_cache[paper_id]
            full_name = author.get("full_name")
            authorships = work.get("authorships") if isinstance(work, Mapping) else []
            matched_authorship = (
                self._match_authorship(authorships or [], full_name)
                if isinstance(full_name, str)
                else None
            )
            openalex_author = (
                matched_authorship.get("author")
                if isinstance(matched_authorship, Mapping)
                else None
            )
            candidate_author_id = (
                openalex_author.get("id")
                if isinstance(openalex_author, Mapping)
                else None
            )
            author_id = (
                candidate_author_id
                if isinstance(candidate_author_id, str)
                and candidate_author_id.startswith("https://openalex.org/A")
                else None
            )

            email = author.get("email")
            if matched_authorship is not None:
                countries, rors, country_source = self._affiliations_from_authorship(
                    matched_authorship, email
                )
            else:
                email_country, email_source = resolve_country_from_email(email)
                countries = [email_country] if email_country != "UNKNOWN" else []
                rors = []
                country_source = email_source

            # Fallback to arXiv LaTeXML HTML when OpenAlex + email yielded no country
            if not countries and self._html_extractor is not None:
                html_res = self._html_extractor.extract_paper(paper_id)
                if html_res is not None:
                    norm = _normalized_text(full_name) if isinstance(full_name, str) else ""
                    if norm and norm in html_res.by_author:
                        countries, rors, country_source = html_res.by_author[norm]
                    elif html_res.paper_countries:
                        countries = list(html_res.paper_countries)
                        rors = list(html_res.paper_rors)
                        country_source = html_res.paper_source

            primary_country = countries[0] if countries else "UNKNOWN"
            primary_ror = rors[0] if rors else "UNKNOWN"
            country_weight = round(1.0 / len(countries), 6) if countries else 0.0

            paper_year_value = str(paper.get("published", ""))[:4]
            paper_year = int(paper_year_value) if paper_year_value.isdigit() else None

            career: dict[str, Any]
            if author_id is not None:
                career = self.get_author_career_stats(author_id, pub_year=paper_year)
            else:
                career = {
                    "orcid": "UNKNOWN",
                    "first_publication_year": -1,
                    "first_year_min2": -1,
                    "academic_age": -1,
                    "academic_cohort": "unknown",
                    "academic_cohort_5yr": "unknown",
                    "academic_cohort_rg2020": "unknown",
                    "age_source": "unknown",
                    "age_plausibility_flag": "none",
                }

            if (
                career["academic_age"] < 0
                and career["age_plausibility_flag"] == "none"
                and isinstance(full_name, str)
                and full_name.strip()
                and paper_year is not None
            ):
                arxiv_year = self._arxiv_first_publication_year(full_name)
                if arxiv_year is not None and paper_year >= arxiv_year:
                    career = self._build_career_dict(
                        first_year=arxiv_year,
                        first_year_min2=arxiv_year,
                        pub_year=paper_year,
                        orcid=career["orcid"],
                        age_source="arxiv_fallback",
                        flag="left_censored_arxiv",
                    )

            metadata_by_record[record_id] = {
                "openalex_author_id": author_id or "UNKNOWN",
                "country": primary_country,
                "all_countries": "|".join(countries),
                "ror_id": primary_ror,
                "all_ror_ids": "|".join(rors),
                "country_source": country_source,
                "country_weight": country_weight,
                **career,
            }
        return metadata_by_record


class OpenAlexEnricher(OpenAlexClient):
    """Compatibility name for the Phase 1 OpenAlex enrichment API."""
