import type { FilterOptions, FilterState } from "../db/queries";
import {
  formatCluster,
  formatCohort,
  formatCountryOption,
  formatGender,
  formatSubfield,
} from "../utils/formatters";

type FilterKey = "macroClusters" | "subfields" | "countries" | "academicCohorts" | "genders";

export const EMPTY_SELECTION = "__no_matching_value__";

function optionLabel(key: FilterKey, value: string): string {
  if (key === "macroClusters") return formatCluster(value);
  if (key === "subfields") return formatSubfield(value);
  if (key === "countries") return formatCountryOption(value);
  if (key === "academicCohorts") return formatCohort(value);
  return formatGender(value);
}

export class FilterBar {
  private readonly state: FilterState;
  private genderDisabled = false;

  constructor(
    private readonly container: HTMLElement,
    private readonly options: FilterOptions,
    private readonly onChange: (filters: FilterState) => void | Promise<void>,
    initialState?: FilterState,
  ) {
    this.state = {
      macroClusters: [],
      subfields: [],
      countries: [],
      academicCohorts: [],
      genders: [],
      yearRange: [...options.yearRange],
    };
    if (initialState) this.setState(initialState, false);
    this.render();
    document.addEventListener("click", (event) => {
      if (!event.composedPath().includes(this.container)) {
        this.closeAllDropdowns();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") this.closeAllDropdowns();
    });
  }

  private closeAllDropdowns(except?: HTMLDetailsElement): void {
    for (const details of this.container.querySelectorAll<HTMLDetailsElement>(".filter-dropdown[open]")) {
      if (details !== except) details.open = false;
    }
  }

  setGenderDisabled(disabled: boolean): void {
    if (this.genderDisabled === disabled) return;
    this.genderDisabled = disabled;
    this.render();
  }

  hasActiveFilters(): boolean {
    return (
      this.state.macroClusters.length > 0 ||
      this.state.subfields.length > 0 ||
      this.state.countries.length > 0 ||
      this.state.academicCohorts.length > 0 ||
      this.state.genders.length > 0 ||
      this.state.yearRange[0] !== this.options.yearRange[0] ||
      this.state.yearRange[1] !== this.options.yearRange[1]
    );
  }

  resetAll(): void {
    this.state.macroClusters = [];
    this.state.subfields = [];
    this.state.countries = [];
    this.state.academicCohorts = [];
    this.state.genders = [];
    this.state.yearRange = [...this.options.yearRange];
    this.render();
    void this.onChange(this.getState());
  }

  getState(): FilterState {
    return {
      ...this.state,
      macroClusters: [...this.state.macroClusters],
      subfields: [...this.state.subfields],
      countries: [...this.state.countries],
      academicCohorts: [...this.state.academicCohorts],
      genders: [...this.state.genders],
      yearRange: [...this.state.yearRange],
    };
  }

  setCountryFilter(countryCode: string): void {
    if (!/^[A-Z]{2}$/.test(countryCode)) {
      throw new RangeError(`Invalid country code: ${countryCode}`);
    }
    this.state.countries = [countryCode];
    this.render();
    void this.onChange(this.getState());
  }

  setState(next: FilterState, notify = true): void {
    const keys: FilterKey[] = [
      "macroClusters",
      "subfields",
      "countries",
      "academicCohorts",
      "genders",
    ];
    for (const key of keys) {
      const available = this.options[key];
      const values = next[key];
      this.state[key] = values.length === 1 && values[0] === EMPTY_SELECTION
        ? [EMPTY_SELECTION]
        : [...new Set(values.filter((value) => available.includes(value)))];
    }
    const [minimum, maximum] = this.options.yearRange;
    const from = Math.min(maximum, Math.max(minimum, Math.trunc(next.yearRange[0])));
    const to = Math.min(maximum, Math.max(from, Math.trunc(next.yearRange[1])));
    this.state.yearRange = [from, to];
    this.render();
    if (notify) void this.onChange(this.getState());
  }

  private render(openKey?: FilterKey): void {
    this.container.replaceChildren();
    this.container.className = "filter-controls";
    this.addChoiceGroup(
      "Cluster",
      "macroClusters",
      this.options.macroClusters,
      openKey === "macroClusters",
    );
    this.addChoiceGroup(
      "Subfields",
      "subfields",
      this.options.subfields,
      openKey === "subfields",
    );
    this.addChoiceGroup(
      "Countries",
      "countries",
      this.options.countries,
      openKey === "countries",
    );
    this.addChoiceGroup(
      "Career",
      "academicCohorts",
      this.options.academicCohorts,
      openKey === "academicCohorts",
    );
    this.addChoiceGroup(
      "Gender",
      "genders",
      this.options.genders,
      !this.genderDisabled && openKey === "genders",
      this.genderDisabled,
    );
    this.addYearRange();

    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "filter-reset-btn";
    reset.textContent = "Reset filters";
    reset.hidden = !this.hasActiveFilters();
    reset.addEventListener("click", () => this.resetAll());
    this.container.append(reset);
  }

  private addChoiceGroup(
    title: string,
    key: FilterKey,
    values: string[],
    open: boolean,
    disabled = false,
  ): void {
    const dropdown = document.createElement("details");
    dropdown.className = disabled ? "filter-dropdown filter-dropdown--disabled" : "filter-dropdown";
    dropdown.open = !disabled && open;
    const summary = document.createElement("summary");
    summary.className = "filter-dropdown__button";
    if (disabled) {
      summary.title = "Disabled in Paper browser: no paper-level inferred gender is exposed.";
      summary.setAttribute("aria-disabled", "true");
      summary.addEventListener("click", (event) => event.preventDefault());
    } else {
      dropdown.addEventListener("toggle", () => {
        if (dropdown.open) this.closeAllDropdowns(dropdown);
      });
    }
    const selection = this.state[key];
    const allSelected = selection.length === 0;
    const selectedCount = allSelected ? values.length : selection.filter(
      (value) => value !== EMPTY_SELECTION,
    ).length;
    const description = disabled
      ? "Charts only"
      : allSelected
        ? `All (${values.length})`
        : `${selectedCount} of ${values.length}`;
    summary.textContent = `${title}: ${description} ▾`;
    dropdown.append(summary);

    const popover = document.createElement("div");
    popover.className = "filter-dropdown__popover";
    const actions = document.createElement("div");
    actions.className = "filter-dropdown__actions";
    for (const [label, selected] of [["Select all", true], ["Clear", false]] as const) {
      const action = document.createElement("button");
      action.type = "button";
      action.textContent = label;
      action.addEventListener("click", () => {
        this.state[key] = selected ? [] : [EMPTY_SELECTION];
        this.render(key);
        void this.onChange(this.getState());
      });
      actions.append(action);
    }
    popover.append(actions);
    if (values.length === 0) {
      const empty = document.createElement("p");
      empty.className = "filter-empty";
      empty.textContent = "No values available";
      popover.append(empty);
    }

    for (const value of values) {
      const label = document.createElement("label");
      label.className = "filter-option";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = value;
      checkbox.checked = allSelected || selection.includes(value);
      checkbox.addEventListener("change", () => {
        this.updateSelection(key, values, checkbox);
        this.render(key);
      });
      const text = document.createElement("span");
      text.textContent = optionLabel(key, value);
      label.append(checkbox, text);
      popover.append(label);
    }
    dropdown.append(popover);
    this.container.append(dropdown);
  }

  private updateSelection(key: FilterKey, values: string[], changed: HTMLInputElement): void {
    const current = this.state[key].length === 0 ? [...values] : this.state[key].filter(
      (value) => value !== EMPTY_SELECTION,
    );
    const selected = changed.checked
      ? [...current, changed.value]
      : current.filter((value) => value !== changed.value);
    const uniqueSelected = [...new Set(selected)];
    this.state[key] = uniqueSelected.length === 0
      ? [EMPTY_SELECTION]
      : uniqueSelected.length === values.length
        ? []
        : uniqueSelected;
    this.onChange(this.getState());
  }

  private addYearRange(): void {
    const [minimum, maximum] = this.options.yearRange;
    const wrapper = document.createElement("div");
    wrapper.className = "year-filter";
    wrapper.setAttribute("role", "group");
    wrapper.setAttribute("aria-label", "Publication year range");
    const label = document.createElement("span");
    label.className = "year-filter__label";
    label.textContent = "Years:";
    wrapper.append(label);
    const rangeLabel = document.createElement("div");
    rangeLabel.className = "year-range-label";
    const current = document.createElement("span");
    current.textContent = `${this.state.yearRange[0]} – ${this.state.yearRange[1]}`;
    rangeLabel.append(current);

    const track = document.createElement("div");
    track.className = "year-range-track";
    for (const [index, labelText] of ["Start year", "End year"].entries()) {
      const input = document.createElement("input");
      input.type = "range";
      input.min = String(minimum);
      input.max = String(maximum);
      input.step = "1";
      input.value = String(this.state.yearRange[index]);
      input.className = index === 0
        ? "year-range-input year-range-input--from"
        : "year-range-input year-range-input--to";
      input.setAttribute("aria-label", labelText);
      input.addEventListener("input", () => {
        const selectedYear = Number(input.value);
        const [from, to] = this.state.yearRange;
        this.state.yearRange = index === 0
          ? [Math.min(selectedYear, to), to]
          : [from, Math.max(selectedYear, from)];
        current.textContent = `${this.state.yearRange[0]} – ${this.state.yearRange[1]}`;
        const fromInput = track.querySelector<HTMLInputElement>(".year-range-input--from");
        const toInput = track.querySelector<HTMLInputElement>(".year-range-input--to");
        if (fromInput && toInput) {
          fromInput.max = String(this.state.yearRange[1]);
          toInput.min = String(this.state.yearRange[0]);
          fromInput.value = String(this.state.yearRange[0]);
          toInput.value = String(this.state.yearRange[1]);
        }
        const resetBtn = this.container.querySelector<HTMLButtonElement>(".filter-reset-btn");
        if (resetBtn) resetBtn.hidden = !this.hasActiveFilters();
        this.onChange(this.getState());
      });
      track.append(input);
    }
    const fromInput = track.querySelector<HTMLInputElement>(".year-range-input--from");
    const toInput = track.querySelector<HTMLInputElement>(".year-range-input--to");
    if (fromInput && toInput) {
      fromInput.max = String(this.state.yearRange[1]);
      toInput.min = String(this.state.yearRange[0]);
    }
    wrapper.append(rangeLabel, track);
    this.container.append(wrapper);
  }
}
