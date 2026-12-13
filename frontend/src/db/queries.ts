import { getDatabaseConnection } from "./duckdb";

interface QueryTable {
  readonly numRows: number;
  readonly schema: {
    readonly fields: readonly { readonly name: string }[];
  };
  getChild(name: string): { get(index: number): unknown } | null;
}

export interface FilterState {
  macroClusters: string[];
  subfields: string[];
  countries: string[];
  academicCohorts: string[];
  genders: string[];
  yearRange: [number, number];
}

export interface MetricRow {
  subfield: string;
  macro_cluster: string;
  total_authors: number;
  known_authors: number;
  female_count: number;
  female_pct: number;
  female_total_pct: number;
  male_pct: number;
  non_binary_pct: number;
  unknown_pct: number;
}

export interface CountryMetricRow {
  country_code: string;
  total_authors: number;
  fractional_authors: number;
  known_authors: number;
  female_pct: number;
  female_fractional_pct: number;
}

export interface CountryGlobeMetric {
  country_code: string;
  paper_count: number;
  coverage_pct: number;
}

export interface CountrySeniorityMetric {
  first_count: number;
  last_count: number;
  first_female_pct: number;
  last_female_pct: number;
}

export interface CountrySubfieldMetric {
  subfield: string;
  author_count: number;
}

export interface PaperBrowserRow {
  paper_id: string;
  paper_title: string;
  subfield: string;
  publication_year: number;
  country_code: string;
  arxiv_url: string;
}

export interface FilterOptions {
  macroClusters: string[];
  subfields: string[];
  countries: string[];
  academicCohorts: string[];
  genders: string[];
  yearRange: [number, number];
}

export interface PipelineDropoffRow {
  subfield: string;
  p_first: number | null;
  p_last: number | null;
  delta: number | null;
  first_known_authors: number;
  last_known_authors: number;
}

export interface StoryCoverageRow {
  subfield: string;
  macro_cluster: string;
  total_authors: number;
  known_authors: number;
  female_pct: number;
  female_total_pct: number;
  male_total_pct: number;
  unknown_pct: number;
}

export interface StoryPaperMetadata {
  paper_id: string;
  subfield: string;
  publication_year: number;
  country_code: string;
}

export interface StoryCanvasData {
  coverage: StoryCoverageRow[];
  pipeline: Array<PipelineDropoffRow & { p_value: number | null }>;
  papers: StoryPaperMetadata[];
}

const AUTHORS_TABLE = "authors_enriched";
const PAPERS_TABLE = "papers";
const AUTHOR_SUMMARY_TABLE = "author_summary";
const MIN_PUBLICATION_YEAR = 2020;
const COUNTRY_CONFIDENCE_GATE = 0.95;

interface SqlFilters {
  whereClause: string;
  parameters: Array<string | number>;
}

function listFilter(
  column: string,
  values: string[],
  parameters: Array<string | number>,
): string | undefined {
  if (values.length === 0) {
    return undefined;
  }
  parameters.push(...values);
  return `${column} IN (${values.map(() => "?").join(", ")})`;
}

function buildAuthorWhereClause(
  filters: FilterState,
  tableAlias?: string,
  includeGender = true,
): SqlFilters {
  const column = (name: string) => (tableAlias ? `${tableAlias}.${name}` : name);
  const parameters: Array<string | number> = [];
  const clauses = [
    listFilter(column("macro_cluster"), filters.macroClusters, parameters),
    listFilter(column("subfield"), filters.subfields, parameters),
    listFilter(column("country_code"), filters.countries, parameters),
    listFilter(column("academic_cohort"), filters.academicCohorts, parameters),
    includeGender
      ? listFilter(column("gender"), filters.genders, parameters)
      : undefined,
  ].filter((clause): clause is string => clause !== undefined);
  const [minimumYear, maximumYear] = filters.yearRange;

  if (
    !Number.isSafeInteger(minimumYear) ||
    !Number.isSafeInteger(maximumYear) ||
    minimumYear < MIN_PUBLICATION_YEAR ||
    minimumYear > maximumYear
  ) {
    throw new RangeError(
      `yearRange must contain ordered safe integer years from ${MIN_PUBLICATION_YEAR} onward`,
    );
  }

  parameters.push(minimumYear, maximumYear);
  clauses.push("publication_year BETWEEN ? AND ?");
  return { whereClause: clauses.join(" AND "), parameters };
}

async function queryWithFilters(
  connection: Awaited<ReturnType<typeof getDatabaseConnection>>,
  query: string,
  filters: SqlFilters,
): Promise<QueryTable> {
  const statement = await connection.prepare(query);
  try {
    return await statement.query(...filters.parameters) as QueryTable;
  } finally {
    await statement.close();
  }
}

function tableValue(
  table: QueryTable,
  columnName: string,
  rowIndex: number,
): unknown {
  const column = table.getChild(columnName);
  if (!column) {
    throw new Error(`DuckDB query result is missing column "${columnName}"`);
  }
  return column.get(rowIndex);
}

function numericValue(
  table: QueryTable,
  columnName: string,
  rowIndex: number,
): number {
  const value = tableValue(table, columnName, rowIndex);
  return value === null || value === undefined ? 0 : Number(value);
}

function nullableNumericValue(
  table: QueryTable,
  columnName: string,
  rowIndex: number,
): number | null {
  const value = tableValue(table, columnName, rowIndex);
  return value === null || value === undefined ? null : Number(value);
}

function percentage(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : (100 * numerator) / denominator;
}

function stringValue(
  table: QueryTable,
  columnName: string,
  rowIndex: number,
): string {
  const value = tableValue(table, columnName, rowIndex);
  return value === null || value === undefined ? "" : String(value);
}

async function distinctValues(columnName: string): Promise<string[]> {
  const connection = await getDatabaseConnection();
  const result = await connection.query(`
    SELECT DISTINCT ${columnName} AS value
    FROM ${AUTHOR_SUMMARY_TABLE}
    WHERE ${columnName} IS NOT NULL AND ${columnName} <> ''
    ORDER BY value
  `);
  return Array.from({ length: result.numRows }, (_, rowIndex) =>
    stringValue(result, "value", rowIndex),
  );
}

export async function queryFilterOptions(): Promise<FilterOptions> {
  const connection = await getDatabaseConnection();
  const years = await connection.query(`
    SELECT MIN(publication_year) AS minimum_year,
           MAX(publication_year) AS maximum_year
    FROM ${AUTHOR_SUMMARY_TABLE}
    WHERE publication_year >= ${MIN_PUBLICATION_YEAR}
  `);
  const minimumYear = nullableNumericValue(years, "minimum_year", 0);
  const maximumYear = nullableNumericValue(years, "maximum_year", 0);
  if (minimumYear === null || maximumYear === null) {
    throw new Error(
      `No author records are available from ${MIN_PUBLICATION_YEAR} onward`,
    );
  }
  const [macroClusters, subfields, countries, academicCohorts, genders] =
    await Promise.all([
      distinctValues("macro_cluster"),
      distinctValues("subfield"),
      distinctValues("country_code"),
      distinctValues("academic_cohort"),
      distinctValues("gender"),
    ]);

  return {
    macroClusters,
    subfields,
    countries,
    academicCohorts,
    genders,
    yearRange: [Math.max(MIN_PUBLICATION_YEAR, minimumYear), maximumYear],
  };
}

export async function querySubfieldMetrics(
  filters: FilterState,
  confidenceGate: 0.9 | 0.95 = 0.95,
): Promise<MetricRow[]> {
  const sqlFilters = buildAuthorWhereClause(filters, undefined, true);
  const connection = await getDatabaseConnection();
  const result = await queryWithFilters(connection, `
    SELECT
      subfield,
      macro_cluster,
      COUNT(*) AS total_authors,
      COUNT(*) FILTER (WHERE gender_confidence >= ${confidenceGate} AND gender = 'female') AS female_count,
      COUNT(*) FILTER (WHERE gender_confidence >= ${confidenceGate} AND gender = 'male') AS male_count,
      COUNT(*) FILTER (WHERE gender_confidence >= ${confidenceGate} AND gender = 'non_binary') AS non_binary_count,
      COUNT(*) FILTER (WHERE gender_confidence < ${confidenceGate} OR gender NOT IN ('female', 'male', 'non_binary')) AS unknown_count
    FROM ${AUTHORS_TABLE}
    WHERE ${sqlFilters.whereClause}
    GROUP BY subfield, macro_cluster
    ORDER BY subfield
  `, sqlFilters);

  return Array.from({ length: result.numRows }, (_, rowIndex) => {
    const totalAuthors = numericValue(result, "total_authors", rowIndex);
    const femaleCount = numericValue(result, "female_count", rowIndex);
    const maleCount = numericValue(result, "male_count", rowIndex);
    const nonBinaryCount = numericValue(result, "non_binary_count", rowIndex);
    const unknownCount = numericValue(result, "unknown_count", rowIndex);
    const knownBinary = femaleCount + maleCount;
    return {
      subfield: stringValue(result, "subfield", rowIndex),
      macro_cluster: stringValue(result, "macro_cluster", rowIndex),
      total_authors: totalAuthors,
      known_authors: knownBinary,
      female_count: femaleCount,
      female_pct: percentage(femaleCount, knownBinary),
      female_total_pct: percentage(femaleCount, totalAuthors),
      male_pct: percentage(maleCount, totalAuthors),
      non_binary_pct: percentage(nonBinaryCount, totalAuthors),
      unknown_pct: percentage(unknownCount, totalAuthors),
    };
  });
}

export async function queryPipelineDropoff(
  filters: FilterState,
  confidenceGate: 0.9 | 0.95 = 0.95,
): Promise<PipelineDropoffRow[]> {
  const sqlFilters = buildAuthorWhereClause(filters, undefined, true);
  const connection = await getDatabaseConnection();
  const result = await queryWithFilters(connection, `
    WITH role_metrics AS (
      SELECT
        subfield,
        COUNT(*) FILTER (
          WHERE author_order = 'first'
            AND gender_confidence >= ${confidenceGate}
            AND gender IN ('female', 'male')
        ) AS first_known_authors,
        COUNT(*) FILTER (
          WHERE author_order = 'last'
            AND gender_confidence >= ${confidenceGate}
            AND gender IN ('female', 'male')
        ) AS last_known_authors,
        COUNT(*) FILTER (
          WHERE author_order = 'first'
            AND gender_confidence >= ${confidenceGate}
            AND gender = 'female'
        ) AS first_female,
        COUNT(*) FILTER (
          WHERE author_order = 'last'
            AND gender_confidence >= ${confidenceGate}
            AND gender = 'female'
        ) AS last_female
      FROM ${AUTHORS_TABLE}
      WHERE ${sqlFilters.whereClause}
      GROUP BY subfield
    )
    SELECT
      subfield,
      first_female * 1.0 / NULLIF(first_known_authors, 0) AS p_first,
      last_female * 1.0 / NULLIF(last_known_authors, 0) AS p_last,
      first_female * 1.0 / NULLIF(first_known_authors, 0)
        - last_female * 1.0 / NULLIF(last_known_authors, 0) AS delta,
      first_known_authors,
      last_known_authors
    FROM role_metrics
    ORDER BY subfield
  `, sqlFilters);

  return Array.from({ length: result.numRows }, (_, rowIndex) => ({
    subfield: stringValue(result, "subfield", rowIndex),
    p_first: nullableNumericValue(result, "p_first", rowIndex),
    p_last: nullableNumericValue(result, "p_last", rowIndex),
    delta: nullableNumericValue(result, "delta", rowIndex),
    first_known_authors: numericValue(result, "first_known_authors", rowIndex),
    last_known_authors: numericValue(result, "last_known_authors", rowIndex),
  }));
}

export async function queryStoryCanvasData(
  confidenceGate: 0.9 | 0.95,
): Promise<StoryCanvasData> {
  const connection = await getDatabaseConnection();
  const [coverageResult, pipelineResult, paperResult] = await Promise.all([
    connection.query(`
      SELECT
        subfield,
        macro_cluster,
        COUNT(*) AS total_authors,
        COUNT(*) FILTER (
          WHERE gender_confidence >= ${confidenceGate}
            AND gender IN ('female', 'male')
        ) AS known_authors,
        COUNT(*) FILTER (
          WHERE gender_confidence >= ${confidenceGate}
            AND gender = 'female'
        ) AS female_authors,
        COUNT(*) FILTER (
          WHERE gender_confidence >= ${confidenceGate}
            AND gender = 'male'
        ) AS male_authors
      FROM ${AUTHORS_TABLE}
      WHERE publication_year >= ${MIN_PUBLICATION_YEAR}
      GROUP BY subfield, macro_cluster
      ORDER BY subfield
    `),
    connection.query(`
      WITH role_metrics AS (
        SELECT
          subfield,
          COUNT(*) FILTER (
            WHERE author_order = 'first'
              AND gender_confidence >= ${confidenceGate}
              AND gender IN ('female', 'male')
          ) AS first_known_authors,
          COUNT(*) FILTER (
            WHERE author_order = 'last'
              AND gender_confidence >= ${confidenceGate}
              AND gender IN ('female', 'male')
          ) AS last_known_authors,
          COUNT(*) FILTER (
            WHERE author_order = 'first'
              AND gender_confidence >= ${confidenceGate}
              AND gender = 'female'
          ) AS first_female,
          COUNT(*) FILTER (
            WHERE author_order = 'last'
              AND gender_confidence >= ${confidenceGate}
              AND gender = 'female'
          ) AS last_female
        FROM ${AUTHORS_TABLE}
        WHERE publication_year >= ${MIN_PUBLICATION_YEAR}
        GROUP BY subfield
      )
      SELECT
        subfield,
        first_female * 1.0 / NULLIF(first_known_authors, 0) AS p_first,
        last_female * 1.0 / NULLIF(last_known_authors, 0) AS p_last,
        first_female * 1.0 / NULLIF(first_known_authors, 0)
          - last_female * 1.0 / NULLIF(last_known_authors, 0) AS delta,
        first_known_authors,
        last_known_authors
      FROM role_metrics
      ORDER BY subfield
    `),
    connection.query(`
      WITH public_papers AS (
        SELECT
          paper_id,
          subfield,
          publication_year,
          MODE(country_code) FILTER (
            WHERE country_code <> 'UNKNOWN'
          ) AS country_code,
          ROW_NUMBER() OVER (
            PARTITION BY subfield
            ORDER BY paper_id
          ) AS row_number
        FROM ${AUTHORS_TABLE}
        WHERE publication_year >= ${MIN_PUBLICATION_YEAR}
        GROUP BY paper_id, subfield, publication_year
      )
      SELECT paper_id, subfield, publication_year, country_code
      FROM public_papers
      WHERE row_number = 1
      ORDER BY subfield
    `),
  ]);

  const coverage = Array.from({ length: coverageResult.numRows }, (_, rowIndex) => {
    const totalAuthors = numericValue(coverageResult, "total_authors", rowIndex);
    const knownAuthors = numericValue(coverageResult, "known_authors", rowIndex);
    const femaleAuthors = numericValue(coverageResult, "female_authors", rowIndex);
    const maleAuthors = numericValue(coverageResult, "male_authors", rowIndex);
    return {
      subfield: stringValue(coverageResult, "subfield", rowIndex),
      macro_cluster: stringValue(coverageResult, "macro_cluster", rowIndex),
      total_authors: totalAuthors,
      known_authors: knownAuthors,
      female_pct: percentage(femaleAuthors, knownAuthors),
      female_total_pct: percentage(femaleAuthors, totalAuthors),
      male_total_pct: percentage(maleAuthors, totalAuthors),
      unknown_pct: percentage(totalAuthors - knownAuthors, totalAuthors),
    };
  });
  const pipeline = Array.from({ length: pipelineResult.numRows }, (_, rowIndex) => ({
    subfield: stringValue(pipelineResult, "subfield", rowIndex),
    p_first: nullableNumericValue(pipelineResult, "p_first", rowIndex),
    p_last: nullableNumericValue(pipelineResult, "p_last", rowIndex),
    delta: nullableNumericValue(pipelineResult, "delta", rowIndex),
    p_value: null,
    first_known_authors: numericValue(pipelineResult, "first_known_authors", rowIndex),
    last_known_authors: numericValue(pipelineResult, "last_known_authors", rowIndex),
  }));
  const papers = Array.from({ length: paperResult.numRows }, (_, rowIndex) => ({
    paper_id: stringValue(paperResult, "paper_id", rowIndex),
    subfield: stringValue(paperResult, "subfield", rowIndex),
    publication_year: numericValue(paperResult, "publication_year", rowIndex),
    country_code: stringValue(paperResult, "country_code", rowIndex) || "Not recorded",
  }));

  return { coverage, pipeline, papers };
}

export async function queryCountryMetrics(
  filters: FilterState,
  confidenceGate: 0.9 | 0.95 = 0.95,
): Promise<CountryMetricRow[]> {
  const sqlFilters = buildAuthorWhereClause(filters, undefined, true);
  const connection = await getDatabaseConnection();
  const result = await queryWithFilters(connection, `
    SELECT
      country_code,
      COUNT(*) AS total_authors,
      SUM(CASE WHEN country_weight > 0 THEN country_weight ELSE 1.0 END) AS fractional_authors,
      COUNT(*) FILTER (WHERE gender_confidence >= ${confidenceGate} AND gender = 'female') AS female_count,
      COUNT(*) FILTER (WHERE gender_confidence >= ${confidenceGate} AND gender = 'male') AS male_count,
      SUM(CASE WHEN gender_confidence >= ${confidenceGate} AND gender = 'female'
               THEN (CASE WHEN country_weight > 0 THEN country_weight ELSE 1.0 END)
               ELSE 0.0 END) AS female_frac,
      SUM(CASE WHEN gender_confidence >= ${confidenceGate} AND gender IN ('female', 'male')
               THEN (CASE WHEN country_weight > 0 THEN country_weight ELSE 1.0 END)
               ELSE 0.0 END) AS binary_frac
    FROM ${AUTHORS_TABLE}
    WHERE ${sqlFilters.whereClause}
      AND country_code <> 'UNKNOWN'
      AND length(country_code) = 2
    GROUP BY country_code
    ORDER BY total_authors DESC, country_code
  `, sqlFilters);

  return Array.from({ length: result.numRows }, (_, rowIndex) => {
    const femaleCount = numericValue(result, "female_count", rowIndex);
    const maleCount = numericValue(result, "male_count", rowIndex);
    const femaleFrac = numericValue(result, "female_frac", rowIndex);
    const binaryFrac = numericValue(result, "binary_frac", rowIndex);
    return {
      country_code: stringValue(result, "country_code", rowIndex),
      total_authors: numericValue(result, "total_authors", rowIndex),
      fractional_authors: numericValue(result, "fractional_authors", rowIndex),
      known_authors: femaleCount + maleCount,
      female_pct: percentage(femaleCount, femaleCount + maleCount),
      female_fractional_pct: percentage(femaleFrac, binaryFrac),
    };
  });
}

export async function queryCountryGlobeMetrics(): Promise<CountryGlobeMetric[]> {
  const connection = await getDatabaseConnection();
  const result = await connection.query(`
    SELECT
      country_code,
      COUNT(DISTINCT paper_id) AS paper_count,
      100.0 * COUNT(*) FILTER (
        WHERE gender_confidence >= ${COUNTRY_CONFIDENCE_GATE}
          AND gender IN ('female', 'male', 'non_binary')
      ) / NULLIF(COUNT(*), 0) AS coverage_pct
    FROM ${AUTHORS_TABLE}
    WHERE publication_year >= ${MIN_PUBLICATION_YEAR}
      AND country_code <> 'UNKNOWN'
      AND length(country_code) = 2
    GROUP BY country_code
    ORDER BY country_code
  `);

  return Array.from({ length: result.numRows }, (_, rowIndex) => ({
    country_code: stringValue(result, "country_code", rowIndex),
    paper_count: numericValue(result, "paper_count", rowIndex),
    coverage_pct: numericValue(result, "coverage_pct", rowIndex),
  }));
}

export async function queryCountrySeniority(
  countryCode: string,
): Promise<CountrySeniorityMetric> {
  if (!/^[A-Z]{2}$/.test(countryCode)) {
    throw new RangeError(`Invalid country code: ${countryCode}`);
  }
  const connection = await getDatabaseConnection();
  const statement = await connection.prepare(`
    SELECT
      COUNT(*) FILTER (WHERE author_order = 'first') AS first_count,
      COUNT(*) FILTER (WHERE author_order = 'last') AS last_count,
      100.0 * COUNT(*) FILTER (
        WHERE author_order = 'first'
          AND gender_confidence >= ${COUNTRY_CONFIDENCE_GATE}
          AND gender = 'female'
      ) / NULLIF(COUNT(*) FILTER (
        WHERE author_order = 'first'
          AND gender_confidence >= ${COUNTRY_CONFIDENCE_GATE}
          AND gender IN ('female', 'male')
      ), 0) AS first_female_pct,
      100.0 * COUNT(*) FILTER (
        WHERE author_order = 'last'
          AND gender_confidence >= ${COUNTRY_CONFIDENCE_GATE}
          AND gender = 'female'
      ) / NULLIF(COUNT(*) FILTER (
        WHERE author_order = 'last'
          AND gender_confidence >= ${COUNTRY_CONFIDENCE_GATE}
          AND gender IN ('female', 'male')
      ), 0) AS last_female_pct
    FROM ${AUTHORS_TABLE}
    WHERE country_code = ?
      AND publication_year >= ${MIN_PUBLICATION_YEAR}
  `);
  let result: QueryTable;
  try {
    result = await statement.query(countryCode) as QueryTable;
  } finally {
    await statement.close();
  }
  return {
    first_count: numericValue(result, "first_count", 0),
    last_count: numericValue(result, "last_count", 0),
    first_female_pct: numericValue(result, "first_female_pct", 0),
    last_female_pct: numericValue(result, "last_female_pct", 0),
  };
}

export async function queryCountrySubfields(
  countryCode: string,
): Promise<CountrySubfieldMetric[]> {
  if (!/^[A-Z]{2}$/.test(countryCode)) {
    throw new RangeError(`Invalid country code: ${countryCode}`);
  }
  const connection = await getDatabaseConnection();
  const statement = await connection.prepare(`
    SELECT subfield, COUNT(*) AS author_count
    FROM ${AUTHORS_TABLE}
    WHERE country_code = ?
      AND publication_year >= ${MIN_PUBLICATION_YEAR}
    GROUP BY subfield
    ORDER BY author_count DESC, subfield
    LIMIT 4
  `);
  let result: QueryTable;
  try {
    result = await statement.query(countryCode) as QueryTable;
  } finally {
    await statement.close();
  }
  return Array.from({ length: result.numRows }, (_, rowIndex) => ({
    subfield: stringValue(result, "subfield", rowIndex),
    author_count: numericValue(result, "author_count", rowIndex),
  }));
}

export async function queryFilteredPapers(
  filters: FilterState,
): Promise<PaperBrowserRow[]> {
  const sqlFilters = buildAuthorWhereClause(filters, "authors", false);
  const connection = await getDatabaseConnection();
  const result = await queryWithFilters(connection, `
    WITH selected_authors AS (
      SELECT
        authors.paper_id,
        authors.subfield,
        authors.publication_year,
        authors.country_code
      FROM ${AUTHORS_TABLE} AS authors
      WHERE ${sqlFilters.whereClause}
    )
    SELECT
      papers.paper_id,
      MIN(papers.title) AS paper_title,
      MODE(selected_authors.subfield) AS subfield,
      MODE(selected_authors.publication_year) AS publication_year,
      COALESCE(
        MODE(selected_authors.country_code) FILTER (
          WHERE selected_authors.country_code <> 'UNKNOWN'
            AND selected_authors.country_code IS NOT NULL
        ),
        'UNKNOWN'
      ) AS country_code,
      MIN(papers.arxiv_url) AS arxiv_url
    FROM selected_authors
    INNER JOIN ${PAPERS_TABLE} AS papers
      ON selected_authors.paper_id = papers.paper_id
      AND selected_authors.subfield = papers.subfield
    GROUP BY
      papers.paper_id
    ORDER BY publication_year DESC, paper_title
  `, sqlFilters);

  return Array.from({ length: result.numRows }, (_, rowIndex) => ({
    paper_id: stringValue(result, "paper_id", rowIndex),
    paper_title: stringValue(result, "paper_title", rowIndex),
    subfield: stringValue(result, "subfield", rowIndex),
    publication_year: numericValue(result, "publication_year", rowIndex),
    country_code: stringValue(result, "country_code", rowIndex),
    arxiv_url: stringValue(result, "arxiv_url", rowIndex),
  }));
}

export const queryPaperBrowserRows = queryFilteredPapers;

function csvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export async function exportFilteredDataCSV(
  filters: FilterState,
): Promise<string> {
  const rows = await queryFilteredPapers(filters);
  const fields: Array<keyof PaperBrowserRow> = [
    "paper_id",
    "paper_title",
    "subfield",
    "publication_year",
    "country_code",
    "arxiv_url",
  ];
  return [
    fields.map(csvCell).join(","),
    ...rows.map((row) => fields.map((field) => csvCell(row[field])).join(",")),
  ].join("\r\n");
}
