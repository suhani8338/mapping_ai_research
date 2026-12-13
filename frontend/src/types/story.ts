export interface CorpusMeta {
  date_window: {
    start: string;
    end: string;
  };
  total_papers: number;
  total_authors: number;
  overall_unknown_pct: number;
  overall_unknown_rate: number;
  country_coverage_pct?: number;
  age_coverage_pct?: number;
  gender_engine?: string;
  gender_confidence_gate: number;
  gender_confidence_gate_p: number;
  parquet_file_sizes: {
    authors_enriched: number;
    papers: number;
  };
}

export interface SubfieldMetric {
  subfield: string;
  macro_cluster: string;
  female_pct: number;
  male_pct: number;
  unknown_pct: number;
  known_count: number;
  total_count: number;
}

export interface ChiSquareTestSummary {
  author_order: string;
  chi2_statistic: number;
  p_value: number;
  degrees_of_freedom: number;
  subfield_count: number;
}

export interface SegregationSummary {
  macro_cluster_averages: {
    applied_socio_technical: number;
    core_infrastructure: number;
    rate_difference: number;
  };
  chi_square_tests: ChiSquareTestSummary[];
  contrast: {
    z_statistic: number;
    p_value: number;
    applied_known_first_authors: number;
    core_known_first_authors: number;
  };
}

export interface PipelineDropoffMetric {
  subfield: string;
  p_first: number;
  p_last: number;
  delta: number;
  p_value: number;
  cohort_notes: string | null;
}

export interface AcademicAgeBreakdown {
  junior: number;
  mid: number;
  senior: number;
}

export interface AcademicAge5YrBreakdown {
  "0-4": number;
  "5-9": number;
  "10-14": number;
  "15+": number;
}

export interface CountrySubfieldSummary {
  subfield: string;
  label: string;
  paper_count: number;
  share_pct: number;
}

export interface CountryDossier {
  paper_count: number;
  author_count: number;
  fractional_author_count?: number;
  fractional_paper_count?: number;
  ror_share: number;
  html_share?: number;
  tld_share: number;
  unknown_pct: number;
  female_pct: number;
  female_fractional_pct?: number;
  male_pct: number;
  top_subfields: CountrySubfieldSummary[];
  academic_age_breakdown: AcademicAgeBreakdown;
  academic_age_5yr_breakdown?: AcademicAge5YrBreakdown;
}

export interface AlphabeticalSubfieldSummary {
  subfield: string;
  multi_author_papers: number;
  observed_alpha_pct: number;
  expected_random_alpha_pct: number;
  excess_intentional_alpha_pct: number;
}

export interface StorySummary {
  corpusMeta: CorpusMeta;
  coverageBySubfield: SubfieldMetric[];
  segregation: SegregationSummary;
  pipelineDropoff: PipelineDropoffMetric[];
  countrySummary: Record<string, CountryDossier>;
  alphabeticalSummary?: AlphabeticalSubfieldSummary[];
}
