import {
  geoContains,
  geoCentroid,
  geoGraticule10,
  geoOrthographic,
  geoPath,
  type GeoPermissibleObjects,
  type GeoProjection,
} from "d3-geo";
import { feature } from "topojson-client";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import type { Topology } from "topojson-specification";
import worldTopology from "world-atlas/countries-110m.json";
import type { CountryGlobeMetric } from "../db/queries";
import type { ScrollState } from "./scrollEngine";

type CountryFeature = Feature<Geometry, { name?: string }> & { id?: string | number };
type HeatmapMode = "volume" | "coverage";
type CountrySelectHandler = (countryCode: string, countryName: string) => void;

const COLORS = {
  ocean: "#190d26",
  oceanEdge: "#331e4a",
  low: "#331e4a",
  middle: "#6a2567",
  high: "#d4781a",
  cream: "#ebc390",
  unknown: "#8a3a86",
  hover: "#f5dfc1",
  graticule: "rgba(235, 195, 144, 0.13)",
};

const countryDisplayNames = new Intl.DisplayNames(["en"], { type: "region" });

function normalizeName(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z]/g, "");
}

function countryNameCodes(): Map<string, string> {
  const codes = new Map<string, string>();
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const first of letters) {
    for (const second of letters) {
      const code = first + second;
      const name = countryDisplayNames.of(code);
      if (name && name.toUpperCase() !== code) codes.set(normalizeName(name), code);
    }
  }
  return codes;
}

const codeByName = countryNameCodes();
const countryAliases: Record<string, string> = {
  "United States of America": "US",
  "Dem. Rep. Congo": "CD",
  Congo: "CG",
  "W. Sahara": "EH",
  "S. Sudan": "SS",
  "Eq. Guinea": "GQ",
  "Central African Rep.": "CF",
  "Dominican Rep.": "DO",
  "Bosnia and Herz.": "BA",
  Macedonia: "MK",
  "Czech Republic": "CZ",
  "Ivory Coast": "CI",
  "Solomon Is.": "SB",
  "Falkland Is.": "FK",
  "United Kingdom": "GB",
  Singapore: "SG",
  Turkey: "TR",
  Türkiye: "TR",
  "Hong Kong SAR China": "HK",
  "Hong Kong": "HK",
};
const smallCountryCoordinates: Record<string, [number, number]> = {
  HK: [114.1694, 22.3193],
  SG: [103.8198, 1.3521],
};

function featureCountryCode(country: CountryFeature): string | undefined {
  const name = country.properties?.name;
  if (!name) return undefined;
  return countryAliases[name] ?? codeByName.get(normalizeName(name));
}

function mixColor(from: string, to: string, amount: number): string {
  const start = from.match(/[0-9a-f]{2}/gi)?.map((part) => parseInt(part, 16)) ?? [];
  const end = to.match(/[0-9a-f]{2}/gi)?.map((part) => parseInt(part, 16)) ?? [];
  const rgb = start.map((value, index) =>
    Math.round(value + ((end[index] ?? value) - value) * amount),
  );
  return `rgb(${rgb.join(" ")})`;
}

function rampColor(value: number): string {
  const clamped = Math.max(0, Math.min(1, value));
  if (clamped <= 1 / 3) return mixColor(COLORS.low, COLORS.middle, clamped * 3);
  if (clamped <= 2 / 3) return mixColor(COLORS.middle, COLORS.high, (clamped - 1 / 3) * 3);
  return mixColor(COLORS.high, COLORS.cream, (clamped - 2 / 3) * 3);
}

function prettyCountryName(code: string, fallback: string): string {
  return countryDisplayNames.of(code) ?? fallback;
}

export class GlobeBeat {
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly stageScreen: HTMLElement;
  private readonly sidebar: HTMLElement;
  private readonly modeSelect: HTMLSelectElement;
  private readonly countrySelect: HTMLSelectElement | null;
  private readonly legendTitle: HTMLElement | null;
  private readonly legendMin: HTMLElement | null;
  private readonly legendMax: HTMLElement | null;
  private readonly tooltip: HTMLElement | null;
  private readonly dossier: HTMLElement;
  private readonly features: CountryFeature[];
  private readonly featureCodes = new Map<CountryFeature, string>();
  private readonly featureByCode = new Map<string, CountryFeature>();
  private readonly metrics = new Map<string, CountryGlobeMetric>();
  private readonly resizeObserver: ResizeObserver;
  private readonly stackedLayout = window.matchMedia("(max-width: 720px)");
  private projection: GeoProjection = geoOrthographic();
  private path = geoPath(this.projection);
  private rotation: [number, number, number] = [-35, -24, 0];
  private mode: HeatmapMode = "volume";
  private active = false;
  private hovered: CountryFeature | undefined;
  private selected: CountryFeature | undefined;
  private drag: {
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    pointerType: string;
  } | undefined;
  private velocity: [number, number] = [0, 0];
  private animationFrame = 0;
  private width = 0;
  private height = 0;
  private pixelRatio = 1;
  private radius = 0;

  constructor(
    private readonly onCountrySelect: CountrySelectHandler,
    private readonly onDeactivate: () => void,
  ) {
    const stage = document.querySelector<HTMLElement>(".stage-screen");
    const canvas = stage?.querySelector<HTMLCanvasElement>("#country-globe");
    const sidebar = stage?.querySelector<HTMLElement>(".globe-sidebar");
    const modeSelect = stage?.querySelector<HTMLSelectElement>("#globe-heatmap-mode");
    const dossier = stage?.querySelector<HTMLElement>("#country-dossier");
    if (!stage || !canvas || !sidebar || !modeSelect || !dossier) {
      throw new Error("Globe beat requires its canvas, controls, and country dossier");
    }
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not initialize the globe canvas 2D context");

    this.stageScreen = stage;
    this.canvas = canvas;
    this.context = context;
    this.sidebar = sidebar;
    this.modeSelect = modeSelect;
    this.countrySelect = stage.querySelector<HTMLSelectElement>("#globe-country-select");
    this.legendTitle = stage.querySelector<HTMLElement>("#globe-legend-title");
    this.legendMin = stage.querySelector<HTMLElement>("#globe-legend-min");
    this.legendMax = stage.querySelector<HTMLElement>("#globe-legend-max");
    this.tooltip = stage.querySelector<HTMLElement>("#globe-tooltip");
    this.dossier = dossier;

    const topology = worldTopology as unknown as Topology;
    const worldCountries = feature(
      topology,
      topology.objects.countries as Topology["objects"][string],
    ) as FeatureCollection<Geometry, { name?: string }>;
    this.features = [...worldCountries.features] as CountryFeature[];
    for (const country of this.features) {
      const code = featureCountryCode(country);
      if (code) {
        this.featureCodes.set(country, code);
        this.featureByCode.set(code, country);
      }
    }
    const mappedCodes = new Set(this.featureCodes.values());
    for (const [code, coordinates] of Object.entries(smallCountryCoordinates)) {
      if (mappedCodes.has(code)) continue;
      const country: CountryFeature = {
        type: "Feature",
        id: code,
        properties: { name: countryDisplayNames.of(code) ?? code },
        geometry: { type: "Point", coordinates },
      };
      this.features.unshift(country);
      this.featureCodes.set(country, code);
      this.featureByCode.set(code, country);
    }

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(stage);
    this.resizeObserver.observe(sidebar);
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointercancel", this.onPointerCancel);
    this.canvas.addEventListener("pointerleave", this.onPointerLeave);
    this.modeSelect.addEventListener("change", this.onModeChange);
    this.countrySelect?.addEventListener("change", this.onCountryDropdownChange);
    this.resize();
  }

  setMetrics(metrics: CountryGlobeMetric[]): void {
    this.metrics.clear();
    for (const metric of metrics) this.metrics.set(metric.country_code, metric);
    this.populateCountrySelect(metrics);
    this.updateLegend();
    this.draw();
    this.updateAccessibleSummary();
  }

  setScrollState(state: ScrollState): void {
    const active = state.sceneIndex === 5 && !state.explorerInView;
    if (active === this.active) return;
    this.active = active;
    this.canvas.hidden = !active;
    this.sidebar.hidden = !active;
    this.stageScreen.classList.toggle("stage-screen--globe", active);
    if (active) {
      this.updateLegend();
      this.resize();
      this.updateAccessibleSummary();
    } else {
      this.stopMomentum();
      this.onPointerCancel();
      this.hovered = undefined;
      this.canvas.style.cursor = "grab";
      if (!this.dossier.hidden) this.onDeactivate();
    }
  }

  setUnknownCoverageVisible(visible: boolean): void {
    const field = this.modeSelect.closest<HTMLElement>(".globe-controls__field");
    if (field) field.hidden = !visible;
    if (!visible) {
      this.mode = "volume";
      this.modeSelect.value = "volume";
    }
    this.updateLegend();
    this.draw();
    this.updateAccessibleSummary();
  }

  clearSelection(): void {
    this.selected = undefined;
    if (this.countrySelect) this.countrySelect.value = "";
    this.updateProjection();
    this.draw();
    if (this.active) this.updateAccessibleSummary();
  }

  private populateCountrySelect(metrics: CountryGlobeMetric[]): void {
    if (!this.countrySelect) return;
    const sorted = [...metrics].sort((a, b) => b.paper_count - a.paper_count);
    this.countrySelect.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = `Select a country (${sorted.length})…`;
    this.countrySelect.append(placeholder);
    for (const metric of sorted) {
      const option = document.createElement("option");
      option.value = metric.country_code;
      const name = prettyCountryName(metric.country_code, metric.country_code);
      const unit = metric.paper_count === 1 ? "paper" : "papers";
      option.textContent = `${name} (${metric.paper_count.toLocaleString()} ${unit})`;
      this.countrySelect.append(option);
    }
  }

  private updateLegend(): void {
    if (!this.legendTitle || !this.legendMin || !this.legendMax) return;
    if (this.mode === "volume") {
      const maxVolume = Math.max(1, ...Array.from(this.metrics.values(), (row) => row.paper_count));
      this.legendTitle.textContent = "Paper volume (log scale)";
      this.legendMin.textContent = "1 paper";
      this.legendMax.textContent = `${maxVolume.toLocaleString()} papers`;
    } else {
      this.legendTitle.textContent = "Known classification coverage";
      this.legendMin.textContent = "0%";
      this.legendMax.textContent = "100%";
    }
  }

  private readonly onCountryDropdownChange = (): void => {
    if (!this.active) return;
    const code = this.countrySelect?.value;
    if (!code) return;
    const country = this.featureByCode.get(code);
    if (country) {
      this.selected = country;
      const [lon, lat] = country.geometry.type === "Point"
        ? [country.geometry.coordinates[0], country.geometry.coordinates[1]]
        : geoCentroid(country as GeoPermissibleObjects);
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        this.rotation = [-lon, Math.max(-75, Math.min(75, -lat)), 0];
      }
    }
    this.onCountrySelect(code, prettyCountryName(code, code));
    this.updateProjection();
    this.draw();
    this.updateAccessibleSummary();
  };

  private readonly onModeChange = (): void => {
    this.mode = this.modeSelect.value === "coverage" ? "coverage" : "volume";
    this.updateLegend();
    this.draw();
    this.updateAccessibleSummary();
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    this.stopMomentum();
    this.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
      pointerType: event.pointerType,
    };
    this.canvas.setPointerCapture(event.pointerId);
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (this.drag?.pointerId === event.pointerId) {
      const dx = event.clientX - this.drag.lastX;
      const dy = event.clientY - this.drag.lastY;
      const totalX = event.clientX - this.drag.startX;
      const totalY = event.clientY - this.drag.startY;
      if (
        !this.drag.moved &&
        this.drag.pointerType !== "mouse" &&
        Math.abs(totalY) > 5 &&
        Math.abs(totalY) > Math.abs(totalX)
      ) {
        this.drag = undefined;
        return;
      }
      if (!this.drag.moved && Math.hypot(totalX, totalY) < 4) return;
      this.drag.moved = true;
      const scale = 90 / Math.max(this.radius, 1);
      const rotationX = dx * scale;
      const rotationY = dy * scale;
      this.rotation = [
        this.rotation[0] + rotationX,
        Math.max(-85, Math.min(85, this.rotation[1] - rotationY)),
        this.rotation[2],
      ];
      this.velocity = [rotationX, -rotationY];
      this.drag.lastX = event.clientX;
      this.drag.lastY = event.clientY;
      this.updateProjection();
      this.draw();
      return;
    }
    const country = this.hitTest(event.clientX, event.clientY);
    if (country !== this.hovered) {
      this.hovered = country;
      this.canvas.style.cursor = country ? "pointer" : "grab";
      this.draw();
    }
    this.updateHoverTooltip(country, event.clientX, event.clientY);
  };

  private updateHoverTooltip(
    country: CountryFeature | undefined,
    clientX: number,
    clientY: number,
  ): void {
    if (!this.tooltip) return;
    if (!country || this.drag?.moved) {
      this.tooltip.hidden = true;
      return;
    }
    const code = this.featureCodes.get(country);
    if (!code) {
      this.tooltip.hidden = true;
      return;
    }
    const name = prettyCountryName(code, country.properties?.name ?? code);
    const metric = this.metrics.get(code);
    this.tooltip.replaceChildren();
    const heading = document.createElement("strong");
    heading.textContent = `${name} (${code})`;
    const line = document.createElement("span");
    line.textContent = metric?.paper_count
      ? `${metric.paper_count.toLocaleString()} papers · ${metric.coverage_pct.toFixed(1)}% classified`
      : "No attributed papers in corpus";
    this.tooltip.append(heading, line);
    const bounds = this.stageScreen.getBoundingClientRect();
    const x = Math.max(10, Math.min(bounds.width - 230, clientX - bounds.left + 14));
    const y = Math.max(10, Math.min(bounds.height - 70, clientY - bounds.top + 14));
    this.tooltip.style.left = `${x}px`;
    this.tooltip.style.top = `${y}px`;
    this.tooltip.hidden = false;
  }

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    const wasDragged = this.drag.moved;
    this.drag = undefined;
    if (!wasDragged) {
      const country = this.hitTest(event.clientX, event.clientY);
      const countryCode = country ? this.featureCodes.get(country) : undefined;
      if (country && countryCode) {
        this.selected = country;
        if (this.countrySelect) {
          this.countrySelect.value = this.metrics.has(countryCode) ? countryCode : "";
        }
        this.onCountrySelect(
          countryCode,
          prettyCountryName(countryCode, country.properties?.name ?? countryCode),
        );
        if (this.tooltip) this.tooltip.hidden = true;
        this.updateProjection();
        this.draw();
        this.updateAccessibleSummary();
      }
    } else {
      this.startMomentum();
    }
  };

  private readonly onPointerCancel = (): void => {
    this.drag = undefined;
    if (this.tooltip) this.tooltip.hidden = true;
  };

  private readonly onPointerLeave = (): void => {
    if (!this.drag) {
      this.hovered = undefined;
      this.canvas.style.cursor = "grab";
      if (this.tooltip) this.tooltip.hidden = true;
      this.draw();
    }
  };

  private resize(): void {
    const bounds = this.stageScreen.getBoundingClientRect();
    this.width = bounds.width;
    this.height = bounds.height;
    this.pixelRatio = Math.min(3, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(this.width * this.pixelRatio);
    this.canvas.height = Math.round(this.height * this.pixelRatio);
    this.context.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
    this.updateProjection();
    this.draw();
  }

  private updateProjection(): void {
    const stacked = this.stackedLayout.matches;
    const usableWidth = this.width - (stacked ? 0 : this.sidebar.offsetWidth);
    const usableHeight = this.height - (stacked ? this.sidebar.offsetHeight : 0);
    this.radius = Math.max(1, Math.min(usableHeight * 0.42, usableWidth * 0.44));
    this.projection = geoOrthographic()
      .translate([usableWidth * 0.5, usableHeight * 0.5])
      .scale(this.radius)
      .clipAngle(90)
      .precision(0.35)
      .rotate(this.rotation);
    this.path = geoPath(this.projection, this.context);
  }

  private hitTest(clientX: number, clientY: number): CountryFeature | undefined {
    const bounds = this.canvas.getBoundingClientRect();
    const point: [number, number] = [clientX - bounds.left, clientY - bounds.top];
    if (Math.hypot(point[0] - this.projection.translate()[0], point[1] - this.projection.translate()[1]) > this.radius) {
      return undefined;
    }
    if (!this.projection.invert) return undefined;
    const coordinates = this.projection.invert(point);
    if (!coordinates) return undefined;
    const smallCountry = this.features.find((country) => {
      if (country.geometry.type !== "Point") return false;
      const coordinates = country.geometry.coordinates;
      if (coordinates.length < 2) return false;
      const projected = this.projection([coordinates[0], coordinates[1]]);
      return Boolean(
        projected &&
        Math.hypot(projected[0] - point[0], projected[1] - point[1]) <= 8,
      );
    });
    if (smallCountry) return smallCountry;
    return this.features.find((country) =>
      country.geometry.type !== "Point" &&
      Boolean(this.featureCodes.get(country)) &&
      geoContains(country as GeoPermissibleObjects, coordinates),
    );
  }

  private startMomentum(): void {
    if (Math.hypot(...this.velocity) < 0.08) return;
    const tick = (): void => {
      this.rotation = [
        this.rotation[0] + this.velocity[0],
        Math.max(-85, Math.min(85, this.rotation[1] + this.velocity[1])),
        this.rotation[2],
      ];
      this.velocity = [this.velocity[0] * 0.94, this.velocity[1] * 0.94];
      this.updateProjection();
      this.draw();
      if (Math.hypot(...this.velocity) >= 0.08 && this.active) {
        this.animationFrame = window.requestAnimationFrame(tick);
      } else {
        this.animationFrame = 0;
      }
    };
    this.animationFrame = window.requestAnimationFrame(tick);
  }

  private stopMomentum(): void {
    if (this.animationFrame) window.cancelAnimationFrame(this.animationFrame);
    this.animationFrame = 0;
    this.velocity = [0, 0];
  }

  private draw(): void {
    const { context } = this;
    if (!this.width || !this.height) return;
    this.updateProjection();
    context.clearRect(0, 0, this.width, this.height);

    const [centerX, centerY] = this.projection.translate();
    context.beginPath();
    context.arc(centerX, centerY, this.radius, 0, Math.PI * 2);
    context.fillStyle = COLORS.ocean;
    context.fill();
    context.strokeStyle = COLORS.oceanEdge;
    context.lineWidth = 1;
    context.stroke();

    context.beginPath();
    this.path(geoGraticule10());
    context.strokeStyle = COLORS.graticule;
    context.lineWidth = 0.45;
    context.stroke();

    const maxVolume = Math.max(1, ...Array.from(this.metrics.values(), (row) => row.paper_count));
    for (const country of this.features) {
      const code = this.featureCodes.get(country);
      if (!code) continue;
      const metric = this.metrics.get(code);
      const isHovered = country === this.hovered;
      const isSelected = country === this.selected;
      if (country.geometry.type === "Point") {
        const coordinates = country.geometry.coordinates;
        if (coordinates.length < 2) continue;
        const point = this.projection([coordinates[0], coordinates[1]]);
        if (!point) continue;
        const amount = metric
          ? this.mode === "volume"
            ? Math.log1p(metric.paper_count) / Math.log1p(maxVolume)
            : Math.max(0, Math.min(100, metric.coverage_pct)) / 100
          : 0;
        context.beginPath();
        context.arc(point[0], point[1], isSelected ? 4.5 : 3.2, 0, Math.PI * 2);
        context.fillStyle = metric?.paper_count
          ? isHovered ? mixColor(rampColor(amount), COLORS.cream, 0.16) : rampColor(amount)
          : "rgba(0, 0, 0, 0)";
        context.fill();
        context.strokeStyle = isSelected
          ? COLORS.cream
          : isHovered
            ? COLORS.hover
            : COLORS.unknown;
        context.lineWidth = isSelected ? 1.8 : 0.8;
        context.stroke();
        continue;
      }
      context.beginPath();
      this.path(country);
      if (!metric?.paper_count) {
        context.fillStyle = "rgba(0, 0, 0, 0)";
        context.fill();
        context.strokeStyle = isSelected ? COLORS.cream : isHovered ? COLORS.hover : COLORS.unknown;
        context.lineWidth = isSelected ? 1.8 : isHovered ? 1.15 : 0.45;
        context.setLineDash([]);
        context.stroke();
        continue;
      }
      const amount = this.mode === "volume"
        ? Math.log1p(metric.paper_count) / Math.log1p(maxVolume)
        : Math.max(0, Math.min(100, metric.coverage_pct)) / 100;
      context.fillStyle = isHovered ? mixColor(rampColor(amount), COLORS.cream, 0.16) : rampColor(amount);
      context.fill();
      context.strokeStyle = isSelected ? COLORS.cream : isHovered ? COLORS.hover : "rgba(25, 13, 38, 0.7)";
      context.lineWidth = isSelected ? 1.8 : isHovered ? 1.15 : 0.55;
      context.setLineDash([]);
      context.stroke();
    }

    if (this.selected && !this.dossier.hidden) this.drawLeader();
  }

  private drawLeader(): void {
    if (!this.selected) return;
    const [countryX, countryY] = this.path.centroid(this.selected);
    if (!Number.isFinite(countryX) || countryX < 0 || countryX > this.width) return;
    const drawerX = this.dossier.getBoundingClientRect().left -
      this.stageScreen.getBoundingClientRect().left;
    if (countryX >= drawerX) return;
    const drawerY = this.dossier.offsetTop + this.dossier.offsetHeight * 0.18;
    const control = [(countryX + drawerX) / 2, Math.min(countryY, drawerY) - 16] as const;
    const context = this.context;
    context.beginPath();
    context.moveTo(countryX, countryY);
    context.quadraticCurveTo(control[0], control[1], drawerX, drawerY);
    context.setLineDash([1.2, 3.2]);
    context.strokeStyle = COLORS.cream;
    context.lineWidth = 0.6;
    context.stroke();
    context.setLineDash([]);
  }

  private updateAccessibleSummary(): void {
    this.canvas.setAttribute(
      "aria-label",
      "Rotatable orthographic map of paper volume by country. Drag to rotate and select a country for its dossier.",
    );
    if (!this.active) return;
    const summary = document.querySelector<HTMLElement>("#canvasA11ySummary");
    if (summary) {
      summary.textContent = this.mode === "volume"
        ? "Beat 05 country globe. Countries are shaded by log-scaled paper volume; hollow outlines mark countries with no papers. Drag to rotate and select a country for its dossier."
        : "Beat 05 country globe. Countries are shaded by known classification coverage percentage; hollow outlines mark countries with no papers. Drag to rotate and select a country for its dossier.";
    }
  }
}
