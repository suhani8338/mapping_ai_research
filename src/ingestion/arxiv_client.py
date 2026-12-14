"""Small arXiv Atom API client with pagination and polite request spacing."""

from __future__ import annotations

import logging
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import urlencode

import requests

ARXIV_API_URL = "https://export.arxiv.org/api/query"
ATOM_NAMESPACE = {"atom": "http://www.w3.org/2005/Atom"}
ARXIV_NAMESPACE = {"arxiv": "http://arxiv.org/schemas/atom"}
DEFAULT_USER_AGENT = (
    "gendered-ai-research/0.1 (https://github.com/suhani8338/mapping_ai_research)"
)
LOGGER = logging.getLogger(__name__)


class ArxivClient:
    MAX_ATTEMPTS = 8
    MAX_BACKOFF_SECONDS = 120.0

    @classmethod
    def _parse_retry_after(cls, header_value: str) -> float | None:
        raw = header_value.strip()
        if not raw:
            return None
        try:
            return float(raw)
        except ValueError:
            pass
        try:
            retry_at = parsedate_to_datetime(raw)
        except (TypeError, ValueError):
            return None
        if retry_at.tzinfo is None:
            retry_at = retry_at.replace(tzinfo=timezone.utc)
        return (retry_at - datetime.now(timezone.utc)).total_seconds()

    @classmethod
    def _retry_delay(cls, response: requests.Response, attempt: int) -> float:
        delay = cls._parse_retry_after(response.headers.get("Retry-After", ""))
        if delay is None:
            delay = 5.0 * 2**attempt if response.status_code == 429 else 2.0**attempt
        return min(max(delay, 0.0), cls.MAX_BACKOFF_SECONDS)

    @classmethod
    def _transport_retry_delay(cls, attempt: int) -> float:
        return min(5.0 * 2**attempt, cls.MAX_BACKOFF_SECONDS)

    def __init__(
        self,
        *,
        session: requests.Session | None = None,
        delay_seconds: float = 4.0,
        timeout_seconds: float = 60.0,
        user_agent: str = DEFAULT_USER_AGENT,
    ) -> None:
        if delay_seconds < 0:
            raise ValueError("delay_seconds must be non-negative")
        if timeout_seconds <= 0:
            raise ValueError("timeout_seconds must be positive")
        if session is None:
            self._session = requests.Session()
            self._session.headers["User-Agent"] = user_agent
        else:
            self._session = session
        self._delay_seconds = delay_seconds
        self._timeout_seconds = timeout_seconds
        self._last_request_at: float | None = None

    def query(
        self,
        search_query: str,
        *,
        start: int = 0,
        max_results: int = 100,
        sort_by: str = "relevance",
        sort_order: str = "descending",
    ) -> list[dict[str, Any]]:
        """Fetch one result page and return normalized paper and author fields."""
        if start < 0 or max_results < 1:
            raise ValueError("start must be non-negative and max_results positive")
        if sort_by not in {"relevance", "lastUpdatedDate", "submittedDate"}:
            raise ValueError("sort_by must be relevance, lastUpdatedDate, or submittedDate")
        if sort_order not in {"ascending", "descending"}:
            raise ValueError("sort_order must be ascending or descending")
        params = urlencode(
            {
                "search_query": search_query,
                "start": start,
                "max_results": max_results,
                "sortBy": sort_by,
                "sortOrder": sort_order,
            }
        )
        for attempt in range(self.MAX_ATTEMPTS):
            self._wait_for_rate_limit()
            try:
                response = self._session.get(
                    f"{ARXIV_API_URL}?{params}", timeout=self._timeout_seconds
                )
            except (requests.exceptions.Timeout, requests.exceptions.ConnectionError) as exc:
                self._last_request_at = time.monotonic()
                if attempt == self.MAX_ATTEMPTS - 1:
                    raise
                delay = self._transport_retry_delay(attempt)
                LOGGER.warning(
                    "arXiv request failed (attempt %d/%d): %s; retrying in %.1fs",
                    attempt + 1,
                    self.MAX_ATTEMPTS,
                    exc,
                    delay,
                )
                time.sleep(delay)
                continue
            self._last_request_at = time.monotonic()
            if (
                response.status_code in {429, 500, 502, 503, 504}
                and attempt < self.MAX_ATTEMPTS - 1
            ):
                delay = self._retry_delay(response, attempt)
                LOGGER.warning(
                    "arXiv request returned HTTP %d (attempt %d/%d); retrying in %.1fs",
                    response.status_code,
                    attempt + 1,
                    self.MAX_ATTEMPTS,
                    delay,
                )
                time.sleep(delay)
                continue
            response.raise_for_status()
            return self._parse_feed(response.text)
        raise RuntimeError("arXiv request retry loop exited unexpectedly")

    def _wait_for_rate_limit(self) -> None:
        if self._last_request_at is not None:
            elapsed = time.monotonic() - self._last_request_at
            remaining = self._delay_seconds - elapsed
            if remaining > 0:
                time.sleep(remaining)

    @staticmethod
    def _parse_feed(xml_text: str) -> list[dict[str, Any]]:
        root = ET.fromstring(xml_text)
        entries: list[dict[str, Any]] = []
        for entry in root.findall("atom:entry", ATOM_NAMESPACE):
            identifier = entry.findtext("atom:id", default="", namespaces=ATOM_NAMESPACE)
            paper_id = identifier.rsplit("/", 1)[-1].split("v", 1)[0]
            author_elements = entry.findall("atom:author", ATOM_NAMESPACE)
            authors = [
                author.findtext("atom:name", default="", namespaces=ATOM_NAMESPACE)
                for author in author_elements
            ]
            author_records = []
            for index, (name, author) in enumerate(zip(authors, author_elements)):
                author_record: dict[str, str] = {
                    "full_name": name,
                    "author_order": (
                        "first"
                        if len(authors) == 1 or index == 0
                        else "last"
                        if index == len(authors) - 1
                        else "middle"
                    ),
                }
                email = author.findtext(
                    "atom:email",
                    default="",
                    namespaces={**ATOM_NAMESPACE, **ARXIV_NAMESPACE},
                ).strip() or author.findtext(
                    "arxiv:email", default="", namespaces=ARXIV_NAMESPACE
                ).strip()
                if email:
                    author_record["email"] = email
                author_records.append(author_record)
            categories = [
                category.attrib["term"]
                for category in entry.findall("atom:category", ATOM_NAMESPACE)
                if "term" in category.attrib
            ]
            primary_category = entry.find(
                "arxiv:primary_category", ARXIV_NAMESPACE
            )
            doi = entry.findtext(
                "arxiv:doi",
                default="",
                namespaces=ARXIV_NAMESPACE,
            ).strip() or entry.findtext(
                "atom:doi",
                default="",
                namespaces=ATOM_NAMESPACE,
            ).strip()
            entries.append(
                {
                    "paper_id": paper_id,
                    **({"doi": doi} if doi else {}),
                    "title": " ".join(
                        entry.findtext(
                            "atom:title", default="", namespaces=ATOM_NAMESPACE
                        ).split()
                    ),
                    "published": entry.findtext(
                        "atom:published", default="", namespaces=ATOM_NAMESPACE
                    ),
                    "authors": authors,
                    "author_records": author_records,
                    "categories": categories,
                    "primary_category": (
                        primary_category.attrib.get("term", "")
                        if primary_category is not None
                        else ""
                    ),
                }
            )
        return entries
