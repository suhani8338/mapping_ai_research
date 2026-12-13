"""ROR v2 affiliation string matcher strictly honoring chosen=true."""

from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import requests

from src.enrichment.countries import is_iso_country_code

LOGGER = logging.getLogger(__name__)
ROR_V2_ORGS_URL = "https://api.ror.org/v2/organizations"

_LEADING_MARKERS = re.compile(r"^[\s\d,;*†‡§¶⋆⋄•·\-\(\)\[\]]+")
_IGNORE_PATTERNS = re.compile(
    r"^(?:independent\s+researchers?|equal\s+contribution|corresponding\s+author|"
    r"project\s+lead|work\s+done\s+during.*|[a-z](?:\s*,\s*[a-z])*)$",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class RorMatch:
    ror_id: str
    country_code: str
    institution_name: str


def clean_affiliation_string(raw: str) -> str:
    """Strip footnote symbols/superscripts and reject non-institutional fragments."""
    if not isinstance(raw, str):
        return ""
    cleaned = " ".join(raw.split())
    cleaned = _LEADING_MARKERS.sub("", cleaned).strip(" ,;:-")
    if len(re.sub(r"[^A-Za-z]", "", cleaned)) < 3:
        return ""
    if _IGNORE_PATTERNS.match(cleaned):
        return ""
    return cleaned


class RorAffiliationMatcher:
    """Query the ROR v2 affiliation endpoint and accept only chosen=true matches."""

    def __init__(
        self,
        *,
        session: requests.Session | None = None,
        rate_limit_delay: float = 0.1,
        timeout_seconds: float = 15.0,
        cache_path: str | Path | None = None,
    ) -> None:
        self._session = session or requests.Session()
        self._rate_limit_delay = float(rate_limit_delay)
        self._timeout_seconds = float(timeout_seconds)
        self._last_request_at: float | None = None
        self._cache_path = Path(cache_path) if cache_path is not None else None
        self._cache: dict[str, dict[str, str] | None] = {}
        if self._cache_path is not None and self._cache_path.is_file():
            try:
                loaded = json.loads(self._cache_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    self._cache = loaded
            except Exception as exc:
                LOGGER.warning("Could not load ROR cache %s: %s", self._cache_path, exc)

    def save_cache(self) -> None:
        if self._cache_path is None:
            return
        self._cache_path.parent.mkdir(parents=True, exist_ok=True)
        self._cache_path.write_text(
            json.dumps(self._cache, ensure_ascii=False),
            encoding="utf-8",
        )

    def _wait_rate_limit(self) -> None:
        if self._last_request_at is not None:
            remaining = self._rate_limit_delay - (time.monotonic() - self._last_request_at)
            if remaining > 0:
                time.sleep(remaining)

    def match(self, raw_affiliation: str) -> RorMatch | None:
        cleaned = clean_affiliation_string(raw_affiliation)
        if not cleaned:
            return None
        cache_key = cleaned.casefold()
        if cache_key in self._cache:
            cached = self._cache[cache_key]
            if cached is None:
                return None
            return RorMatch(
                ror_id=cached["ror_id"],
                country_code=cached["country_code"],
                institution_name=cached.get("institution_name", ""),
            )

        for attempt in range(3):
            self._wait_rate_limit()
            try:
                response = self._session.get(
                    ROR_V2_ORGS_URL,
                    params={"affiliation": cleaned},
                    timeout=self._timeout_seconds,
                )
                self._last_request_at = time.monotonic()
            except requests.RequestException as exc:
                LOGGER.warning("ROR API error for %r: %s", cleaned[:60], exc)
                if attempt < 2:
                    time.sleep(1.0 * (attempt + 1))
                    continue
                return None

            if response.status_code == 429:
                time.sleep(1.5 * (attempt + 1))
                continue
            if response.status_code >= 400:
                LOGGER.warning(
                    "ROR API HTTP %d for %r", response.status_code, cleaned[:60]
                )
                return None

            payload = response.json()
            result = self._extract_chosen(payload)
            self._cache[cache_key] = (
                {
                    "ror_id": result.ror_id,
                    "country_code": result.country_code,
                    "institution_name": result.institution_name,
                }
                if result is not None
                else None
            )
            return result
        return None

    @staticmethod
    def _extract_chosen(payload: Any) -> RorMatch | None:
        items = payload.get("items") if isinstance(payload, dict) else None
        if not isinstance(items, list):
            return None
        for item in items:
            if not isinstance(item, dict) or item.get("chosen") is not True:
                continue
            org = item.get("organization")
            if not isinstance(org, dict):
                continue
            ror_id = str(org.get("id") or "").strip()
            country_code = ""
            for loc in org.get("locations") or []:
                if not isinstance(loc, dict):
                    continue
                geo = loc.get("geonames_details")
                if isinstance(geo, dict):
                    candidate = str(geo.get("country_code") or "").strip().upper()
                    if is_iso_country_code(candidate):
                        country_code = candidate
                        break
            if not country_code:
                # Fallback for ROR v1-shaped test fixtures if encountered
                country_obj = org.get("country")
                if isinstance(country_obj, dict):
                    candidate = str(country_obj.get("country_code") or "").strip().upper()
                    if is_iso_country_code(candidate):
                        country_code = candidate
            name = ""
            for n in org.get("names") or []:
                if isinstance(n, dict) and "ror_display" in (n.get("types") or []):
                    name = str(n.get("value") or "")
                    break
            if not name:
                name = str(org.get("name") or "")
            if ror_id and is_iso_country_code(country_code):
                return RorMatch(ror_id=ror_id, country_code=country_code, institution_name=name)
        return None
