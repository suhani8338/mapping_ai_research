"""Name-to-gender inference using nomquamgender (36-source ensemble), gender-guesser, and optional Genderize.io."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import requests

GENDERIZE_URL = "https://api.genderize.io"


@dataclass(frozen=True)
class TagResult:
    inferred_gender: str
    confidence: float
    count: int
    inference_source: str = "genderize_api"
    female_prob: float | None = None


class GenderizeTagger:
    def __init__(
        self,
        *,
        api_key: str | None = None,
        session: requests.Session | None = None,
        timeout_seconds: float = 15.0,
        confidence_threshold: float = 0.90,
        min_sample_count: int = 100,
    ) -> None:
        if not 0 <= confidence_threshold <= 1:
            raise ValueError("confidence_threshold must be between 0 and 1")
        if min_sample_count < 0:
            raise ValueError("min_sample_count must be non-negative")
        self._api_key = api_key
        self._session = session or requests.Session()
        self._timeout_seconds = timeout_seconds
        self._confidence_threshold = confidence_threshold
        self._min_sample_count = min_sample_count

    def infer(self, given_name: str) -> TagResult:
        if not given_name.strip():
            return TagResult("unknown", 0.0, 0, "genderize_api", None)
        params = {"name": given_name}
        if self._api_key:
            params["apikey"] = self._api_key
        response = self._session.get(
            GENDERIZE_URL, params=params, timeout=self._timeout_seconds
        )
        response.raise_for_status()
        payload = response.json()
        gender = payload.get("gender")
        probability = payload.get("probability")
        count = payload.get("count")
        if (
            gender not in {"female", "male"}
            or not isinstance(probability, (int, float))
            or not isinstance(count, int)
        ):
            return TagResult(
                "unknown",
                0.0,
                count if isinstance(count, int) else 0,
                "genderize_api",
                None,
            )
        prob_val = float(probability)
        female_prob = prob_val if gender == "female" else 1.0 - prob_val
        if prob_val < self._confidence_threshold or count < self._min_sample_count:
            return TagResult("unknown", prob_val, count, "genderize_api", female_prob)
        return TagResult(gender, prob_val, count, "genderize_api", female_prob)


class GenderInferenceEngine:
    """Classify names via nomquamgender (36-source ensemble), gender-guesser fallback, and optional Genderize.io."""

    _SHARED_NBGC: Any = None

    def __init__(
        self,
        *,
        confidence_threshold: float = 0.90,
        min_sample_count: int = 100,
        primary_engine: str = "nomquamgender",
        api_key: str | None = None,
        api_tagger: GenderizeTagger | None = None,
    ) -> None:
        if not 0 <= confidence_threshold <= 1:
            raise ValueError("confidence_threshold must be between 0 and 1")
        if min_sample_count < 0:
            raise ValueError("min_sample_count must be non-negative")
        if primary_engine not in {"nomquamgender", "gender_guesser"}:
            raise ValueError("primary_engine must be 'nomquamgender' or 'gender_guesser'")
        import gender_guesser.detector as gender

        self._threshold = confidence_threshold
        self._min_sample_count = min_sample_count
        self._primary_engine = primary_engine
        self._detector = gender.Detector(case_sensitive=False)
        self._nbgc: Any = None
        if primary_engine == "nomquamgender":
            if GenderInferenceEngine._SHARED_NBGC is None:
                import nomquamgender as nqg

                GenderInferenceEngine._SHARED_NBGC = nqg.NBGC()
            self._nbgc = GenderInferenceEngine._SHARED_NBGC
        self._api_tagger = api_tagger
        if api_key and self._api_tagger is None:
            self._api_tagger = GenderizeTagger(
                api_key=api_key,
                confidence_threshold=confidence_threshold,
                min_sample_count=min_sample_count,
            )

    def _infer_nomquamgender(self, given_name: str) -> TagResult | None:
        if self._nbgc is None:
            return None
        rows = self._nbgc.annotate([given_name])
        if not rows:
            return None
        _, _, sources, counts, p_gf = rows[0]
        if (
            sources is None
            or counts is None
            or p_gf is None
            or isinstance(p_gf, float)
            and math.isnan(p_gf)
            or int(sources) <= 0
            or int(counts) <= 0
        ):
            return None
        female_prob = float(p_gf)
        count_int = int(counts)
        if female_prob >= 0.5:
            raw_gender = "female"
            confidence = female_prob
        else:
            raw_gender = "male"
            confidence = 1.0 - female_prob
        if confidence >= self._threshold and count_int >= self._min_sample_count:
            return TagResult(
                raw_gender,
                round(confidence, 6),
                count_int,
                "nomquamgender",
                round(female_prob, 6),
            )
        return TagResult(
            "unknown",
            round(confidence, 6),
            count_int,
            "nomquamgender",
            round(female_prob, 6),
        )

    def _infer_gender_guesser(self, given_name: str) -> TagResult:
        guess = self._detector.get_gender(given_name)
        offline_results = {
            "female": ("female", 1.0, 1.0),
            "mostly_female": ("female", 0.75, 0.75),
            "male": ("male", 1.0, 0.0),
            "mostly_male": ("male", 0.75, 0.25),
        }
        gender, confidence, female_prob = offline_results.get(
            guess, ("unknown", 0.0, None)
        )
        if confidence >= self._threshold:
            return TagResult(gender, confidence, 0, "gender_guesser", female_prob)
        return TagResult("unknown", confidence, 0, "gender_guesser", female_prob)

    def infer(self, given_name: str) -> TagResult:
        cleaned = given_name.strip()
        if not cleaned:
            return TagResult("unknown", 0.0, 0, self._primary_engine, None)

        if self._primary_engine == "nomquamgender":
            nqg_result = self._infer_nomquamgender(cleaned)
            if nqg_result is not None:
                if nqg_result.inferred_gender != "unknown":
                    return nqg_result
                # If nomquamgender had adequate sample support and deemed the name
                # genuinely ambiguous, only escalate if an explicit API tagger is configured.
                if nqg_result.count >= self._min_sample_count:
                    if self._api_tagger is not None:
                        api_result = self._api_tagger.infer(cleaned)
                        if api_result.inferred_gender != "unknown":
                            return api_result
                    return nqg_result
            gg_result = self._infer_gender_guesser(cleaned)
            if gg_result.inferred_gender != "unknown":
                return gg_result
            if self._api_tagger is not None:
                return self._api_tagger.infer(cleaned)
            return nqg_result if nqg_result is not None else gg_result

        gg_result = self._infer_gender_guesser(cleaned)
        if gg_result.inferred_gender != "unknown":
            return gg_result
        if self._api_tagger is None:
            return gg_result
        api_result = self._api_tagger.infer(cleaned)
        return TagResult(
            api_result.inferred_gender,
            api_result.confidence,
            api_result.count,
            "genderize_api",
            api_result.female_prob,
        )
