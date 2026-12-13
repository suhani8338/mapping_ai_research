"""Extract institutional affiliations and emails from arXiv LaTeXML HTML pages."""

from __future__ import annotations

import logging
import re
import time
import unicodedata
from dataclasses import dataclass
from typing import Any

import requests
from bs4 import BeautifulSoup

from src.enrichment.email_domains import extract_email_domains, resolve_country_from_domain
from src.enrichment.ror_matcher import RorAffiliationMatcher, clean_affiliation_string

LOGGER = logging.getLogger(__name__)
ARXIV_HTML_URL = "https://arxiv.org/html/{paper_id}"

_EMAIL_RE = re.compile(
    r"(?:[\w.+-]+|\{[^}]+\})@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"
)


def _norm_name(name: str) -> str:
    decomposed = unicodedata.normalize("NFKD", name)
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return " ".join(re.sub(r"[^a-z0-9 ]+", " ", ascii_only.lower()).split())


@dataclass(frozen=True)
class HtmlAffiliationResult:
    """Resolved affiliations for a single arXiv paper from /html/<paper_id>."""

    by_author: dict[str, tuple[list[str], list[str], str]]
    paper_countries: list[str]
    paper_rors: list[str]
    paper_source: str


class ArxivHtmlAffiliationExtractor:
    """Fetch https://arxiv.org/html/<paper_id> and resolve ltx_authors affiliations via ROR v2 + email domains."""

    def __init__(
        self,
        *,
        ror_matcher: RorAffiliationMatcher | None = None,
        session: requests.Session | None = None,
        delay_seconds: float = 0.4,
        timeout_seconds: float = 15.0,
    ) -> None:
        self._ror_matcher = ror_matcher or RorAffiliationMatcher()
        self._session = session or requests.Session()
        self._delay_seconds = float(delay_seconds)
        self._timeout_seconds = float(timeout_seconds)
        self._last_request_at: float | None = None
        self._cache: dict[str, HtmlAffiliationResult | None] = {}

    def _wait_rate_limit(self) -> None:
        if self._last_request_at is not None:
            remaining = self._delay_seconds - (time.monotonic() - self._last_request_at)
            if remaining > 0:
                time.sleep(remaining)

    def extract_paper(self, paper_id: str) -> HtmlAffiliationResult | None:
        clean_id = str(paper_id).strip().split("v", 1)[0]
        if not clean_id:
            return None
        if clean_id in self._cache:
            return self._cache[clean_id]

        self._wait_rate_limit()
        url = ARXIV_HTML_URL.format(paper_id=clean_id)
        try:
            response = self._session.get(url, timeout=self._timeout_seconds)
            self._last_request_at = time.monotonic()
        except requests.RequestException as exc:
            LOGGER.warning("arXiv HTML fetch failed for %s: %s", clean_id, exc)
            self._cache[clean_id] = None
            return None

        if response.status_code != 200 or not response.text:
            self._cache[clean_id] = None
            return None

        result = self.parse_html(response.text)
        self._cache[clean_id] = result
        return result

    def parse_html(self, html: str) -> HtmlAffiliationResult | None:
        """Parse ltx_authors DOM blocks and resolve affiliations via ROR v2 and email domains."""
        soup = BeautifulSoup(html, "html.parser")
        authors_div = soup.find(class_="ltx_authors")
        if authors_div is None:
            return None

        by_author: dict[str, tuple[list[str], list[str], str]] = {}
        paper_aff_strings: list[str] = []
        paper_email_domains: list[str] = []

        # Collect structured ltx_creator blocks when present
        creators = authors_div.find_all(class_="ltx_creator")
        for creator in creators:
            person_el = creator.find(class_="ltx_personname")
            person_name = (
                person_el.get_text(" ", strip=True) if person_el is not None else ""
            )
            aff_els = creator.find_all(class_="ltx_role_affiliation")
            email_els = creator.find_all(class_="ltx_role_email")

            creator_affs: list[str] = []
            for el in aff_els:
                raw_text = el.get_text(" ", strip=True)
                raw_text = re.sub(r"^Affiliation:\s*", "", raw_text, flags=re.IGNORECASE)
                for chunk in self._split_affiliation_chunks(raw_text):
                    if chunk not in creator_affs:
                        creator_affs.append(chunk)
                    if chunk not in paper_aff_strings:
                        paper_aff_strings.append(chunk)

            creator_domains: list[str] = []
            for el in email_els:
                for dom in extract_email_domains(el.get_text(" ", strip=True)):
                    if dom not in creator_domains:
                        creator_domains.append(dom)
                    if dom not in paper_email_domains:
                        paper_email_domains.append(dom)
            # Also catch inline emails inside creator text
            for dom in extract_email_domains(creator.get_text(" ", strip=True)):
                if dom not in creator_domains:
                    creator_domains.append(dom)
                if dom not in paper_email_domains:
                    paper_email_domains.append(dom)

            norm_person = _norm_name(person_name)
            # Only bind creator-level affiliations to a single author when person_name looks like one author
            if norm_person and len(norm_person.split()) <= 5 and "," not in person_name:
                countries, rors, source = self._resolve_signals(
                    creator_affs, creator_domains, author_level=True
                )
                if countries:
                    by_author[norm_person] = (countries, rors, source)

        # Also inspect any affiliation/email spans or notes outside individual ltx_creator blocks
        for el in authors_div.find_all(class_="ltx_role_affiliation"):
            raw_text = re.sub(
                r"^Affiliation:\s*", "", el.get_text(" ", strip=True), flags=re.IGNORECASE
            )
            for chunk in self._split_affiliation_chunks(raw_text):
                if chunk not in paper_aff_strings:
                    paper_aff_strings.append(chunk)

        for dom in extract_email_domains(authors_div.get_text(" ", strip=True)):
            if dom not in paper_email_domains:
                paper_email_domains.append(dom)

        # Fallback: extract lines containing institutional keywords from ltx_author_notes
        for note in authors_div.find_all(class_="ltx_author_notes"):
            note_text = note.get_text("\n", strip=True)
            for dom in extract_email_domains(note_text):
                if dom not in paper_email_domains:
                    paper_email_domains.append(dom)
            for line in note_text.splitlines():
                line_no_email = _EMAIL_RE.sub("", line).strip()
                for chunk in self._split_affiliation_chunks(line_no_email):
                    if self._looks_like_institution(chunk) and chunk not in paper_aff_strings:
                        paper_aff_strings.append(chunk)

        paper_countries, paper_rors, paper_source = self._resolve_signals(
            paper_aff_strings, paper_email_domains, author_level=False
        )
        if not by_author and not paper_countries:
            return None
        return HtmlAffiliationResult(
            by_author=by_author,
            paper_countries=paper_countries,
            paper_rors=paper_rors,
            paper_source=paper_source,
        )

    def _resolve_signals(
        self,
        aff_strings: list[str],
        email_domains: list[str],
        *,
        author_level: bool,
    ) -> tuple[list[str], list[str], str]:
        countries: list[str] = []
        rors: list[str] = []
        source = "unknown"

        for aff in aff_strings:
            match = self._ror_matcher.match(aff)
            if match is not None:
                if match.country_code not in countries:
                    countries.append(match.country_code)
                if match.ror_id not in rors:
                    rors.append(match.ror_id)

        if countries:
            source = "arxiv_html_author_ror" if author_level else "arxiv_html_paper_ror"
            return countries, rors, source

        email_sources: list[str] = []
        for dom in email_domains:
            country, dom_source = resolve_country_from_domain(dom)
            if country != "UNKNOWN":
                if country not in countries:
                    countries.append(country)
                email_sources.append(dom_source)

        if countries:
            prefix = "arxiv_html_author_" if author_level else "arxiv_html_paper_"
            source = f"{prefix}{email_sources[0]}"
        return countries, rors, source

    @staticmethod
    def _split_affiliation_chunks(text: str) -> list[str]:
        if not text:
            return []
        parts = re.split(r"[\n;•|]+|(?:^|\s)[†‡§¶⋆⋄]+(?:\s|$)", text)
        chunks: list[str] = []
        for part in parts:
            cleaned = clean_affiliation_string(part)
            if cleaned and len(cleaned) <= 180:
                chunks.append(cleaned)
        return chunks

    @staticmethod
    def _looks_like_institution(text: str) -> bool:
        return bool(
            re.search(
                r"\b(?:university|universit[eéä]|institute|college|school|hospital|"
                r"laboratory|lab|labs|center|centre|research|academy|polytechnic|"
                r"department|faculty|eth\s+zurich|epfl|mit|inria|cnrs|riken|csiro|mila)\b",
                text,
                flags=re.IGNORECASE,
            )
        )
