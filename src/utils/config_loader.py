"""Load the central YAML configuration."""

from __future__ import annotations

import math
from pathlib import Path
from collections.abc import Mapping
from typing import Any

import yaml


DEFAULT_ENRICHMENT_CONFIG: dict[str, Any] = {
    "enabled": False,
    "openalex_mailto": "",
    "rate_limit_delay": 0.1,
    "enable_ror_api": True,
    "ror_rate_limit_delay": 0.1,
    "enable_arxiv_html_fallback": True,
    "arxiv_html_delay": 0.4,
    "min_plausible_first_year": 1960,
    "max_career_span_without_orcid": 50,
    "academic_age_brackets": {
        "junior": [0, 3],
        "mid": [4, 7],
        "senior": [8, None],
    },
    "academic_age_5yr_brackets": {
        "0-4": [0, 4],
        "5-9": [5, 9],
        "10-14": [10, 14],
        "15+": [15, None],
    },
    "academic_age_rg2020_brackets": {
        "junior": [0, 4],
        "early_career": [5, 14],
        "mid_career": [15, 29],
        "late_career": [30, None],
    },
    "classification_thresholds": {
        "gender_min_confidence": 0.95,
        "gender_min_sample_count": 100,
        "require_country_validation": False,
    },
}


def _validate_bracket_map(brackets: Any, label: str) -> dict[str, list[int | None]]:
    if not isinstance(brackets, Mapping) or not brackets:
        raise ValueError(f"{label} must be a non-empty mapping")
    validated_brackets: dict[str, list[int | None]] = {}
    for cohort, bounds in brackets.items():
        if (
            not isinstance(cohort, str)
            or not cohort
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
        ):
            raise ValueError(
                f"each {label} bracket must be [non-negative minimum, maximum or null]"
            )
        validated_brackets[cohort] = [bounds[0], bounds[1]]
    ordered_brackets = sorted(
        validated_brackets.values(),
        key=lambda bounds: (
            bounds[0],
            float("inf") if bounds[1] is None else bounds[1],
        ),
    )
    for previous, following in zip(ordered_brackets, ordered_brackets[1:]):
        if previous[1] is None or following[0] <= previous[1]:
            raise ValueError(f"{label} brackets must not overlap")
    return validated_brackets


def _validated_enrichment_config(value: Any) -> dict[str, Any]:
    if value is None:
        value = {}
    if not isinstance(value, Mapping):
        raise ValueError("enrichment must be a YAML mapping")

    config = {**DEFAULT_ENRICHMENT_CONFIG, **value}
    for bracket_key in (
        "academic_age_brackets",
        "academic_age_5yr_brackets",
        "academic_age_rg2020_brackets",
    ):
        configured = value.get(bracket_key)
        if configured is not None and not isinstance(configured, Mapping):
            raise ValueError(f"enrichment.{bracket_key} must be a mapping")
        merged = (
            dict(configured)
            if configured is not None
            else dict(DEFAULT_ENRICHMENT_CONFIG[bracket_key])
        )
        config[bracket_key] = _validate_bracket_map(
            merged, f"enrichment.{bracket_key}"
        )

    for bool_key in ("enabled", "enable_ror_api", "enable_arxiv_html_fallback"):
        if not isinstance(config[bool_key], bool):
            raise ValueError(f"enrichment.{bool_key} must be a boolean")

    mailto = config["openalex_mailto"]
    if not isinstance(mailto, str):
        raise ValueError("enrichment.openalex_mailto must be a string")

    for delay_key in ("rate_limit_delay", "ror_rate_limit_delay", "arxiv_html_delay"):
        delay = config[delay_key]
        if (
            isinstance(delay, bool)
            or not isinstance(delay, (int, float))
            or not math.isfinite(delay)
            or delay < 0
        ):
            raise ValueError(
                f"enrichment.{delay_key} must be a finite non-negative number"
            )

    min_year = config["min_plausible_first_year"]
    if isinstance(min_year, bool) or not isinstance(min_year, int) or not 1900 <= min_year <= 2025:
        raise ValueError("enrichment.min_plausible_first_year must be an integer between 1900 and 2025")
    max_span = config["max_career_span_without_orcid"]
    if isinstance(max_span, bool) or not isinstance(max_span, int) or max_span < 1:
        raise ValueError("enrichment.max_career_span_without_orcid must be a positive integer")

    thresholds = config["classification_thresholds"]
    if not isinstance(thresholds, Mapping):
        raise ValueError("enrichment.classification_thresholds must be a mapping")
    thresholds = {
        **DEFAULT_ENRICHMENT_CONFIG["classification_thresholds"],
        **thresholds,
    }
    confidence = thresholds["gender_min_confidence"]
    if (
        isinstance(confidence, bool)
        or not isinstance(confidence, (int, float))
        or not math.isfinite(confidence)
        or not 0.5 <= confidence <= 1
    ):
        raise ValueError(
            "enrichment.classification_thresholds.gender_min_confidence "
            "must be between 0.5 and 1"
        )
    sample_count = thresholds["gender_min_sample_count"]
    if not isinstance(sample_count, int) or isinstance(sample_count, bool) or sample_count < 0:
        raise ValueError(
            "enrichment.classification_thresholds.gender_min_sample_count must be non-negative"
        )
    if not isinstance(thresholds["require_country_validation"], bool):
        raise ValueError(
            "enrichment.classification_thresholds.require_country_validation must be a boolean"
        )
    config["classification_thresholds"] = dict(thresholds)
    return config


def load_config(path: str | Path = "config.yaml") -> dict[str, Any]:
    config_path = Path(path)
    with config_path.open(encoding="utf-8") as config_file:
        config = yaml.safe_load(config_file)
    if not isinstance(config, dict):
        raise ValueError(f"Configuration at {config_path} must contain a YAML mapping")
    config["enrichment"] = _validated_enrichment_config(config.get("enrichment"))
    return config
