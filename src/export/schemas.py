"""Arrow schemas for the static application's Parquet datasets."""

import pyarrow as pa

SUBFIELD_ALIASES: dict[str, str] = {
    "multilingual_low_resource_nlp": "multilingual_nlp",
    "multicultural_ai_value_alignment": "multicultural_alignment",
    "ai_governance_policy_auditing": "ai_governance_policy",
    "healthcare_biomedical_ai": "healthcare_ai",
    "ai_systems_compilers_acceleration": "hardware_systems",
    "ai_cybersecurity_adversarial_attacks": "cybersecurity_ai",
    "robotics_kinematics_embodied_control": "robotics_kinematics",
    "technical_safety_mechanistic_interpretability": "technical_safety_interp",
}


def canonical_subfield(value: str) -> str:
    """Map legacy subfield slugs to the canonical 11-subfield taxonomy."""
    cleaned = value.strip()
    return SUBFIELD_ALIASES.get(cleaned, cleaned)


AUTHORS_ENRICHED_SCHEMA = pa.schema(
    [
        pa.field("paper_id", pa.string()),
        pa.field("subfield", pa.dictionary(pa.int16(), pa.string())),
        pa.field("macro_cluster", pa.string()),
        pa.field("publication_year", pa.int32()),
        pa.field("author_order", pa.string()),
        pa.field("is_paper_alphabetical", pa.bool_()),
        pa.field("full_name", pa.string()),
        pa.field("gender", pa.string()),
        pa.field("gender_confidence", pa.float32()),
        pa.field("female_prob", pa.float32()),
        pa.field("country_code", pa.dictionary(pa.int16(), pa.string())),
        pa.field("all_countries", pa.string()),
        pa.field("country_source", pa.dictionary(pa.int16(), pa.string())),
        pa.field("country_weight", pa.float32()),
        pa.field("academic_age", pa.int16()),
        pa.field("academic_cohort", pa.string()),
        pa.field("academic_cohort_5yr", pa.dictionary(pa.int16(), pa.string())),
        pa.field("age_source", pa.dictionary(pa.int16(), pa.string())),
        pa.field("has_ror", pa.bool_()),
    ]
)

PAPERS_SCHEMA = pa.schema(
    [
        pa.field("paper_id", pa.string()),
        pa.field("title", pa.string()),
        pa.field("primary_category", pa.string()),
        pa.field("subfield", pa.dictionary(pa.int16(), pa.string())),
        pa.field("macro_cluster", pa.string()),
        pa.field("publication_date", pa.string()),
        pa.field("arxiv_url", pa.string()),
        pa.field("total_authors", pa.int16()),
    ]
)

GENDER_LABELS = frozenset({"female", "male", "non_binary", "unknown"})
