"""Normalize person names into given and family name components."""

from __future__ import annotations

import re
from dataclasses import dataclass

_TITLES = {"dr", "prof", "professor", "mr", "mrs", "ms", "mx"}
_SUFFIXES = {"jr", "sr", "ii", "iii", "iv"}
_TOKEN = re.compile(r"[^\W_]+(?:['’\-][^\W_]+)*\.?", re.UNICODE)


@dataclass(frozen=True)
class ParsedName:
    full_name: str
    given_name: str | None
    family_name: str | None


def _is_usable_given_token(token: str) -> bool:
    stripped = token.rstrip(".")
    if len(stripped) <= 1:
        return False
    # Reject hyphenated initials like "J.-P." or "A-B"
    parts = [p.rstrip(".") for p in re.split(r"[-’']", stripped) if p.rstrip(".")]
    return bool(parts) and any(len(part) > 1 for part in parts)


def parse_name(name: str) -> ParsedName:
    """Parse a display name conservatively; initials are not given names."""
    if not isinstance(name, str):
        raise TypeError("name must be a string")
    full_name = " ".join(name.split())
    if "," in full_name and full_name.count(",") == 1:
        family_part, given_part = [p.strip() for p in full_name.split(",", 1)]
        if family_part and given_part:
            full_name_for_parse = f"{given_part} {family_part}"
        else:
            full_name_for_parse = full_name
    else:
        full_name_for_parse = full_name
    tokens = _TOKEN.findall(full_name_for_parse)
    while tokens and tokens[0].rstrip(".").casefold() in _TITLES:
        tokens.pop(0)
    while tokens and tokens[-1].rstrip(".").casefold() in _SUFFIXES:
        tokens.pop()
    if not tokens:
        return ParsedName(full_name, None, None)

    given_name = next(
        (token.rstrip(".") for token in tokens[:-1] if _is_usable_given_token(token)),
        None,
    )
    family_name = tokens[-1].rstrip(".") if len(tokens) > 1 else None
    return ParsedName(full_name, given_name, family_name)
