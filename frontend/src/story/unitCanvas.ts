import {
  queryStoryCanvasData,
  type StoryCanvasData,
  type StoryCoverageRow,
} from "../db/queries";
import type { CountryDossier, StorySummary } from "../types/story";
import { escapeHtml, formatSubfield } from "../utils/formatters";
import type { ScrollState } from "./scrollEngine";

const COLORS = {
  cream: "#EBC390",
  amber: "#D4781A",
  amberBright: "#E89238",
  mulberry: "#8A3A86",
  mulberryStroke: "#B565B0",
  paper: "#221431",
  paperLow: "#1B0F28",
  muted: "#C9B29A",
};

const BEAT_LABELS: Record<number, string> = {
  0: "00 · OVERVIEW",
  1: "01 · VALIDATION",
  2: "02 · COVERAGE",
  3: "03 · RESEARCH CLUSTERS",
  4: "04 · AUTHOR ORDER",
  5: "05 · GEOGRAPHY",
};

type Cluster = "applied_socio_technical" | "core_infrastructure";
export type ConfidenceGate = "0.95" | "0.90";

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

function clusterFor(value: string): Cluster {
  return value === "core_infrastructure" ? "core_infrastructure" : "applied_socio_technical";
}

export class UnitCanvas {
  private readonly stage: HTMLElement;
  private readonly stageScreen: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly svg: SVGSVGElement;
  private readonly tooltip: HTMLElement;
  private readonly gateControl: HTMLSelectElement;
  private readonly gateControls: HTMLElement;
  private readonly beatLabel: HTMLElement | null;
  private readonly unknownToggleWrap: HTMLElement | null;
  private readonly resetClustersBtn: HTMLButtonElement | null;
  private readonly summary: HTMLElement;
  private readonly resizeObserver: ResizeObserver;
  private data: StoryCanvasData | undefined;
  private storySummary: StorySummary | undefined;
  private assignments = new Map<string, Cluster>();
  private units = Array.from({ length: 112 }, () => ({ x: 0, y: 0, vx: 0, vy: 0 }));
  private targets: Array<{ x: number; y: number; hollow: boolean; color: string }> = [];
  private beat = 0;
  private reducedMotion = false;
  private showUnknown = true;
  private gate: ConfidenceGate = "0.95";
  private gateLoading = false;
  private animationFrame = 0;
  private querySequence = 0;
  private dragging: { subfield: string; origin: Cluster; originClientX: number } | undefined;
  private canvasWidth = 0;
  private canvasHeight = 0;

  constructor(
    private readonly onGateUpdated?: (gate: ConfidenceGate) => void,
  ) {
    const stage = document.querySelector<HTMLElement>(".stage");
    const stageScreen = stage?.querySelector<HTMLElement>(".stage-screen");
    const canvas = stageScreen?.querySelector<HTMLCanvasElement>("canvas");
    const svg = stageScreen?.querySelector<SVGSVGElement>("svg");
    const tooltip = stageScreen?.querySelector<HTMLElement>(".paper-tooltip");
    const gateControl = stage?.querySelector<HTMLSelectElement>("#confidence-gate");
    const gateControls = stage?.querySelector<HTMLElement>(".confidence-control");
    const summary = document.querySelector<HTMLElement>("#canvasA11ySummary");
    if (!stage || !stageScreen || !canvas || !svg || !tooltip || !gateControl || !gateControls || !summary) {
      throw new Error("Unit canvas requires its stage, canvas, SVG, tooltip, gate, and summary");
    }
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not initialize the story canvas 2D context");

    this.stage = stage;
    this.stageScreen = stageScreen;
    this.canvas = canvas;
    this.context = context;
    this.svg = svg;
    this.tooltip = tooltip;
    this.gateControl = gateControl;
    this.gateControls = gateControls;
    this.beatLabel = document.querySelector<HTMLElement>("#stage-beat-label");
    this.unknownToggleWrap = document.querySelector<HTMLElement>("#stage-unknown-toggle");
    this.resetClustersBtn = document.querySelector<HTMLButtonElement>("#reset-clusters-btn");
    this.summary = summary;
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(stageScreen);
    this.svg.addEventListener("pointerdown", this.onPointerDown);
    this.svg.addEventListener("pointerup", this.onPointerUp);
    this.svg.addEventListener("pointercancel", this.onPointerCancel);
    this.svg.addEventListener("pointermove", this.onPointerMove);
    this.svg.addEventListener("pointerleave", this.onPointerLeave);
    this.svg.addEventListener("keydown", this.onKeyDown);
    this.gateControl.addEventListener("change", this.onGateChange);
    this.resetClustersBtn?.addEventListener("click", this.onResetClusters);
    this.resize();
  }

  async load(): Promise<StorySummary> {
    const [data, response] = await Promise.all([
      queryStoryCanvasData(0.95),
      fetch(new URL(`${import.meta.env.BASE_URL}data/story_summary.json`, document.baseURI)),
    ]);
    if (!response.ok) {
      throw new Error(`Could not load story summary data: HTTP ${response.status}`);
    }
    const summary = await response.json() as StorySummary;
    this.storySummary = summary;
    this.data = this.addPublishedPValues(data, 0.95);
    this.resetDefaultAssignments();
    this.render();
    return summary;
  }

  setScrollState(state: ScrollState): void {
    const beatChanged = state.sceneIndex !== this.beat;
    const motionChanged = state.reducedMotion !== this.reducedMotion;
    this.beat = state.sceneIndex;
    this.reducedMotion = state.reducedMotion;
    this.canvas.style.visibility = this.beat === 5 ? "hidden" : "visible";
    if (this.beatLabel) {
      this.beatLabel.textContent = BEAT_LABELS[this.beat] ?? `0${this.beat}`;
    }
    if (this.unknownToggleWrap) {
      this.unknownToggleWrap.hidden = this.beat !== 2;
    }
    if (this.resetClustersBtn) {
      this.resetClustersBtn.hidden = this.beat !== 3;
    }
    this.gateControls.hidden = this.beat < 1 || this.beat > 4;
    this.stage.style.setProperty("--scene-progress", String(state.sceneProgress));
    if (beatChanged) {
      this.hideTooltip();
    }
    if (beatChanged || motionChanged) this.render();
  }

  getCountryDossier(countryCode: string): CountryDossier | undefined {
    return this.storySummary?.countrySummary[countryCode];
  }

  setUnknownCoverageVisible(visible: boolean): void {
    this.showUnknown = visible;
    this.renderSvg();
    this.requestDraw();
    this.updateSummary();
  }

  private resetDefaultAssignments(): void {
    if (!this.data) return;
    this.assignments = new Map(
      this.data.coverage.map((row) => [row.subfield, clusterFor(row.macro_cluster)]),
    );
  }

  private resize(): void {
    const bounds = this.stageScreen.getBoundingClientRect();
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    this.canvasWidth = bounds.width;
    this.canvasHeight = bounds.height;
    this.canvas.width = Math.round(bounds.width * ratio);
    this.canvas.height = Math.round(bounds.height * ratio);
    this.context.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.renderSvg();
    this.updateTargets();
    this.requestDraw();
  }

  private render(): void {
    this.renderSvg();
    this.updateTargets();
    if (this.reducedMotion) {
      this.units.forEach((unit, index) => {
        const target = this.targets[index];
        if (target) {
          unit.x = target.x;
          unit.y = target.y;
          unit.vx = 0;
          unit.vy = 0;
        }
      });
    }
    this.requestDraw();
    this.updateSummary();
  }

  private requestDraw(): void {
    if (!this.animationFrame) {
      this.animationFrame = window.requestAnimationFrame(this.drawFrame);
    }
  }

  private updateTargets(): void {
    const width = this.canvasWidth;
    const height = this.canvasHeight;
    this.targets = this.units.map((_, index) => {
      const column = index % 8;
      const row = Math.floor(index / 8);
      const cascadeProgress = (row + column * 0.28) / (13 + 7 * 0.28);
      const hollow = (row + column * 2) % 7 === 0;
      const color = (row * 3 + column) % 5 === 0 ? COLORS.amber : COLORS.cream;
      return {
        x: width * (0.74 + column * 0.025),
        y: height * (0.1 + cascadeProgress * 0.8),
        hollow,
        color,
      };
    });
  }

  private readonly drawFrame = (): void => {
    this.animationFrame = 0;
    const context = this.context;
    const width = this.canvasWidth;
    const height = this.canvasHeight;
    if (!width || !height) return;
    context.clearRect(0, 0, width, height);
    context.fillStyle = COLORS.paperLow;
    context.fillRect(0, 0, width, height);

    let moving = false;
    if (this.beat === 0) {
      this.units.forEach((unit, index) => {
        const target = this.targets[index];
        if (!target) return;
        if (this.reducedMotion) {
          unit.x = target.x;
          unit.y = target.y;
        } else {
          unit.vx = (unit.vx + (target.x - unit.x) * 0.1) * 0.78;
          unit.vy = (unit.vy + (target.y - unit.y) * 0.1) * 0.78;
          unit.x += unit.vx;
          unit.y += unit.vy;
          moving ||= Math.abs(target.x - unit.x) + Math.abs(target.y - unit.y) > 0.25;
        }
        this.drawUnit(context, unit.x, unit.y, target.hollow, target.color);
      });
    }
    if (moving) this.requestDraw();
  };

  private drawUnit(
    context: CanvasRenderingContext2D,
    x: number,
    y: number,
    hollow: boolean,
    color: string,
  ): void {
    const size = 6.5;
    context.lineWidth = Math.max(0.8, Number(getComputedStyle(document.documentElement)
      .getPropertyValue("--k")) || 1);
    if (hollow) {
      context.strokeStyle = COLORS.mulberryStroke;
      context.strokeRect(x - size / 2, y - size / 2, size, size);
    } else {
      context.fillStyle = color;
      context.fillRect(x - size / 2, y - size / 2, size, size);
    }
  }

  private renderSvg(): void {
    if (!this.svg || !this.data) return;
    const content = this.beat === 1
      ? this.anatomySvg()
      : this.beat === 2
        ? this.coverageSvg()
        : this.beat === 3
          ? this.splitSvg()
          : this.beat === 4
            ? this.pipelineSvg()
            : { height: 520, markup: "" };
    this.svg.setAttribute("viewBox", `0 0 640 ${content.height}`);
    this.svg.innerHTML = `
      <title id="stage-title">Story visualization, beat ${String(this.beat).padStart(2, "0")}</title>
      <desc id="stage-description">${escapeHtml(this.descriptionForBeat())}</desc>
      <rect x="0" y="0" width="640" height="${content.height}" fill="transparent" pointer-events="none" />
      ${content.markup}
    `;
    this.svg.setAttribute("aria-labelledby", "stage-title stage-description");
  }

  private anatomySvg(): { height: number; markup: string } {
    const layers = [
      { title: "1. arXiv XML author records", detail: "Public authorship & submission dates", accent: COLORS.cream },
      { title: "2. OpenAlex · ROR · country · academic age", detail: "Institutional affiliation & seniority", accent: COLORS.cream },
      { title: "3. Explicit biography pronouns", detail: "Self-authored bio evidence when available", accent: COLORS.cream },
      { title: `4. P ≥ ${this.gate} confidence gate`, detail: "Threshold separating classified estimates", accent: COLORS.amberBright },
      { title: "5. Solid estimate · dashed unknown", detail: "Unclassified records remain visible", accent: COLORS.mulberryStroke },
    ];
    const layerRows = layers.map((layer, index) => {
      const y = 76 + index * 74;
      const x = 44 + index * 14;
      const start = 0.04 + index * 0.06;
      const end = 0.16 + index * 0.06;
      const dashed = index === 4 ? 'stroke-dasharray="4 3"' : "";
      return `
        <g data-w="${start.toFixed(2)},${end.toFixed(2)}">
          ${index > 0 ? `<line x1="${x + 48}" y1="${y - 24}" x2="${x + 48}" y2="${y - 6}"
            stroke="${layer.accent}" stroke-width="calc(var(--k) * 1.2px)" stroke-dasharray="3 3" opacity="0.7" />` : ""}
          <path d="M${x} ${y + 14} l48 -16 l48 16 l-48 16 z"
            fill="${COLORS.paper}" stroke="${layer.accent}"
            stroke-width="calc(var(--k) * 1.4px)" ${dashed} />
          <path d="M${x} ${y + 14} v9 l48 16 v-9 M${x + 96} ${y + 14} v9 l-48 16"
            fill="none" stroke="${layer.accent}" stroke-width="calc(var(--k) * 1.1px)" opacity="0.75" ${dashed} />
          <line x1="${x + 104}" y1="${y + 14}" x2="236" y2="${y + 14}"
            stroke="${layer.accent}" stroke-width="calc(var(--k) * 1.2px)" opacity="0.85" />
          <circle cx="236" cy="${y + 14}" r="3" fill="${layer.accent}" />
          <text x="248" y="${y + 11}" fill="${COLORS.cream}" font-size="13" font-weight="600">
            ${escapeHtml(layer.title)}
          </text>
          <text x="248" y="${y + 28}" fill="${COLORS.muted}" font-size="11">
            ${escapeHtml(layer.detail)}
          </text>
        </g>`;
    }).join("");
    return {
      height: 500,
      markup: `
        <text x="28" y="34" fill="${COLORS.cream}" font-size="14" font-weight="600">
          Five verification checks before a label is assigned
        </text>
        ${layerRows}
        <text x="320" y="476" fill="${COLORS.muted}" text-anchor="middle" font-size="11">
          Each layer is a statistical check, not a claim about personal identity.
        </text>`,
    };
  }

  private coverageSvg(): { height: number; markup: string } {
    const rows = [...this.data!.coverage].sort((a, b) => b.unknown_pct - a.unknown_pct);
    const rowHeight = 35;
    const startY = 82;
    const barX = 216;
    const barWidth = 312;
    const legend = `
      <g font-size="11">
        <rect x="28" y="46" width="10" height="10" rx="2" fill="${COLORS.cream}" />
        <text x="44" y="55" fill="${COLORS.cream}">Female</text>
        <rect x="108" y="46" width="10" height="10" rx="2" fill="${COLORS.mulberry}" />
        <text x="124" y="55" fill="${COLORS.cream}">Male</text>
        ${this.showUnknown ? `
          <rect x="176" y="46" width="10" height="10" rx="2" fill="none" stroke="${COLORS.mulberryStroke}" stroke-dasharray="2 2" stroke-width="1.3" />
          <text x="192" y="55" fill="${COLORS.muted}">Unknown (unclassified)</text>
        ` : `<text x="176" y="55" fill="${COLORS.muted}">Unknown coverage hidden</text>`}
      </g>`;
    const bars = rows.map((row, index) => {
      const y = startY + index * rowHeight;
      const femaleW = barWidth * (row.female_total_pct / 100);
      const maleW = barWidth * (row.male_total_pct / 100);
      const unknownW = Math.max(0, barWidth - femaleW - maleW);
      const labelText = formatSubfield(row.subfield);
      const short = labelText.length > 27 ? `${labelText.slice(0, 26)}…` : labelText;
      const rightLabel = this.showUnknown
        ? `${row.unknown_pct.toFixed(0)}% unknown`
        : `${(100 - row.unknown_pct).toFixed(0)}% known`;
      return `
        <g>
          <text x="${barX - 10}" y="${y + 13}" fill="${COLORS.cream}" font-size="11" text-anchor="end">
            ${escapeHtml(short)}
          </text>
          <rect x="${barX}" y="${y}" width="${barWidth}" height="16" rx="2" fill="rgba(235,195,144,0.08)" />
          <rect x="${barX}" y="${y}" width="${femaleW}" height="16" rx="1" fill="${COLORS.cream}" />
          <rect x="${barX + femaleW}" y="${y}" width="${maleW}" height="16" fill="${COLORS.mulberry}" />
          ${this.showUnknown ? `<rect x="${barX + femaleW + maleW}" y="${y}" width="${unknownW}" height="16" rx="1"
            fill="none" stroke="${COLORS.mulberryStroke}" stroke-width="calc(var(--k) * 1.2px)"
            stroke-dasharray="3 3" />` : ""}
          <text x="${barX + barWidth + 10}" y="${y + 12}" fill="${COLORS.muted}" font-size="10">
            ${rightLabel}
          </text>
        </g>`;
    }).join("");
    const totalHeight = startY + rows.length * rowHeight + 40;
    return {
      height: totalHeight,
      markup: `
        <text x="28" y="30" fill="${COLORS.cream}" font-size="14" font-weight="600">
          Classification breakdown across all ${rows.length} subfields
        </text>
        ${legend}
        ${bars}
        <text x="28" y="${totalHeight - 14}" fill="${COLORS.muted}" font-size="11">
          Sorted by unclassified share · dashed outlines preserve unclassified records
        </text>`,
    };
  }

  private splitSvg(): { height: number; markup: string } {
    const rows = this.data!.coverage;
    const left = rows.filter((row) => this.assignments.get(row.subfield) !== "core_infrastructure");
    const right = rows.filter((row) => this.assignments.get(row.subfield) === "core_infrastructure");
    const metrics = this.clusterMetrics();
    const maxCount = Math.max(left.length, right.length, 1);
    const pillPitch = 52;
    const startY = 104;
    const totalHeight = Math.max(460, startY + maxCount * pillPitch + 34);
    const leftPills = this.pillRows(left, 18, "left", startY, pillPitch);
    const rightPills = this.pillRows(right, 336, "right", startY, pillPitch);
    return {
      height: totalHeight,
      markup: `
        <text x="20" y="28" fill="${COLORS.cream}" font-size="14" font-weight="600">
          Click or drag any subfield pill across the divider
        </text>
        <text x="20" y="46" fill="${COLORS.muted}" font-size="11">
          Test how reclassifying borderline subfields shifts cluster female representation.
        </text>
        <line x1="320" y1="64" x2="320" y2="${totalHeight - 16}" stroke="${COLORS.cream}"
          stroke-width="calc(var(--k) * 1.2px)" stroke-dasharray="4 5" opacity="0.5" />
        <text x="20" y="74" fill="${COLORS.cream}" font-size="11" font-weight="700" letter-spacing="0.8">
          APPLIED &amp; SOCIO-TECHNICAL (${left.length})
        </text>
        <text x="338" y="74" fill="${COLORS.amberBright}" font-size="11" font-weight="700" letter-spacing="0.8">
          CORE INFRASTRUCTURE (${right.length})
        </text>
        <text x="20" y="92" fill="${COLORS.muted}" font-size="11">
          Female among classified: <tspan fill="${COLORS.cream}" font-weight="700">${metrics.applied.toFixed(1)}%</tspan>
        </text>
        <text x="338" y="92" fill="${COLORS.muted}" font-size="11">
          Female among classified: <tspan fill="${COLORS.amberBright}" font-weight="700">${metrics.core.toFixed(1)}%</tspan>
        </text>
        ${leftPills}${rightPills}`,
    };
  }

  private pillRows(
    rows: StoryCoverageRow[],
    x: number,
    side: "left" | "right",
    startY: number,
    pitch: number,
  ): string {
    return rows.map((row, index) => {
      const y = startY + index * pitch;
      const assigned = this.assignments.get(row.subfield) ?? clusterFor(row.macro_cluster);
      const color = assigned === "core_infrastructure" ? COLORS.amberBright : COLORS.cream;
      const isBridge = row.macro_cluster === "methodological_bridge";
      const displayName = formatSubfield(row.subfield);
      const shortName = displayName.length > 26 ? `${displayName.slice(0, 25)}…` : displayName;
      const moveArrow = side === "left" ? "→" : "←";
      return `
        <g class="subfield-pill" data-subfield="${escapeHtml(row.subfield)}"
          data-side="${side}" data-cluster="${assigned}" tabindex="0" role="button"
          aria-label="Move ${escapeHtml(displayName)} to the other research cluster">
          <rect x="${x}" y="${y}" width="286" height="44" rx="2" fill="rgba(34,20,49,0.94)"
            stroke="${color}" stroke-width="calc(var(--k) * 1.1px)" />
          <text x="${x + 10}" y="${y + 25}" fill="${COLORS.muted}" font-size="11" aria-hidden="true">⋮⋮</text>
          <text class="subfield-pill__label" x="${x + 24}" y="${y + 19}" fill="${COLORS.cream}">
            ${escapeHtml(shortName)}
          </text>
          <text x="${x + 24}" y="${y + 35}" fill="${COLORS.muted}" font-size="10">
            ${row.known_authors.toLocaleString()} classified${isBridge ? " · Bridge" : ""}
          </text>
          <text class="subfield-pill__count" x="${x + 266}" y="${y + 20}" fill="${color}" text-anchor="end" font-weight="700">
            ${row.female_pct.toFixed(1)}% F
          </text>
          <text x="${x + 278}" y="${y + 35}" fill="${COLORS.muted}" text-anchor="end" font-size="10" aria-hidden="true">
            ${moveArrow}
          </text>
        </g>`;
    }).join("");
  }

  private pipelineSvg(): { height: number; markup: string } {
    const rows = this.data!.pipeline
      .filter((row) => row.p_first !== null && row.p_last !== null)
      .sort((a, b) => (b.p_first ?? 0) - (a.p_first ?? 0));
    const maxObserved = Math.max(
      0.5,
      ...rows.flatMap((row) => [row.p_first ?? 0, row.p_last ?? 0]),
    );
    const maxAxis = Math.min(1, Math.ceil(maxObserved * 10) / 10);
    const x0 = 210;
    const graphWidth = 394;
    const graphStartY = 98;
    const rowHeight = 35;
    const axisY = graphStartY + rows.length * rowHeight + 8;
    const totalHeight = axisY + 52;
    const valueX = (value: number) => x0 + clamp(value, 0, maxAxis) / maxAxis * graphWidth;

    const tickStep = maxAxis > 0.6 ? 0.2 : 0.1;
    const ticks: number[] = [];
    for (let t = 0; t <= maxAxis + 1e-6; t += tickStep) {
      ticks.push(Math.round(t * 100) / 100);
    }

    const axis = ticks.map((tick) => {
      const x = valueX(tick);
      return `
        <line x1="${x}" y1="${graphStartY - 14}" x2="${x}" y2="${axisY}"
          stroke="${COLORS.cream}" stroke-width="calc(var(--k) * 1px)"
          stroke-opacity="${tick === 0 ? "0.32" : "0.14"}" />
        <text x="${x}" y="${axisY + 18}" fill="${COLORS.muted}" text-anchor="middle" font-size="11">
          ${Math.round(tick * 100)}%
        </text>`;
    }).join("");

    const legend = `
      <g class="pipeline-legend" aria-label="Chart legend" font-size="11">
        <circle cx="28" cy="56" r="5" fill="${COLORS.paper}" stroke="${COLORS.cream}"
          stroke-width="calc(var(--k) * 1.8px)" />
        <text x="40" y="60" fill="${COLORS.cream}">First author (junior lead)</text>
        <circle cx="206" cy="56" r="5" fill="${COLORS.amberBright}" />
        <text x="218" y="60" fill="${COLORS.cream}">Last author (senior PI)</text>
        <line x1="376" y1="56" x2="398" y2="56" stroke="${COLORS.cream}"
          stroke-width="calc(var(--k) * 1.5px)" marker-end="url(#pipeline-arrow)" />
        <text x="406" y="60" fill="${COLORS.muted}">Direction of shift</text>
      </g>`;

    const lines = rows.map((row, index) => {
      const y = graphStartY + index * rowHeight;
      const firstVal = row.p_first ?? 0;
      const lastVal = row.p_last ?? 0;
      const firstX = valueX(firstVal);
      const lastX = valueX(lastVal);
      const name = formatSubfield(row.subfield);
      const shortName = name.length > 26 ? `${name.slice(0, 25)}…` : name;
      const isSignificant = row.p_value !== null && row.p_value < 0.05;
      const deltaPp = (lastVal - firstVal) * 100;
      const deltaLabel = `${deltaPp >= 0 ? "+" : ""}${deltaPp.toFixed(1)} pp${isSignificant ? "*" : ""}`;
      const labelX = Math.min(x0 + graphWidth - 4, Math.max(firstX, lastX) + 12);
      const showRightLabel = labelX < x0 + graphWidth - 46;
      return `
        <g class="pipeline-row${isSignificant ? " pipeline-row--highlighted" : ""}"
          data-pipeline-subfield="${escapeHtml(row.subfield)}">
          <rect class="pipeline-row__bg" x="12" y="${y - 15}" width="616" height="30" rx="2" fill="transparent" />
          <text x="${x0 - 12}" y="${y + 4}" fill="${isSignificant ? COLORS.amberBright : COLORS.cream}"
            text-anchor="end" font-size="11" font-weight="${isSignificant ? "600" : "400"}">
            ${escapeHtml(shortName)}
          </text>
          <line x1="${firstX}" y1="${y}" x2="${lastX}" y2="${y}"
            stroke="${isSignificant ? COLORS.amberBright : COLORS.cream}"
            stroke-width="calc(var(--k) * ${isSignificant ? "2.2" : "1.6"}px)"
            opacity="${isSignificant ? "1" : "0.78"}"
            marker-end="url(#pipeline-arrow)" />
          <circle cx="${firstX}" cy="${y}" r="5.2" fill="${COLORS.paper}"
            stroke="${COLORS.cream}" stroke-width="calc(var(--k) * 1.8px)" />
          <circle cx="${lastX}" cy="${y}" r="5.2" fill="${COLORS.amberBright}" />
          ${showRightLabel ? `<text x="${labelX}" y="${y + 4}" fill="${isSignificant ? COLORS.amberBright : COLORS.muted}" font-size="10" font-weight="${isSignificant ? "700" : "400"}">${deltaLabel}</text>` : ""}
        </g>`;
    }).join("");

    return {
      height: totalHeight,
      markup: `
        <defs>
          <marker id="pipeline-arrow" viewBox="0 0 10 10" refX="8" refY="5"
            markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="${COLORS.cream}" />
          </marker>
        </defs>
        <text x="28" y="30" fill="${COLORS.cream}" font-size="14" font-weight="600">
          First-to-last author female share across all ${rows.length} subfields
        </text>
        ${legend}
        ${axis}
        <line x1="${x0}" y1="${axisY}" x2="${x0 + graphWidth}" y2="${axisY}"
          stroke="${COLORS.cream}" stroke-width="calc(var(--k) * 1px)" opacity="0.32" />
        ${lines}
        <text x="${x0 + graphWidth / 2}" y="${axisY + 38}" fill="${COLORS.muted}" text-anchor="middle" font-size="11">
          Female share among classified authors (* indicates p &lt; 0.05) · Hover any row for details
        </text>`,
    };
  }

  private clusterMetrics(): { applied: number; core: number } {
    if (!this.data) return { applied: 0, core: 0 };
    const totals = new Map<Cluster, { female: number; known: number }>([
      ["applied_socio_technical", { female: 0, known: 0 }],
      ["core_infrastructure", { female: 0, known: 0 }],
    ]);
    this.data.coverage.forEach((row) => {
      const cluster = this.assignments.get(row.subfield) ?? clusterFor(row.macro_cluster);
      const aggregate = totals.get(cluster)!;
      aggregate.female += row.known_authors * row.female_pct / 100;
      aggregate.known += row.known_authors;
    });
    return {
      applied: percentage(totals.get("applied_socio_technical")!),
      core: percentage(totals.get("core_infrastructure")!),
    };

    function percentage(value: { female: number; known: number }): number {
      return value.known ? 100 * value.female / value.known : 0;
    }
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    const target = (event.target as Element).closest<SVGGElement>(".subfield-pill");
    if (!target) return;
    this.dragging = {
      subfield: target.dataset.subfield ?? "",
      origin: target.dataset.cluster === "core_infrastructure"
        ? "core_infrastructure"
        : "applied_socio_technical",
      originClientX: event.clientX,
    };
    this.svg.setPointerCapture(event.pointerId);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (!this.dragging) return;
    const isClick = Math.abs(event.clientX - this.dragging.originClientX) < 8;
    if (isClick) {
      const destination: Cluster = this.dragging.origin === "core_infrastructure"
        ? "applied_socio_technical"
        : "core_infrastructure";
      this.assignments.set(this.dragging.subfield, destination);
      this.render();
      this.dragging = undefined;
      return;
    }
    const bounds = this.svg.getBoundingClientRect();
    const destination: Cluster = (event.clientX - bounds.left) / bounds.width < 0.5
      ? "applied_socio_technical"
      : "core_infrastructure";
    if (destination !== this.dragging.origin) {
      this.assignments.set(this.dragging.subfield, destination);
      this.render();
    }
    this.dragging = undefined;
  };

  private readonly onPointerCancel = (): void => {
    this.dragging = undefined;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (this.beat !== 4 || !this.data) return;
    const rowGroup = (event.target as Element).closest<SVGGElement>("[data-pipeline-subfield]");
    if (!rowGroup) {
      this.hideTooltip();
      return;
    }
    const subfield = rowGroup.dataset.pipelineSubfield;
    const row = this.data.pipeline.find((item) => item.subfield === subfield);
    if (!row || row.p_first === null || row.p_last === null) {
      this.hideTooltip();
      return;
    }
    const deltaPp = (row.p_last - row.p_first) * 100;
    const pText = row.p_value !== null
      ? `Chi-square p = ${row.p_value < 0.001 ? "< 0.001" : row.p_value.toFixed(3)}`
      : "Significance test shown at P ≥ 0.95";
    this.tooltip.classList.remove("paper-tooltip--notice");
    this.tooltip.innerHTML = `
      <strong>${escapeHtml(formatSubfield(row.subfield))}</strong>
      <span>First author: ${(row.p_first * 100).toFixed(1)}% female (n=${row.first_known_authors.toLocaleString()})</span>
      <span>Last author: ${(row.p_last * 100).toFixed(1)}% female (n=${row.last_known_authors.toLocaleString()})</span>
      <span>Shift (last − first): ${deltaPp >= 0 ? "+" : ""}${deltaPp.toFixed(1)} pp</span>
      <span>${escapeHtml(pText)}</span>
    `;
    const bounds = this.stageScreen.getBoundingClientRect();
    const x = clamp(event.clientX - bounds.left + 14, 10, Math.max(10, bounds.width - 260));
    const y = clamp(event.clientY - bounds.top - 12, 10, Math.max(10, bounds.height - 130));
    this.tooltip.style.left = `${x}px`;
    this.tooltip.style.top = `${y}px`;
    this.tooltip.hidden = false;
  };

  private readonly onPointerLeave = (): void => {
    if (!this.tooltip.classList.contains("paper-tooltip--notice")) {
      this.hideTooltip();
    }
  };

  private hideTooltip(): void {
    this.tooltip.hidden = true;
    this.tooltip.classList.remove("paper-tooltip--notice");
  }

  private readonly onResetClusters = (): void => {
    this.resetDefaultAssignments();
    this.render();
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const pill = (event.target as Element).closest<SVGGElement>(".subfield-pill");
    if (!pill) return;
    event.preventDefault();
    const current = this.assignments.get(pill.dataset.subfield ?? "");
    this.assignments.set(
      pill.dataset.subfield ?? "",
      current === "core_infrastructure"
        ? "applied_socio_technical"
        : "core_infrastructure",
    );
    this.render();
  };

  private readonly onGateChange = (): void => {
    const value: ConfidenceGate = this.gateControl.value === "0.90" ? "0.90" : "0.95";
    const previousGate = this.gate;
    this.gate = value;
    this.hideTooltip();
    const sequence = ++this.querySequence;
    this.gateLoading = true;
    this.showGateMessage("Recalculating aggregate coverage…");
    this.updateSummary();
    void queryStoryCanvasData(Number(value) as 0.9 | 0.95).then((data) => {
      if (sequence !== this.querySequence) return;
      this.data = this.addPublishedPValues(data, Number(value) as 0.9 | 0.95);
      this.gateLoading = false;
      this.render();
      this.onGateUpdated?.(value);
    }).catch((error: unknown) => {
      if (sequence !== this.querySequence) return;
      console.error("Could not recalculate story coverage.", error);
      this.gate = previousGate;
      this.gateControl.value = previousGate;
      this.gateLoading = false;
      this.updateSummary();
      this.showGateMessage(
        "Could not recalculate story coverage. See the console for details.",
        true,
      );
    });
  };

  private showGateMessage(message: string, persistent = false): void {
    this.tooltip.textContent = message;
    this.tooltip.hidden = false;
    this.tooltip.style.left = "";
    this.tooltip.style.top = "";
    this.tooltip.classList.add("paper-tooltip--notice");
    if (persistent) return;
    window.setTimeout(() => {
      if (this.tooltip.textContent === message) {
        this.hideTooltip();
      }
    }, 2200);
  }

  private descriptionForBeat(): string {
    if (this.beat === 1) return "Five validation layers lead to a confidence gate and unknown output.";
    if (this.beat === 2) return "Female, male, and unclassified author coverage across all 11 subfields.";
    if (this.beat === 3) return "Interactive subfield assignments compare weighted representation across two research clusters.";
    if (this.beat === 4) return "First-to-last author trajectories show representation changes across all 11 subfields.";
    return "The story opens with a full-width introduction to representation and classification coverage across AI research.";
  }

  private updateSummary(): void {
    if (!this.data || this.beat === 5) return;
    if (this.gateLoading) {
      this.summary.textContent = `Recalculating aggregate coverage for P >= ${this.gate}.`;
      return;
    }
    const known = this.data.coverage.reduce((sum, row) => sum + row.known_authors, 0);
    const unknown = this.data.coverage.reduce(
      (sum, row) => sum + row.total_authors - row.known_authors,
      0,
    );
    const metrics = this.clusterMetrics();
    const gateDescription = `Confidence gate: P >= ${this.gate}.`;
    this.summary.textContent =
      `Story beat ${String(this.beat).padStart(2, "0")} of 05. ` +
      `${known.toLocaleString()} classified and ${unknown.toLocaleString()} unknown author records. ` +
      `Applied and socio-technical subfields: ${metrics.applied.toFixed(1)}% female among known; ` +
      `core infrastructure: ${metrics.core.toFixed(1)}%. ${gateDescription}`;
  }

  private addPublishedPValues(
    data: StoryCanvasData,
    confidenceGate: 0.9 | 0.95,
  ): StoryCanvasData {
    if (!this.storySummary) throw new Error("Story summary has not been loaded");
    const pValues = confidenceGate === 0.95
      ? new Map(this.storySummary.pipelineDropoff.map((row) => [row.subfield, row.p_value]))
      : new Map<string, number>();
    return {
      ...data,
      pipeline: data.pipeline.map((row) => ({
        ...row,
        p_value: pValues.get(row.subfield) ?? null,
      })),
    };
  }
}
