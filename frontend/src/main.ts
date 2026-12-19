import "./style.css";
import { prewarmDuckDB } from "./db/duckdb";
import {
  exportFilteredDataCSV,
  queryCountryGlobeMetrics,
  queryCountryMetrics,
  queryCountrySeniority,
  queryCountrySubfields,
  queryFilteredPapers,
  queryFilterOptions,
  queryPipelineDropoff,
  querySubfieldMetrics,
  type FilterOptions,
  type FilterState,
} from "./db/queries";
import { Charts } from "./components/Charts";
import { DataTable } from "./components/DataTable";
import { CountryDossier } from "./components/CountryDossier";
import { EMPTY_SELECTION, FilterBar } from "./components/FilterBar";
import { MethodologyReceipt } from "./components/MethodologyReceipt";
import { GlobeBeat } from "./story/globeBeat";
import { initializeLegendAndDrawer } from "./story/legendAndDrawer";
import { initializeScrollEngine } from "./story/scrollEngine";
import { UnitCanvas, type ConfidenceGate } from "./story/unitCanvas";
import { ValidationCube } from "./story/validationCube";
import type { StorySummary } from "./types/story";

const status = document.querySelector<HTMLElement>("#database-status");
const filterContainer = document.querySelector<HTMLElement>("#filter-sidebar");
const charts = new Charts();
const receiptElement = document.querySelector<HTMLElement>("#methodology-receipt");
if (!receiptElement) throw new Error("Missing methodology receipt");
const receipt = new MethodologyReceipt(receiptElement, showError);
let filterBar: FilterBar | undefined;
let globe: GlobeBeat | undefined;
let dossierRequest = 0;
let filterOptions: FilterOptions | undefined;
let loadedSummary: StorySummary | undefined;
let filters: FilterState | undefined;
let refreshSequence = 0;
const confidenceControl = document.querySelector<HTMLSelectElement>("#confidence-gate");

const validationCubeContainer = document.querySelector<HTMLElement>("#validation-cube-stage");
const validationCube = validationCubeContainer
  ? new ValidationCube(validationCubeContainer)
  : undefined;

const unitCanvas = new UnitCanvas((gate) => {
  validationCube?.setConfidenceGate(gate);
  receipt.setConfidenceGate(gate);
  if (filters) {
    void refreshDashboard(filters);
  }
});
const dossierElement = document.querySelector<HTMLElement>("#country-dossier");
if (!dossierElement) throw new Error("Missing required country dossier element");
const countryDossier = new CountryDossier(
  dossierElement,
  () => {
    dossierRequest++;
    globe?.clearSelection();
  },
  (countryCode) => {
    if (!filterBar) throw new Error("Country filters are not ready yet");
    filterBar.setCountryFilter(countryCode);
    const explorer = document.querySelector<HTMLElement>("#explorer");
    if (!explorer) throw new Error("Missing Beat 06 explorer section");
    explorer.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  },
);
globe = new GlobeBeat((countryCode, countryName) => {
  const request = ++dossierRequest;
  countryDossier.show(
    countryCode,
    countryName,
    unitCanvas.getCountryDossier(countryCode),
  );
  void Promise.all([
    queryCountrySeniority(countryCode),
    queryCountrySubfields(countryCode),
  ]).then(([seniority, subfields]) => {
    if (request !== dossierRequest) return;
    countryDossier.setDetails(countryCode, seniority, subfields);
  }).catch((error: unknown) => {
    if (request !== dossierRequest) return;
    console.error(`Could not load the ${countryCode} country dossier.`, error);
    countryDossier.setDetailError(
      countryCode,
      "Could not load detailed metrics. See the console for details.",
    );
  });
}, () => countryDossier.close());
initializeScrollEngine((state) => {
  unitCanvas.setScrollState(state);
  validationCube?.setScrollState(state);
  globe?.setScrollState(state);
});
initializeLegendAndDrawer((visible) => {
  charts.setUnknownCoverageVisible(visible);
  unitCanvas.setUnknownCoverageVisible(visible);
  globe?.setUnknownCoverageVisible(visible);
});
const table = new DataTable("#paper-table", async () => {
  if (!filters) return;
  const csv = await exportFilteredDataCSV(filters);
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "gendered-ai-research-filtered.csv";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  status!.textContent = "Filtered CSV download started.";
}, showError);

if (!status || !filterContainer) {
  throw new Error("Missing required dashboard elements");
}

function showError(error: unknown): void {
  console.error("Could not update the dashboard.", error);
  status!.textContent = "Could not update the dashboard. See the console for details.";
  status!.classList.add("status-error");
}

function currentConfidenceGate(): ConfidenceGate {
  return confidenceControl?.value === "0.90" ? "0.90" : "0.95";
}

function readSharedState(options: FilterOptions): {
  filters: FilterState;
  confidenceGate: ConfidenceGate;
} {
  const defaults: FilterState = {
    macroClusters: [],
    subfields: [],
    countries: [],
    academicCohorts: [],
    genders: [],
    yearRange: [...options.yearRange],
  };
  const hash = window.location.hash;
  if (!hash.startsWith("#view?")) {
    return { filters: defaults, confidenceGate: "0.95" };
  }

  const parameters = new URLSearchParams(hash.slice("#view?".length));
  const readValues = (
    key: string,
    allowed: string[],
  ): string[] => {
    const values = parameters.getAll(key);
    if (values.includes("__none__")) return [EMPTY_SELECTION];
    return [...new Set(values.filter((value) => allowed.includes(value)))];
  };
  const parseYear = (key: string, fallback: number): number => {
    const value = Number(parameters.get(key));
    return Number.isSafeInteger(value) ? value : fallback;
  };
  const minimum = options.yearRange[0];
  const maximum = options.yearRange[1];
  const from = Math.max(minimum, Math.min(maximum, parseYear("from", minimum)));
  const to = Math.max(from, Math.min(maximum, parseYear("to", maximum)));
  const gate = parameters.get("gate");

  return {
    filters: {
      macroClusters: readValues("cluster", options.macroClusters),
      subfields: readValues("subfield", options.subfields),
      countries: readValues("country", options.countries),
      academicCohorts: readValues("cohort", options.academicCohorts),
      genders: readValues("gender", options.genders),
      yearRange: [from, to],
    },
    confidenceGate: gate === "0.90" ? "0.90" : "0.95",
  };
}

function writeSharedState(nextFilters: FilterState): void {
  const parameters = new URLSearchParams();
  const selections: Array<[string, string[]]> = [
    ["cluster", nextFilters.macroClusters],
    ["subfield", nextFilters.subfields],
    ["country", nextFilters.countries],
    ["cohort", nextFilters.academicCohorts],
    ["gender", nextFilters.genders],
  ];
  for (const [key, values] of selections) {
    for (const value of values) {
      parameters.append(key, value === EMPTY_SELECTION ? "__none__" : value);
    }
  }
  parameters.set("from", String(nextFilters.yearRange[0]));
  parameters.set("to", String(nextFilters.yearRange[1]));
  parameters.set("gate", currentConfidenceGate());
  const url = `${window.location.pathname}${window.location.search}#view?${parameters}`;
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== url) {
    window.history.replaceState(null, "", url);
  }
}

function isUnfilteredCorpus(nextFilters: FilterState): boolean {
  if (!filterOptions) return false;
  return (
    nextFilters.macroClusters.length === 0 &&
    nextFilters.subfields.length === 0 &&
    nextFilters.countries.length === 0 &&
    nextFilters.academicCohorts.length === 0 &&
    nextFilters.genders.length === 0 &&
    nextFilters.yearRange[0] === filterOptions.yearRange[0] &&
    nextFilters.yearRange[1] === filterOptions.yearRange[1]
  );
}

async function refreshDashboard(nextFilters: FilterState): Promise<void> {
  filters = nextFilters;
  writeSharedState(nextFilters);
  const sequence = ++refreshSequence;
  const gateStr = currentConfidenceGate();
  const gateNum = Number(gateStr) as 0.9 | 0.95;
  status!.textContent = "Updating results…";
  status!.classList.remove("status-error");

  try {
    const queryStart = performance.now();
    const [metrics, dropoff, countries, paperRows] = await Promise.all([
      querySubfieldMetrics(nextFilters, gateNum),
      queryPipelineDropoff(nextFilters, gateNum),
      queryCountryMetrics(nextFilters, gateNum),
      queryFilteredPapers(nextFilters),
    ]);
    if (sequence !== refreshSequence) return;
    const queryLatencyMs = performance.now() - queryStart;
    receipt.setConfidenceGate(gateStr);
    receipt.setQueryLatency(queryLatencyMs);
    const publishedPValues = loadedSummary && gateStr === "0.95" && isUnfilteredCorpus(nextFilters)
      ? new Map(loadedSummary.pipelineDropoff.map((row) => [row.subfield, row.p_value]))
      : undefined;
    charts.render(metrics, dropoff, countries, publishedPValues);
    await table.setData(paperRows);
    const totalChartAuthors = metrics.reduce((sum, row) => sum + row.total_authors, 0);
    status!.textContent =
      `EXPLORE THE CORPUS — ${paperRows.length.toLocaleString()} papers · ${totalChartAuthors.toLocaleString()} author records (P ≥ ${gateStr}) · ${queryLatencyMs.toFixed(1)} ms local query`;
  } catch (error) {
    showError(error);
  }
}

function populateHeroAndNotes(summary: StorySummary): void {
  const set = (id: string, text: string) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  set("hero-stat-papers", summary.corpusMeta.total_papers.toLocaleString());
  set("hero-stat-authors", summary.corpusMeta.total_authors.toLocaleString());
  set("hero-stat-subfields", String(summary.coverageBySubfield.length));
  set("hero-stat-countries", String(Object.keys(summary.countrySummary).length));

  const countryAuthors = Object.values(summary.countrySummary)
    .reduce((sum, item) => sum + item.author_count, 0);
  const countryPct = summary.corpusMeta.total_authors > 0
    ? (100 * countryAuthors) / summary.corpusMeta.total_authors
    : 0;
  const note = document.getElementById("country-coverage-note");
  if (note) {
    note.textContent =
      `Top 12 countries by OpenAlex/ROR-attributed authors (${countryAuthors.toLocaleString()} of ${summary.corpusMeta.total_authors.toLocaleString()} records, ${countryPct.toFixed(1)}% attributed across ${Object.keys(summary.countrySummary).length} countries). Unknown affiliations are excluded.`;
  }
}

async function initialize(): Promise<void> {
  try {
    await prewarmDuckDB();
    const summary = await unitCanvas.load();
    loadedSummary = summary;
    populateHeroAndNotes(summary);
    receipt.render(summary, undefined, currentConfidenceGate());
    const [options, globeMetrics]: [FilterOptions, Awaited<ReturnType<typeof queryCountryGlobeMetrics>>] =
      await Promise.all([queryFilterOptions(), queryCountryGlobeMetrics()]);
    filterOptions = options;
    globe?.setMetrics(globeMetrics);
    const shared = readSharedState(options);
    if (confidenceControl) {
      confidenceControl.value = shared.confidenceGate;
      if (shared.confidenceGate !== "0.95") {
        confidenceControl.dispatchEvent(new Event("change"));
      }
    }
    filterBar = new FilterBar(filterContainer!, options, refreshDashboard, shared.filters);
    filters = filterBar.getState();
    await refreshDashboard(filters);
  } catch (error) {
    showError(error);
  }
}

confidenceControl?.addEventListener("change", () => {
  if (filters) writeSharedState(filters);
});

for (const link of document.querySelectorAll<HTMLAnchorElement>(
  'a[href="#story"], a[href="#explorer"], a[href^="#beat-"]',
)) {
  link.addEventListener("click", (event) => {
    event.preventDefault();
    const href = link.getAttribute("href");
    if (!href) return;
    const target = document.querySelector<HTMLElement>(href);
    if (!target) return;
    if (target.id === "explorer" || target.id === "story") {
      document.body.classList.toggle("explorer-visible", target.id === "explorer");
    }
    target.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  });
}

let navigationScrollTimer = 0;
window.addEventListener("scroll", () => {
  window.clearTimeout(navigationScrollTimer);
  navigationScrollTimer = window.setTimeout(() => {
    const explorer = document.querySelector<HTMLElement>("#explorer");
    if (explorer) {
      document.body.classList.toggle(
        "explorer-visible",
        explorer.getBoundingClientRect().top < window.innerHeight * 0.5,
      );
    }
  }, 100);
}, { passive: true });

window.addEventListener("hashchange", () => {
  if (!filterBar || !filterOptions) return;
  const shared = readSharedState(filterOptions);
  if (confidenceControl && confidenceControl.value !== shared.confidenceGate) {
    confidenceControl.value = shared.confidenceGate;
    confidenceControl.dispatchEvent(new Event("change"));
  }
  filterBar.setState(shared.filters);
});

for (const tab of document.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
  tab.addEventListener("click", () => {
    const name = tab.dataset.tab;
    for (const button of document.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
      button.setAttribute("aria-selected", String(button === tab));
    }
    for (const panel of document.querySelectorAll<HTMLElement>("[data-panel]")) {
      panel.hidden = panel.dataset.panel !== name;
    }
    filterBar?.setGenderDisabled(name === "papers");
    if (name === "papers") table.redraw();
    else charts.resize();
  });
}

void initialize();
