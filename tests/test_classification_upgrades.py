"""Unit tests for upgraded gender, country/ROR/HTML, academic age, and robustness modules."""

from __future__ import annotations

from typing import Any

import pandas as pd
import pytest

from src.analysis.robustness import (
    build_academic_age_robustness,
    build_alphabetical_order_sensitivity,
    build_audit_evaluation_table,
    build_country_representation_summary,
    build_gender_sensitivity_table,
)
from src.analysis.statistical_tests import (
    expected_random_alphabetical_prob,
    is_alphabetical_authors,
)
from src.enrichment.arxiv_html_extractor import ArxivHtmlAffiliationExtractor
from src.enrichment.email_domains import resolve_country_from_domain, resolve_country_from_email
from src.enrichment.openalex_client import OpenAlexClient, extract_plausible_first_year
from src.enrichment.ror_matcher import RorAffiliationMatcher, clean_affiliation_string
from src.enrichment.validator import AuthorValidator
from src.inference.name_parser import parse_name
from src.inference.probabilistic_tagger import GenderInferenceEngine, TagResult
from src.validation.evaluation_metrics import santamaria_audit_metrics


class _FakeResponse:
    def __init__(self, payload: Any = None, *, status_code: int = 200, text: str = "") -> None:
        self._payload = payload
        self.status_code = status_code
        self.text = text

    def json(self) -> Any:
        return self._payload

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class _FakeSession:
    def __init__(self, responses: list[_FakeResponse]) -> None:
        self._responses = list(responses)
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def get(self, url: str, *, params: dict[str, Any] | None = None, timeout: float = 15.0) -> _FakeResponse:
        self.calls.append((url, params or {}))
        return self._responses.pop(0)


# --- Axis 1: Gender Inference & Audit Metrics ---


def test_nomquamgender_classifies_global_names_and_preserves_ambiguity():
    engine = GenderInferenceEngine(
        confidence_threshold=0.95,
        min_sample_count=100,
        primary_engine="nomquamgender",
    )
    priya = engine.infer("Priya")
    assert priya.inferred_gender == "female"
    assert priya.inference_source == "nomquamgender"
    assert priya.confidence >= 0.95
    assert priya.female_prob is not None and priya.female_prob >= 0.95

    wei = engine.infer("Wei")
    assert wei.inferred_gender == "unknown"
    assert wei.inference_source == "nomquamgender"
    assert wei.female_prob is not None and 0.1 < wei.female_prob < 0.9


def test_author_validator_allows_unknown_country_by_default_and_supports_90_gate():
    validator = AuthorValidator(gender_min_confidence=0.90, gender_min_sample_count=100)
    res = validator.validate_author(
        "Alex",
        country_code="UNKNOWN",
        target_pronouns={},
        inference_result=TagResult("male", 0.91, 500, "nomquamgender", 0.09),
    )
    assert res["inferred_gender"] == "male"
    assert res["validation_tier"] == 2
    assert res["female_prob"] == pytest.approx(0.09)


def test_name_parser_rejects_hyphenated_initials_and_handles_comma_format():
    assert parse_name("J.-P. Sartre").given_name is None
    parsed = parse_name("Lovelace, Ada")
    assert parsed.given_name == "Ada"
    assert parsed.family_name == "Lovelace"


def test_santamaria_audit_metrics_computes_all_four_standard_rates():
    truth = ["female", "female", "female", "male", "male", "male"]
    pred = ["female", "male", "unknown", "male", "female", "unknown"]
    m = santamaria_audit_metrics(truth, pred)
    assert m["n_total"] == 6
    assert m["n_classified"] == 4
    assert m["error_coded"] == pytest.approx(4 / 6)
    assert m["error_coded_without_na"] == pytest.approx(2 / 4)
    assert m["na_coded"] == pytest.approx(2 / 6)
    assert m["error_gender_bias"] == pytest.approx(0.0)


# --- Axis 2: Country / ROR v2 / Email Domains / arXiv HTML ---


def test_email_domain_resolver_respects_cctlds_edu_and_blocks_corporate_domains():
    assert resolve_country_from_email("s.ranathunga@massey.ac.nz") == ("NZ", "email_academic_cctld")
    assert resolve_country_from_email("user@cse.mrt.ac.lk") == ("LK", "email_academic_cctld")
    assert resolve_country_from_email("researcher@stanford.edu") == ("US", "email_edu_us")
    assert resolve_country_from_domain("aub.edu") == ("LB", "email_domain")
    assert resolve_country_from_domain("ethz.ch") == ("CH", "email_domain")
    assert resolve_country_from_email("author@google.com") == ("UNKNOWN", "unknown")
    assert resolve_country_from_email("author@deepmind.com") == ("UNKNOWN", "unknown")
    assert resolve_country_from_email("author@startup.ai") == ("UNKNOWN", "unknown")


def test_ror_matcher_accepts_only_chosen_true_and_caches(tmp_path):
    session = _FakeSession(
        [
            _FakeResponse(
                {
                    "items": [
                        {
                            "chosen": False,
                            "organization": {
                                "id": "https://ror.org/000000001",
                                "locations": [{"geonames_details": {"country_code": "US"}}],
                            },
                        },
                        {
                            "chosen": True,
                            "organization": {
                                "id": "https://ror.org/04pp8hn57",
                                "names": [{"value": "Utrecht University", "types": ["ror_display"]}],
                                "locations": [{"geonames_details": {"country_code": "NL"}}],
                            },
                        },
                    ]
                }
            )
        ]
    )
    cache_file = tmp_path / "ror_cache.json"
    matcher = RorAffiliationMatcher(session=session, rate_limit_delay=0, cache_path=cache_file)  # type: ignore[arg-type]
    first = matcher.match("† Utrecht University")
    second = matcher.match("Utrecht University")
    assert first is not None and first.country_code == "NL"
    assert first.ror_id == "https://ror.org/04pp8hn57"
    assert second == first
    assert len(session.calls) == 1
    assert clean_affiliation_string("a, c") == ""
    assert clean_affiliation_string("Independent Researchers") == ""


def test_arxiv_html_extractor_parses_ltx_authors_and_resolves_ror_and_emails():
    html = """
    <html><body>
      <div class="ltx_authors">
        <span class="ltx_creator ltx_role_author">
          <span class="ltx_personname">Ada Lovelace</span>
          <span class="ltx_contact ltx_role_affiliation">Utrecht University</span>
          <span class="ltx_contact ltx_role_email">ada@uu.nl</span>
        </span>
        <span class="ltx_creator ltx_role_author">
          <span class="ltx_personname">Grace Hopper</span>
          <span class="ltx_contact ltx_role_email">grace@massey.ac.nz</span>
        </span>
      </div>
    </body></html>
    """
    ror_session = _FakeSession(
        [
            _FakeResponse(
                {
                    "items": [
                        {
                            "chosen": True,
                            "organization": {
                                "id": "https://ror.org/04pp8hn57",
                                "locations": [{"geonames_details": {"country_code": "NL"}}],
                            },
                        }
                    ]
                }
            )
        ]
    )
    matcher = RorAffiliationMatcher(session=ror_session, rate_limit_delay=0)  # type: ignore[arg-type]
    extractor = ArxivHtmlAffiliationExtractor(ror_matcher=matcher, delay_seconds=0)
    res = extractor.parse_html(html)
    assert res is not None
    assert res.by_author["ada lovelace"][0] == ["NL"]
    assert res.by_author["ada lovelace"][2] == "arxiv_html_author_ror"
    assert res.by_author["grace hopper"][0] == ["NZ"]
    assert res.by_author["grace hopper"][2] == "arxiv_html_author_email_academic_cctld"


# --- Axis 3: Academic Age Plausibility & Alphabetical Ordering ---


def test_extract_plausible_first_year_filters_1900_sentinel_and_computes_min2():
    payload = {
        "orcid": None,
        "counts_by_year": [
            {"year": 1900, "works_count": 1},
            {"year": 2016, "works_count": 1},
            {"year": 2018, "works_count": 3},
            {"year": 2024, "works_count": 5},
        ],
    }
    first_yr, min2_yr, orcid, src, flag = extract_plausible_first_year(payload)
    assert first_yr == 2016
    assert min2_yr == 2018
    assert orcid == "UNKNOWN"
    assert src == "openalex_counts_by_year"
    assert flag == "sentinel_1900_filtered"


def test_openalex_flags_homonym_span_gt_50_without_orcid():
    session = _FakeSession(
        [
            _FakeResponse(
                {
                    "orcid": None,
                    "counts_by_year": [{"year": 1965, "works_count": 2}, {"year": 2025, "works_count": 4}],
                }
            )
        ]
    )
    client = OpenAlexClient(rate_limit_delay=0, session=session)  # type: ignore[arg-type]
    stats = client.get_author_career_stats("https://openalex.org/A999", pub_year=2025)
    assert stats["academic_age"] == -1
    assert stats["age_plausibility_flag"] == "implausible_homonym_suspect"


def test_alphabetical_authors_handles_particles_and_random_baseline():
    assert is_alphabetical_authors(["Alice Adams", "Bob van der Berg", "Carol Chen"]) is True
    assert is_alphabetical_authors(["Carol Chen", "Alice Adams"]) is False
    assert is_alphabetical_authors(["Solo Author"]) is False
    assert expected_random_alphabetical_prob(3) == pytest.approx(1 / 6)


# --- Robustness Tables ---


def test_robustness_tables_compute_sensitivity_fractional_and_alpha_dropoff():
    authors = pd.DataFrame(
        [
            {
                "paper_id": "2501.00001",
                "subfield": "core_theory_statistical_optimization",
                "macro_cluster": "core_infrastructure",
                "author_order": "first",
                "is_paper_alphabetical": True,
                "inferred_gender": "female",
                "confidence": 0.96,
                "female_prob": 0.96,
                "country": "US",
                "all_countries": "US|DE",
                "country_source": "openalex_ror",
                "academic_age": 6,
                "academic_cohort": "mid",
                "academic_cohort_5yr": "5-9",
                "academic_cohort_rg2020": "early_career",
                "age_plausibility_flag": "none",
                "orcid": "https://orcid.org/0000-0001-2345-6789",
            },
            {
                "paper_id": "2501.00001",
                "subfield": "core_theory_statistical_optimization",
                "macro_cluster": "core_infrastructure",
                "author_order": "last",
                "is_paper_alphabetical": True,
                "inferred_gender": "unknown",
                "confidence": 0.92,
                "female_prob": 0.08,
                "country": "DE",
                "all_countries": "DE",
                "country_source": "arxiv_html_author_ror",
                "academic_age": 12,
                "academic_cohort": "senior",
                "academic_cohort_5yr": "10-14",
                "academic_cohort_rg2020": "early_career",
                "age_plausibility_flag": "none",
                "orcid": "UNKNOWN",
            },
        ]
    )
    papers = pd.DataFrame(
        [
            {
                "paper_id": "2501.00001",
                "subfield": "core_theory_statistical_optimization",
                "authors": "Alice Adams | Bob Zimmerman",
                "is_paper_alphabetical": True,
            }
        ]
    )

    sens = build_gender_sensitivity_table(authors, thresholds=(0.90, 0.95))
    overall = sens[sens["stratum_type"] == "overall"].iloc[0]
    assert overall["p90_known_count"] == 2
    assert overall["p95_known_count"] == 1
    assert overall["fractional_female_pct"] == pytest.approx(52.0)

    ctry = build_country_representation_summary(authors).set_index("country_code")
    assert ctry.loc["US", "whole_author_count"] == 1
    assert ctry.loc["US", "fractional_author_count"] == pytest.approx(0.5)
    assert ctry.loc["DE", "whole_author_count"] == 2
    assert ctry.loc["DE", "fractional_author_count"] == pytest.approx(1.5)

    age_rob = build_academic_age_robustness(authors)
    assert age_rob[age_rob["subfield"] == "all"].iloc[0]["cohort_5yr_5_9"] == 1
    assert age_rob[age_rob["subfield"] == "all"].iloc[0]["orcid_known_age_count"] == 1

    alpha = build_alphabetical_order_sensitivity(authors, papers).iloc[0]
    assert alpha["observed_alpha_pct"] == pytest.approx(100.0)
    assert alpha["expected_random_alpha_pct"] == pytest.approx(50.0)
    assert alpha["excess_intentional_alpha_pct"] == pytest.approx(100.0)

    audit = pd.DataFrame(
        [
            {"subfield": "nlp", "reviewer_label": "female", "inferred_gender": "female"},
            {"subfield": "nlp", "reviewer_label": "male", "inferred_gender": "unknown"},
        ]
    )
    audit_eval = build_audit_evaluation_table(audit)
    assert audit_eval[audit_eval["stratum_type"] == "overall"].iloc[0]["na_coded"] == pytest.approx(0.5)
