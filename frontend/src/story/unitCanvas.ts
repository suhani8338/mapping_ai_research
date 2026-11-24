import {
  queryStoryCanvasData,
  type StoryCanvasData,
  type StoryCoverageRow,
} from "../db/queries";
import type { CountryDossier, StorySummary } from "../types/story";
import type { ScrollState } from "./scrollEngine";

const COLORS = {
  cream: "#EBC390",
  amber: "#D4781A",
  mulberry: "#6A2567",
  paper: "#221431",
  muted: "#C3A98F",
};

type Cluster = "applied_socio_technical" | "core_infrastructure";
type ConfidenceGate = "0.95" | "0.90" | "pronouns-only";

interface Unit {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

interface PublicPaper {
  paper_id: string;
  subfield: string;
  publication_year: number;
  country_code: string;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

function escapeMarkup(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

function label(value: string): string {
  return value.replaceAll("_", " ");
}

function shortLabel(value: string, maximum = 24): string {
  const words = label(value).split(" ");
  const shortened = words.join(" ");
  return shortened.length > maximum
    ? `${shortened.slice(0, maximum - 1)}…`
    : shortened;
}

function clusterFor(value: string): Cluster {
  return value === "core_infrastructure" ? "core_infrastructure" : "applied_socio_technical";
}

export class UnitCanvas {
  private readonly stage: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly svg: SVGSVGElement;
  private readonly tooltip: HTMLElement;
  private readonly gateControl: HTMLSelectElement;
  private readonly gateControls: HTMLElement;
  private readonly summary: HTMLElement;
  private readonly resizeObserver: ResizeObserver;
  private data: StoryCanvasData | undefined;
  private storySummary: StorySummary | undefined;
  private assignments = new Map<string, Cluster>();
  private units = Array.from({ length: 112 }, () => ({ x: 0, y: 0, vx: 0, vy: 0 }));
  private targets: Array<{ x: number; y: number; hollow: boolean }> = [];
  private beat = 0;
  private sceneProgress = 0;
  private reducedMotion = false;
  private showUnknown = true;
  private gate: ConfidenceGate = "0.95";
  private gateLoading = false;
  private animationFrame = 0;
  private querySequence = 0;
  private dragging: { subfield: string; origin: Cluster } | undefined;
  private canvasWidth = 0;
  private canvasHeight = 0;

  constructor() {
    const stage = document.querySelector<HTMLElement>(".stage");
    const canvas = stage?.querySelector<HTMLCanvasElement>("canvas");
    const svg = stage?.querySelector<SVGSVGElement>("svg");
    const tooltip = stage?.querySelector<HTMLElement>(".paper-tooltip");
    const gateControl = stage?.querySelector<HTMLSelectElement>("#confidence-gate");
    const gateControls = stage?.querySelector<HTMLElement>(".confidence-control");
    const summary = document.querySelector<HTMLElement>("#canvasA11ySummary");
    if (!stage || !canvas || !svg || !tooltip || !gateControl || !gateControls || !summary) {
      throw new Error("Unit canvas requires its stage, canvas, SVG, tooltip, gate, and summary");
    }
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not initialize the story canvas 2D context");

    this.stage = stage;
    this.canvas = canvas;
    this.context = context;
    this.svg = svg;
    this.tooltip = tooltip;
    this.gateControl = gateControl;
    this.gateControls = gateControls;
    this.summary = summary;
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(stage);
    this.svg.addEventListener("pointerdown", this.onPointerDown);
    this.svg.addEventListener("pointerup", this.onPointerUp);
    this.svg.addEventListener("pointercancel", this.onPointerCancel);
    this.svg.addEventListener("pointerover", this.onPointerOver);
    this.svg.addEventListener("pointermove", this.onPointerMove);
    this.svg.addEventListener("pointerout", this.onPointerOut);
    this.svg.addEventListener("keydown", this.onKeyDown);
    this.gateControl.addEventListener("change", this.onGateChange);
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
    this.assignments = new Map(
      this.data.coverage.map((row) => [row.subfield, clusterFor(row.macro_cluster)]),
    );
    this.render();
    return summary;
  }

  setScrollState(state: ScrollState): void {
    const beatChanged = state.sceneIndex !== this.beat;
    const motionChanged = state.reducedMotion !== this.reducedMotion;
    this.beat = state.sceneIndex;
    this.sceneProgress = state.sceneProgress;
    this.reducedMotion = state.reducedMotion;
    this.canvas.style.visibility = this.beat === 5 ? "hidden" : "visible";
    this.gateControls.hidden = this.beat !== 3;
    this.stage.style.setProperty("--scene-progress", String(state.sceneProgress));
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

  private resize(): void {
    const bounds = this.stage.getBoundingClientRect();
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    this.canvasWidth = bounds.width;
    this.canvasHeight = bounds.height;
    this.canvas.width = Math.round(bounds.width * ratio);
    this.canvas.height = Math.round(bounds.height * ratio);
    this.context.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.renderSvg();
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
    const metrics = this.data?.coverage ?? [];
    this.targets = this.units.map((_, index) => {
      const lane = index % 2;
      const row = Math.floor(index / 2);
      const phase = (row * 37 + lane * 11) % 97;
      let x = lane === 0 ? width * 0.075 : width * 0.925;
      let y = height * (0.12 + ((row * 17) % 76) / 100);
      let hollow = row % 5 === 0 || row % 7 === 0;

      if (this.beat === 1) {
        const angle = (phase / 97) * Math.PI * 2;
        const radius = Math.min(width, height) * (0.12 + (row % 12) * 0.009);
        x = width * 0.5 + Math.cos(angle) * radius;
        y = height * 0.48 + Math.sin(angle) * radius * 0.72;
        hollow = row % 4 === 0;
      } else if (this.beat === 2 && metrics.length) {
        const band = row % metrics.length;
        const metric = metrics[band];
        const offset = (row % 8) * 9;
        x = width * (0.1 + ((row * 23) % 78) / 100);
        y = height * (0.19 + band * (0.67 / metrics.length)) + offset;
        hollow = row / 2 > (1 - metric.unknown_pct / 100) * this.units.length;
      } else if (this.beat === 3 && metrics.length) {
        const rowMetric = metrics[row % metrics.length];
        const cluster = this.assignments.get(rowMetric.subfield) ?? clusterFor(rowMetric.macro_cluster);
        x = cluster === "core_infrastructure"
          ? width * (0.54 + ((row * 19) % 38) / 100)
          : width * (0.08 + ((row * 19) % 38) / 100);
        y = height * (0.15 + ((row * 13) % 72) / 100);
        hollow = row % 4 === 0;
      } else if (this.beat === 4 && this.data?.pipeline.length) {
        const rowMetric = this.data.pipeline[row % this.data.pipeline.length];
        const first = rowMetric.p_first ?? 0;
        x = width * (0.16 + first * 0.7);
        y = height * (0.16 + (row % this.data.pipeline.length) * 0.055);
        hollow = row % 4 === 0;
      }

      return { x, y, hollow };
    });
  }

  private readonly drawFrame = (): void => {
    this.animationFrame = 0;
    const context = this.context;
    const width = this.canvasWidth;
    const height = this.canvasHeight;
    if (!width || !height) return;
    context.clearRect(0, 0, width, height);
    context.fillStyle = COLORS.paper;
    context.fillRect(0, 0, width, height);
    if (this.gate === "pronouns-only") {
      context.fillStyle = COLORS.muted;
      context.textAlign = "center";
      context.font = "12px IBM Plex Sans, sans-serif";
      context.fillText("Pronoun-source labels are not in this export.", width / 2, height / 2);
      return;
    }
    this.drawBeatBackdrop(context, width, height);

    let moving = false;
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
      this.drawUnit(context, unit.x, unit.y, target.hollow);
    });
    if (moving) this.requestDraw();
  };

  private drawBeatBackdrop(
    context: CanvasRenderingContext2D,
    width: number,
    height: number,
  ): void {
    if (this.beat === 2 && this.data?.coverage.length) {
      this.data.coverage.forEach((row, index) => {
        const y = height * (0.17 + index * (0.69 / this.data!.coverage.length));
        const barWidth = width * 0.78;
        const x = width * 0.11;
        const unknownWidth = barWidth * row.unknown_pct / 100;
        context.fillStyle = "rgba(235, 195, 144, 0.07)";
        context.fillRect(x, y, barWidth - unknownWidth, 10);
        if (this.showUnknown) {
          context.fillStyle = "rgba(106, 37, 103, 0.13)";
          context.fillRect(x + barWidth - unknownWidth, y, unknownWidth, 10);
          context.strokeStyle = "rgba(138, 58, 134, 0.5)";
          context.setLineDash([2, 4]);
          context.strokeRect(x + barWidth - unknownWidth, y, unknownWidth, 10);
          context.setLineDash([]);
        }
      });
    } else if (this.beat === 3) {
      context.strokeStyle = "rgba(235, 195, 144, 0.22)";
      context.setLineDash([5, 6]);
      context.beginPath();
      context.moveTo(width / 2, height * 0.08);
      context.lineTo(width / 2, height * 0.92);
      context.stroke();
      context.setLineDash([]);
    } else if (this.beat === 4) {
      context.strokeStyle = "rgba(235, 195, 144, 0.16)";
      context.beginPath();
      context.moveTo(width * 0.16, height * 0.14);
      context.lineTo(width * 0.16, height * 0.88);
      context.moveTo(width * 0.84, height * 0.14);
      context.lineTo(width * 0.84, height * 0.88);
      context.stroke();
    }
  }

  private drawUnit(context: CanvasRenderingContext2D, x: number, y: number, hollow: boolean): void {
    const size = 6.5;
    context.lineWidth = Math.max(0.7, Number(getComputedStyle(document.documentElement)
      .getPropertyValue("--k")) || 1);
    if (hollow) {
      context.strokeStyle = COLORS.mulberry;
      context.strokeRect(x - size / 2, y - size / 2, size, size);
    } else {
      context.fillStyle = (Math.round(x + y) % 3 === 0) ? COLORS.amber : COLORS.cream;
      context.fillRect(x - size / 2, y - size / 2, size, size);
    }
  }

  private renderSvg(): void {
    if (!this.svg || !this.data) return;
    this.svg.setAttribute("viewBox", "0 0 640 560");
    if (this.gate === "pronouns-only") {
      this.svg.innerHTML = `
        <title id="stage-title">Pronouns-only view unavailable</title>
        <desc id="stage-description">The exported dataset does not retain pronoun-source labels.</desc>
        <text x="320" y="270" fill="${COLORS.cream}" text-anchor="middle" font-size="16">
          Pronouns-only view unavailable
        </text>
        <text x="320" y="298" fill="${COLORS.muted}" text-anchor="middle" font-size="10">
          No pronoun-source labels are retained in this export.
        </text>`;
      this.svg.setAttribute("aria-labelledby", "stage-title stage-description");
      this.requestDraw();
      return;
    }
    this.svg.innerHTML = `
      <title id="stage-title">Story visualization, beat ${String(this.beat).padStart(2, "0")}</title>
      <desc id="stage-description">${escapeMarkup(this.descriptionForBeat())}</desc>
      <rect x="0" y="0" width="640" height="560" fill="transparent" pointer-events="none" />
      ${this.beat === 0 ? this.heroSvg() : ""}
      ${this.beat === 1 ? this.anatomySvg() : ""}
      ${this.beat === 2 ? this.coverageSvg() : ""}
      ${this.beat === 3 ? this.splitSvg() : ""}
      ${this.beat >= 4 ? this.pipelineSvg() : ""}
    `;
    this.svg.setAttribute("aria-labelledby", "stage-title stage-description");
  }

  private heroSvg(): string {
    return `
      <g fill="${COLORS.cream}" text-anchor="middle">
        <text x="320" y="228" font-size="12" letter-spacing="3">WHO GETS COUNTED?</text>
        <text x="320" y="270" font-size="25" font-weight="500">The burden of</text>
        <text x="320" y="302" font-size="25" font-weight="500">saving the world.</text>
      </g>
      <rect x="227" y="330" width="186" height="28" rx="2" fill="none"
        stroke="${COLORS.amber}" stroke-width="calc(var(--k) * 1px)" />
      <text x="320" y="349" fill="${COLORS.amber}" text-anchor="middle"
        font-size="10" letter-spacing="1.2">METHOD · VALIDATE · WITHHOLD</text>
      <text x="320" y="405" fill="${COLORS.muted}" text-anchor="middle" font-size="11">
        7 px units · hollow squares remain unknown
      </text>`;
  }

  private anatomySvg(): string {
    const layers = [
      "arXiv XML author records",
      "OpenAlex · ROR · country · academic age",
      "Explicit biography pronouns",
      `P ≥ ${this.gate === "0.90" ? "0.90" : "0.95"} confidence gate`,
      "Solid classification · hollow Unknown",
    ];
    const centerX = 184;
    const centerY = 252;
    const layerRows = layers.map((name, index) => {
      const y = 122 + index * 64;
      const x = 92 + index * 24;
      const accent = index === 4 ? COLORS.mulberry : index === 3 ? COLORS.amber : COLORS.cream;
      return `
        <g data-w="${(index * 0.12).toFixed(2)},${Math.min(1, 0.62 + index * 0.08).toFixed(2)}">
          <path d="M${centerX} ${centerY} L${x + 54} ${y + 10}" fill="none"
            stroke="${accent}" stroke-width="calc(var(--k) * 1px)" stroke-dasharray="3 5" />
          <path d="M${x} ${y + 10} l54 -18 l54 18 l-54 18 z"
            fill="${COLORS.paper}" stroke="${accent}"
            stroke-width="calc(var(--k) * 1px)" />
          <path d="M${x} ${y + 10} v8 l54 18 v-8 M${x + 108} ${y + 10} v8 l-54 18"
            fill="none" stroke="${accent}" stroke-width="calc(var(--k) * 1px)" opacity="0.72" />
          <path d="M${x + 116} ${y + 10} H330" fill="none" stroke="${accent}"
            stroke-width="calc(var(--k) * 1px)" />
          <text x="342" y="${y + 14}" fill="${COLORS.cream}" font-size="10">
            ${escapeMarkup(name)}
          </text>
        </g>`;
    }).join("");
    return `
      <text x="28" y="38" fill="${COLORS.amber}" font-size="10" letter-spacing="2">01 · ANATOMY</text>
      <rect x="166" y="234" width="36" height="36" fill="${COLORS.cream}" opacity="0.9" />
      <path d="M184 234 L222 207 L240 234" fill="none" stroke="${COLORS.cream}"
        stroke-width="calc(var(--k) * 1px)" />
      ${layerRows}
      <text x="320" y="504" fill="${COLORS.muted}" text-anchor="middle" font-size="10">
        Each layer is a check, not a claim about identity.
      </text>`;
  }

  private coverageSvg(): string {
    const rows = this.data!.coverage.slice(0, 10);
    const rowHeight = 37;
    const startY = 90;
    const barX = 202;
    const barWidth = 334;
    const bars = rows.map((row, index) => {
      const y = startY + index * rowHeight;
      const knownWidth = barWidth * (1 - row.unknown_pct / 100);
      const unknownWidth = barWidth - knownWidth;
      return `
        <g data-w="${(index * 0.08).toFixed(2)},${Math.min(1, 0.7 + index * 0.04).toFixed(2)}">
          <text x="28" y="${y + 13}" fill="${COLORS.cream}" font-size="10">
            ${escapeMarkup(shortLabel(row.subfield, 25))}
          </text>
          <rect x="${barX}" y="${y}" width="${barWidth}" height="15"
            fill="rgba(235,195,144,0.12)" />
          <rect x="${barX}" y="${y}" width="${knownWidth}" height="15" fill="${COLORS.cream}" />
          ${this.showUnknown ? `<rect x="${barX + knownWidth}" y="${y}" width="${unknownWidth}" height="15"
            fill="none" stroke="${COLORS.mulberry}" stroke-width="calc(var(--k) * 1px)"
            stroke-dasharray="2 3" />` : ""}
          <text x="548" y="${y + 12}" fill="${COLORS.muted}" font-size="9">
            ${this.showUnknown ? `${row.unknown_pct.toFixed(0)}% unknown` : `${(100 - row.unknown_pct).toFixed(0)}% known`}
          </text>
        </g>`;
    }).join("");
    return `
      <text x="28" y="38" fill="${COLORS.amber}" font-size="10" letter-spacing="2">02 · COVERAGE FOG</text>
      <text x="28" y="64" fill="${COLORS.cream}" font-size="12">
        ${this.showUnknown ? "Known labels beside the hollow Unknown share" : "Unknown coverage hidden"}
      </text>
      ${bars}
      <text x="28" y="510" fill="${COLORS.muted}" font-size="10">
        ${rows.length} subfields · hollow outlines preserve unclassified records
      </text>`;
  }

  private splitSvg(): string {
    const rows = this.data!.coverage;
    const left = rows.filter((row) => this.assignments.get(row.subfield) !== "core_infrastructure");
    const right = rows.filter((row) => this.assignments.get(row.subfield) === "core_infrastructure");
    const metrics = this.clusterMetrics();
    const leftPills = this.pillRows(left, 20, "left");
    const rightPills = this.pillRows(right, 340, "right");
    const papers = this.data!.papers.slice(0, 6).map((paper, index) => {
      const x = index < 3 ? 22 : 334;
      const y = 420 + (index % 3) * 22;
      return `
        <g class="paper-record" data-paper-index="${index}" tabindex="0" role="button"
          aria-label="Inspect public paper metadata ${escapeMarkup(paper.paper_id)}">
          <rect x="${x}" y="${y}" width="280" height="17" rx="1" fill="transparent"
            stroke="${COLORS.mulberry}" stroke-dasharray="3 3"
            stroke-width="calc(var(--k) * 1px)" />
          <text x="${x + 7}" y="${y + 12}" fill="${COLORS.muted}" font-size="8">
            ${escapeMarkup(paper.paper_id)} · ${escapeMarkup(shortLabel(paper.subfield, 19))}
          </text>
        </g>`;
    }).join("");
    return `
      <text x="28" y="30" fill="${COLORS.amber}" font-size="10" letter-spacing="2">03 · THE DIVIDER</text>
      <text x="28" y="54" fill="${COLORS.cream}" font-size="13">Where do you draw the line?</text>
      <line x1="320" y1="76" x2="320" y2="428" stroke="${COLORS.cream}"
        stroke-width="calc(var(--k) * 1px)" stroke-dasharray="4 5" opacity="0.72" />
      <text x="24" y="78" fill="${COLORS.cream}" font-size="10">APPLIED &amp; SOCIO-TECHNICAL</text>
      <text x="344" y="78" fill="${COLORS.amber}" font-size="10">CORE INFRASTRUCTURE</text>
      <text x="24" y="96" fill="${COLORS.muted}" font-size="9">
        Female among known · ${metrics.applied.toFixed(1)}%
      </text>
      <text x="344" y="96" fill="${COLORS.muted}" font-size="9">
        Female among known · ${metrics.core.toFixed(1)}%
      </text>
      ${leftPills}${rightPills}${papers}
      <text x="24" y="535" fill="${COLORS.muted}" font-size="9">
        Drag a subfield across the divider. Dashed records show public metadata only.
      </text>`;
  }

  private pillRows(rows: StoryCoverageRow[], x: number, side: "left" | "right"): string {
    const entries = rows.slice(0, 11);
    return entries.map((row, index) => {
      const y = 106 + index * 28;
      const assigned = this.assignments.get(row.subfield) ?? clusterFor(row.macro_cluster);
      const color = assigned === "core_infrastructure" ? COLORS.amber : COLORS.cream;
      return `
        <g class="subfield-pill" data-subfield="${escapeMarkup(row.subfield)}"
          data-side="${side}" data-cluster="${assigned}" tabindex="0" role="button"
          aria-label="Move ${escapeMarkup(label(row.subfield))} to the other research cluster">
          <rect x="${x}" y="${y}" width="276" height="25" rx="2" fill="rgba(34,20,49,0.92)"
            stroke="${color}" stroke-width="calc(var(--k) * 1px)" />
          <text x="${x + 8}" y="${y + 16}" fill="${COLORS.cream}" font-size="9">
            ${escapeMarkup(shortLabel(row.subfield, 28))}
          </text>
          <text x="${x + 265}" y="${y + 16}" fill="${color}" text-anchor="end" font-size="8">
            ${row.known_authors.toLocaleString()}
          </text>
        </g>`;
    }).join("");
  }

  private pipelineSvg(): string {
    const rows = this.data!.pipeline.filter((row) => row.p_first !== null && row.p_last !== null).slice(0, 10);
    const x0 = 228;
    const graphWidth = 306;
    const graphStartY = 98;
    const rowHeight = 37;
    const lines = rows.map((row, index) => {
      const y = graphStartY + index * rowHeight;
      const firstX = x0 + (row.p_first ?? 0) * graphWidth;
      const lastX = x0 + (row.p_last ?? 0) * graphWidth;
      const significantDropoff = (row.delta ?? 0) > 0 && (row.p_value ?? 1) < 0.05;
      const color = significantDropoff ? COLORS.amber : COLORS.cream;
      const bottleneck = (row.p_first ?? 1) < 0.15;
      return `
        <text x="24" y="${y + 4}" fill="${bottleneck ? COLORS.amber : COLORS.cream}" font-size="9">
          ${escapeMarkup(shortLabel(row.subfield, 28))}
        </text>
        <line x1="${firstX}" y1="${y}" x2="${lastX}" y2="${y}" stroke="${color}"
          stroke-width="calc(var(--k) * 1.5px)" opacity="0.78" />
        <circle cx="${firstX}" cy="${y}" r="4" fill="${COLORS.cream}" />
        <circle cx="${lastX}" cy="${y}" r="4" fill="${color}" />
        ${bottleneck ? `<path d="M${x0 - 8} ${y} l5 -4 v8 z" fill="${COLORS.amber}" />` : ""}
        <text x="548" y="${y + 4}" fill="${COLORS.muted}" font-size="8">
          ${((row.p_first ?? 0) * 100).toFixed(0)} → ${((row.p_last ?? 0) * 100).toFixed(0)}%
        </text>`;
    }).join("");
    return `
      <text x="28" y="38" fill="${COLORS.amber}" font-size="10" letter-spacing="2">04 · SENIORITY PIPELINE</text>
      <text x="${x0}" y="77" fill="${COLORS.cream}" font-size="9">FIRST AUTHOR</text>
      <text x="${x0 + graphWidth - 68}" y="77" fill="${COLORS.cream}" font-size="9">LAST AUTHOR</text>
      ${lines}
      <text x="28" y="510" fill="${COLORS.muted}" font-size="10">
        Amber marks significant first-to-last decreases or low first-author entry rates.
      </text>`;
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
    };
    this.svg.setPointerCapture(event.pointerId);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (!this.dragging) return;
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

  private readonly onPointerOver = (event: PointerEvent): void => {
    const record = (event.target as Element).closest<SVGGElement>(".paper-record");
    if (!record) return;
    this.showPaperTooltip(Number(record.dataset.paperIndex), event);
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const record = (event.target as Element).closest<SVGGElement>(".paper-record");
    if (record) this.positionTooltip(event);
  };

  private readonly onPointerOut = (event: PointerEvent): void => {
    const from = (event.target as Element).closest<SVGGElement>(".paper-record");
    const to = (event.relatedTarget as Element | null)?.closest?.(".paper-record");
    if (from && !to) this.tooltip.hidden = true;
  };

  private readonly onGateChange = (): void => {
    const value = this.gateControl.value as ConfidenceGate;
    const previousGate = this.gate;
    this.gate = value;
    if (value === "pronouns-only") {
      this.querySequence += 1;
      this.gateLoading = false;
      this.renderSvg();
      this.updateSummary();
      this.showGateMessage(
        "Pronouns-only results are unavailable: the exported author table does not retain pronoun-source labels.",
        true,
      );
      return;
    }
    this.tooltip.hidden = true;
    const sequence = ++this.querySequence;
    this.gateLoading = true;
    this.showGateMessage("Recalculating aggregate coverage…");
    this.updateSummary();
    void queryStoryCanvasData(Number(value) as 0.9 | 0.95).then((data) => {
      if (sequence !== this.querySequence) return;
      this.data = this.addPublishedPValues(data, Number(value) as 0.9 | 0.95);
      this.gateLoading = false;
      this.render();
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
    this.tooltip.classList.add("paper-tooltip--notice");
    if (persistent) return;
    window.setTimeout(() => {
      if (this.tooltip.textContent === message && this.gate !== "pronouns-only") {
        this.tooltip.hidden = true;
        this.tooltip.classList.remove("paper-tooltip--notice");
      }
    }, 2200);
  }

  private showPaperTooltip(index: number, event: PointerEvent): void {
    const paper = this.data?.papers[index];
    if (!paper) return;
    this.tooltip.innerHTML = `
      <strong>Public paper metadata</strong>
      <span>paper_id · ${escapeMarkup(paper.paper_id)}</span>
      <span>subfield · ${escapeMarkup(label(paper.subfield))}</span>
      <span>publication_year · ${paper.publication_year}</span>
      <span>country_code · ${escapeMarkup(paper.country_code)}</span>
      <span>subfield coverage · ${this.coverageText(paper.subfield)}</span>`;
    this.tooltip.classList.remove("paper-tooltip--notice");
    this.tooltip.hidden = false;
    this.positionTooltip(event);
  }

  private positionTooltip(event: PointerEvent): void {
    const bounds = this.tooltip.parentElement?.getBoundingClientRect();
    if (!bounds) throw new Error("Paper tooltip must remain inside the stage screen");
    this.tooltip.style.left = `${clamp(event.clientX - bounds.left + 12, 8, bounds.width - 236)}px`;
    this.tooltip.style.top = `${clamp(event.clientY - bounds.top + 12, 8, bounds.height - 132)}px`;
  }

  private coverageText(subfield: string): string {
    const row = this.data?.coverage.find((item) => item.subfield === subfield);
    return row
      ? `${(100 - row.unknown_pct).toFixed(1)}% classified · ${row.unknown_pct.toFixed(1)}% unknown`
      : "Not available";
  }

  private descriptionForBeat(): string {
    if (this.beat === 1) return "Five validation layers lead to a confidence gate and unknown output.";
    if (this.beat === 2) return "Known and unknown author classification coverage by subfield.";
    if (this.beat === 3) return "Interactive subfield assignments compare weighted representation across two research clusters.";
    if (this.beat >= 4) return "First-to-last author trajectories show representation changes by subfield.";
    return "Twin streams of solid and hollow squares frame the story title.";
  }

  private updateSummary(): void {
    if (!this.data) return;
    if (this.gate === "pronouns-only") {
      this.summary.textContent =
        `Story beat ${String(this.beat).padStart(2, "0")} of 04. ` +
        "Pronouns-only results are unavailable because the export does not retain pronoun-source labels. " +
        "No author-level inferred gender is shown in paper metadata.";
      return;
    }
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
      `Story beat ${String(this.beat).padStart(2, "0")} of 04. ` +
      `${known.toLocaleString()} classified and ${unknown.toLocaleString()} unknown author records. ` +
      `Applied and socio-technical subfields: ${metrics.applied.toFixed(1)}% female among known; ` +
      `core infrastructure: ${metrics.core.toFixed(1)}%. ${gateDescription} ` +
      `Paper hover details contain public metadata only, never individual inferred gender.`;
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
