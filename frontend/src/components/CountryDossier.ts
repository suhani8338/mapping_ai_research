import type {
  CountrySeniorityMetric,
  CountrySubfieldMetric,
} from "../db/queries";
import type { CountryDossier as CountryDossierData } from "../types/story";
import { formatSubfield } from "../utils/formatters";

type ExploreCountry = (countryCode: string) => void;

const percent = (value: number): string => `${value.toFixed(1)}%`;

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export class CountryDossier {
  private countryCode: string | undefined;
  private countryName = "";
  private dossier: CountryDossierData | undefined;
  private seniority: CountrySeniorityMetric | undefined;
  private subfields: CountrySubfieldMetric[] | undefined;
  private detailError: string | undefined;

  constructor(
    private readonly container: HTMLElement,
    private readonly onClose: () => void,
    private readonly onExplore: ExploreCountry,
  ) {
    this.container.hidden = true;
  }

  show(
    countryCode: string,
    countryName: string,
    dossier: CountryDossierData | undefined,
  ): void {
    this.countryCode = countryCode;
    this.countryName = countryName;
    this.dossier = dossier;
    this.seniority = undefined;
    this.subfields = undefined;
    this.detailError = undefined;
    this.container.hidden = false;
    this.render();
  }

  setDetails(
    countryCode: string,
    seniority: CountrySeniorityMetric,
    subfields: CountrySubfieldMetric[],
  ): void {
    if (countryCode !== this.countryCode) return;
    this.seniority = seniority;
    this.subfields = subfields;
    this.detailError = undefined;
    this.render();
  }

  setDetailError(countryCode: string, message: string): void {
    if (countryCode !== this.countryCode) return;
    this.detailError = message;
    this.render();
  }

  close(): void {
    this.countryCode = undefined;
    this.container.hidden = true;
    this.container.replaceChildren();
    this.onClose();
  }

  private render(): void {
    const countryCode = this.countryCode;
    if (!countryCode) return;
    this.container.replaceChildren();

    const header = node("header", "country-dossier__header");
    const title = node("div", "country-dossier__title");
    title.append(
      node("span", "country-dossier__code", countryCode),
      node("h2", "", this.countryName),
    );
    const hasData = Boolean(this.dossier && this.dossier.author_count > 0);
    if (hasData && this.dossier) {
      const fracText =
        this.dossier.fractional_author_count !== undefined &&
        Math.abs(this.dossier.fractional_author_count - this.dossier.author_count) >= 0.05
          ? ` (${this.dossier.fractional_author_count.toLocaleString(undefined, { maximumFractionDigits: 1 })} fractional)`
          : "";
      title.append(
        node(
          "p",
          "country-dossier__subtitle",
          `${this.dossier.author_count.toLocaleString()} authors${fracText} · ${this.dossier.paper_count.toLocaleString()} papers`,
        ),
      );
    }
    const closeButton = node("button", "country-dossier__close", "×");
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", `Close ${this.countryName} dossier`);
    closeButton.addEventListener("click", () => this.close());
    header.append(title, closeButton);
    this.container.append(header);

    if (!hasData) {
      const empty = node("section", "country-dossier__section");
      empty.append(
        node(
          "p",
          "country-dossier__caveat",
          `No OpenAlex-attributed papers for ${this.countryName} are recorded in this corpus snapshot.`,
        ),
      );
      this.container.append(empty);
      const disabledExplore = node(
        "button",
        "button button-primary country-dossier__explore",
        `No ${this.countryName} papers available`,
      );
      disabledExplore.type = "button";
      disabledExplore.disabled = true;
      this.container.append(disabledExplore);
      return;
    }

    if (this.dossier && this.dossier.author_count < 15) {
      this.container.append(
        node(
          "p",
          "country-dossier__caveat",
          `Small sample (n=${this.dossier.author_count}): percentages are noisy and should be read cautiously.`,
        ),
      );
    }

    const attribution = node("section", "country-dossier__section");
    attribution.append(
      node("h3", "", "Affiliation attribution"),
      node("p", "country-dossier__note", "Point-in-time OpenAlex ROR, arXiv HTML fallback, and academic email/TLD provenance"),
    );
    const attributionRows = node("div", "country-dossier__attribution");
    this.addMetric(attributionRows, "ROR-linked", this.dossier?.ror_share);
    if (this.dossier?.html_share && this.dossier.html_share > 0) {
      this.addMetric(attributionRows, "arXiv HTML", this.dossier.html_share);
    }
    this.addMetric(attributionRows, "Email / TLD", this.dossier?.tld_share);
    attribution.append(attributionRows);
    this.container.append(attribution);

    const demographics = node("section", "country-dossier__section");
    demographics.append(node("h3", "", "Demographics & unknown coverage"));
    const bar = node("div", "country-dossier__stack");
    bar.setAttribute("role", "img");
    bar.setAttribute(
      "aria-label",
      `Female ${percent(this.dossier?.female_pct ?? 0)}, male ${percent(this.dossier?.male_pct ?? 0)}, unknown ${percent(this.dossier?.unknown_pct ?? 0)}`,
    );
    for (const [label, value, className] of [
      ["Female", this.dossier?.female_pct ?? 0, "female"],
      ["Male", this.dossier?.male_pct ?? 0, "male"],
      ["Unknown", this.dossier?.unknown_pct ?? 0, "unknown"],
    ] as const) {
      const segment = node("span", `country-dossier__segment country-dossier__segment--${className}`);
      segment.style.width = `${Math.max(0, Math.min(100, value))}%`;
      segment.title = `${label}: ${percent(value)}`;
      bar.append(segment);
    }
    demographics.append(bar);
    const key = node("ul", "country-dossier__key");
    for (const [label, value, className] of [
      ["Female", this.dossier?.female_pct ?? 0, "female"],
      ["Male", this.dossier?.male_pct ?? 0, "male"],
      ["Unknown", this.dossier?.unknown_pct ?? 0, "unknown"],
    ] as const) {
      const item = node("li", "");
      item.append(
        node("span", `country-dossier__swatch country-dossier__swatch--${className}`),
        node("span", "", `${label} ${percent(value)}`),
      );
      key.append(item);
    }
    demographics.append(key);
    this.container.append(demographics);

    const subfieldSection = node("section", "country-dossier__section");
    subfieldSection.append(node("h3", "", "Top subfields"));
    const subfields = node("ul", "country-dossier__bars");
    const subfieldRows = this.subfields ?? [];
    const maxSubfieldCount = Math.max(1, ...subfieldRows.map((row) => row.author_count));
    for (const row of subfieldRows) {
      const item = node("li", "country-dossier__bar-row");
      const formatted = formatSubfield(row.subfield);
      const labelEl = node("span", "country-dossier__bar-label", formatted);
      labelEl.title = formatted;
      item.append(labelEl);
      const track = node("span", "country-dossier__bar-track");
      const fill = node("span", "country-dossier__bar-fill");
      fill.style.width = `${(row.author_count / maxSubfieldCount) * 100}%`;
      track.append(fill);
      item.append(track, node("span", "country-dossier__bar-value", row.author_count.toLocaleString()));
      subfields.append(item);
    }
    if (!subfieldRows.length) {
      subfields.append(node(
        "li",
        "country-dossier__note",
        this.subfields ? "No subfield records available." : "Loading subfields…",
      ));
    }
    subfieldSection.append(subfields);
    this.container.append(subfieldSection);

    const senioritySection = node("section", "country-dossier__section");
    senioritySection.append(node("h3", "", "Seniority · first vs. last author"));
    if (this.detailError) {
      senioritySection.append(node("p", "country-dossier__error", this.detailError));
    } else if (this.seniority) {
      const roles = node("div", "country-dossier__roles");
      for (const [label, count, femalePct] of [
        ["First author", this.seniority.first_count, this.seniority.first_female_pct],
        ["Last author", this.seniority.last_count, this.seniority.last_female_pct],
      ] as const) {
        const row = node("p", "country-dossier__role-row");
        row.append(node("strong", "", label));
        row.append(
          node(
            "span",
            "",
            count > 0 ? `${percent(femalePct)} female · n=${count.toLocaleString()}` : "No records",
          ),
        );
        roles.append(row);
      }
      senioritySection.append(roles);
    } else {
      senioritySection.append(node("p", "country-dossier__note", "Loading author-order metrics…"));
    }
    this.container.append(senioritySection);

    const ageSection = node("section", "country-dossier__section");
    ageSection.append(node("h3", "", "Academic age"));
    const cohorts5 = this.dossier?.academic_age_5yr_breakdown;
    const totalCohort5 = cohorts5
      ? cohorts5["0-4"] + cohorts5["5-9"] + cohorts5["10-14"] + cohorts5["15+"]
      : 0;
    const cohorts = this.dossier?.academic_age_breakdown ?? { junior: 0, mid: 0, senior: 0 };
    const totalCohort = cohorts.junior + cohorts.mid + cohorts.senior;
    if (totalCohort5 === 0 && totalCohort === 0) {
      ageSection.append(node("p", "country-dossier__note", "Academic age records not available for these authors."));
    } else {
      const cohortRows: ReadonlyArray<readonly [string, number]> = totalCohort5 > 0 && cohorts5
        ? [
            ["0–4y (Early)", cohorts5["0-4"]],
            ["5–9y (Mid)", cohorts5["5-9"]],
            ["10–14y (Established)", cohorts5["10-14"]],
            ["15+y (Senior)", cohorts5["15+"]],
          ]
        : [
            ["Junior (0–3y)", cohorts.junior],
            ["Mid-career (4–7y)", cohorts.mid],
            ["Senior (8+y)", cohorts.senior],
          ];
      const maxCohortCount = Math.max(1, ...cohortRows.map(([, count]) => count));
      const ageBars = node("ul", "country-dossier__bars");
      for (const [label, count] of cohortRows) {
        const item = node("li", "country-dossier__bar-row");
        item.append(node("span", "country-dossier__bar-label", label));
        const track = node("span", "country-dossier__bar-track");
        const fill = node("span", "country-dossier__bar-fill country-dossier__bar-fill--age");
        fill.style.width = `${(count / maxCohortCount) * 100}%`;
        track.append(fill);
        item.append(track, node("span", "country-dossier__bar-value", count.toLocaleString()));
        ageBars.append(item);
      }
      ageSection.append(ageBars);
    }
    this.container.append(ageSection);

    const explore = node(
      "button",
      "button button-primary country-dossier__explore",
      `Explore ${this.countryName} papers →`,
    );
    explore.type = "button";
    explore.addEventListener("click", () => this.onExplore(countryCode));
    this.container.append(explore);
  }

  private addMetric(container: HTMLElement, label: string, value: number | undefined): void {
    const row = node("p", "country-dossier__metric");
    row.append(
      node("span", "", label),
      node("strong", "", value === undefined ? "—" : percent(value)),
    );
    container.append(row);
  }
}
