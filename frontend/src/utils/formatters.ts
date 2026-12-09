const ACRONYMS: Record<string, string> = {
  ai: "AI",
  nlp: "NLP",
  edtech: "EdTech",
  ror: "ROR",
  tld: "TLD",
  arxiv: "arXiv",
};

const SUBFIELD_LABELS: Record<string, string> = {
  multilingual_nlp: "Multilingual NLP",
  multilingual_low_resource_nlp: "Multilingual & Low-Resource NLP",
  multicultural_alignment: "Multicultural Alignment",
  multicultural_ai_value_alignment: "Multicultural AI Alignment",
  ai_governance_policy: "AI Governance & Policy",
  ai_governance_policy_auditing: "AI Governance & Policy",
  healthcare_ai: "Healthcare & Biomedical AI",
  healthcare_biomedical_ai: "Healthcare & Biomedical AI",
  human_ai_interaction_edtech: "Human-AI Interaction & EdTech",
  hardware_systems: "Hardware & AI Systems",
  ai_systems_compilers_acceleration: "Hardware & AI Systems",
  cybersecurity_ai: "Cybersecurity & AI",
  ai_cybersecurity_adversarial_attacks: "Cybersecurity & AI",
  robotics_kinematics: "Robotics & Kinematics",
  robotics_kinematics_embodied_control: "Robotics & Kinematics",
  core_theory_statistical_optimization: "Core Theory & Optimization",
  pretraining_foundations_architectures: "Pretraining & Architectures",
  technical_safety_interp: "Technical Safety & Interpretability",
  technical_safety_mechanistic_interpretability: "Technical Safety & Interpretability",
};

const CLUSTER_LABELS: Record<string, string> = {
  applied_socio_technical: "Applied & Socio-Technical",
  core_infrastructure: "Core Infrastructure",
  methodological_bridge: "Methodological Bridge",
};

const GENDER_LABELS: Record<string, string> = {
  female: "Female",
  male: "Male",
  non_binary: "Non-binary",
  unknown: "Unknown",
};

const COHORT_LABELS: Record<string, string> = {
  junior: "Junior (0–3y)",
  mid: "Mid-career (4–7y)",
  senior: "Senior (8+y)",
  unknown: "Unknown",
};

const regionDisplayNames = new Intl.DisplayNames(["en"], { type: "region" });

function titleCaseSlug(slug: string): string {
  return slug
    .split("_")
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      return ACRONYMS[lower] ?? `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    })
    .join(" ");
}

export function formatSubfield(slug: string): string {
  const key = slug.trim().toLowerCase();
  return SUBFIELD_LABELS[key] ?? titleCaseSlug(key);
}

export function formatCluster(slug: string): string {
  const key = slug.trim().toLowerCase();
  return CLUSTER_LABELS[key] ?? titleCaseSlug(key);
}

export function formatGender(value: string): string {
  const key = value.trim().toLowerCase();
  return GENDER_LABELS[key] ?? titleCaseSlug(key);
}

export function formatCohort(value: string): string {
  const key = value.trim().toLowerCase();
  return COHORT_LABELS[key] ?? titleCaseSlug(key);
}

export function formatCountryName(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (!normalized || normalized === "UNKNOWN") return "Unknown";
  if (/^[A-Z]{2}$/.test(normalized)) {
    return regionDisplayNames.of(normalized) ?? normalized;
  }
  return normalized;
}

export function formatCountryOption(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (!normalized || normalized === "UNKNOWN") return "Unknown";
  const name = formatCountryName(normalized);
  return name === normalized ? normalized : `${normalized} — ${name}`;
}

export function formatPercent(value: number | null, digits = 1): string {
  return value === null || !Number.isFinite(value) ? "N/A" : `${value.toFixed(digits)}%`;
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}
