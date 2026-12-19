import type { ScrollState } from "./scrollEngine";
import type { ConfidenceGate } from "./unitCanvas";

interface SlabLayerSpec {
  index: string;
  variant: "cream" | "gate" | "unknown";
  faces: {
    front: string;
    right: string;
    back: string;
    left: string;
  };
  title: string;
  detail: string;
}

const AXIS_PITCH_DEG = -28;
const LOCKED_YAW_DEG = -45;
const HERO_SPIN_DEG_PER_SEC = 24;
const FLUSH_GAP_PX = 24;
const MIN_COMPRESS_GAP_PX = 14.5;
const COS_PITCH = Math.cos((Math.abs(AXIS_PITCH_DEG) * Math.PI) / 180);

const clamp = (value: number, min = 0, max = 1): number =>
  Math.min(max, Math.max(min, value));

function easeOutCubic(t: number): number {
  const x = clamp(t);
  return 1 - (1 - x) ** 3;
}

function easeInOutCubic(t: number): number {
  const x = clamp(t);
  return x < 0.5 ? 4 * x * x * x : 1 - ((-2 * x + 2) ** 3) / 2;
}

function nearestLockedYaw(currentYaw: number): number {
  const offset = LOCKED_YAW_DEG;
  const turns = Math.round((currentYaw - offset) / 360);
  return offset + turns * 360;
}

function buildLayers(gate: ConfidenceGate): SlabLayerSpec[] {
  const gateText = `P ≥ ${gate}`;
  return [
    {
      index: "01",
      variant: "cream",
      faces: { front: "ARXIV", right: "RECORDS", back: "XML", left: "AUTHORS" },
      title: "1. arXiv XML author records",
      detail: "Public authorship & submission dates",
    },
    {
      index: "02",
      variant: "cream",
      faces: { front: "OPENALEX", right: "COUNTRY", back: "ROR", left: "AGE" },
      title: "2. OpenAlex · ROR · country · academic age",
      detail: "Institutional affiliation & seniority",
    },
    {
      index: "03",
      variant: "cream",
      faces: { front: "PRONOUNS", right: "EXPLICIT", back: "BIO", left: "EVIDENCE" },
      title: "3. Explicit biography pronouns",
      detail: "Self-authored bio evidence when available",
    },
    {
      index: "04",
      variant: "gate",
      faces: { front: gateText, right: gateText, back: "GATE", left: "THRESHOLD" },
      title: `4. ${gateText} confidence gate`,
      detail: "Threshold separating classified estimates",
    },
    {
      index: "05",
      variant: "unknown",
      faces: { front: "UNKNOWN", right: "VISIBLE", back: "DASHED", left: "ESTIMATE" },
      title: "5. Solid estimate · dashed unknown",
      detail: "Unclassified records remain visible",
    },
  ];
}

export class ValidationCube {
  private readonly container: HTMLElement;
  private readonly rigEl: HTMLElement;
  private readonly tiltEl: HTMLElement;
  private readonly haloEl: HTMLElement;
  private readonly splitAxisEl: HTMLElement;
  private readonly pulseEl: HTMLElement;
  private readonly spineEl: HTMLElement;
  private readonly headingEl: HTMLElement;
  private readonly captionEl: HTMLElement;
  private readonly slabEls: HTMLElement[] = [];
  private readonly faceLabelEls: HTMLElement[] = [];
  private readonly calloutEls: HTMLElement[] = [];
  private readonly gateFaceTextEls: HTMLElement[] = [];
  private gateCalloutTitleEl: HTMLElement | null = null;
  private readonly resizeObserver: ResizeObserver;

  private stageWidth = 640;
  private stageHeight = 520;
  private gate: ConfidenceGate = "0.95";
  private reducedMotion = false;
  private active = true;

  // Scroll targets
  private sceneIndex = 0;
  private heroScroll = 0;
  private beat01Runway = 0;
  private beat01Exit = 0;
  private isCompactLayout = false;

  // Continuous physics state
  private currentGap = FLUSH_GAP_PX;
  private gapVelocity = 0;
  private currentRigX = 0;
  private currentScale = 1;
  private currentYaw = LOCKED_YAW_DEG;
  private currentFaceLabelOpacity = 0;
  private lastPhase: "hero" | "split" | "reunion" | "equilibrium" = "hero";
  private pulseTimer = 0;
  private rafId = 0;
  private lastTimestamp = 0;

  constructor(container: HTMLElement) {
    this.container = container;
    this.container.innerHTML = this.buildMarkup(buildLayers(this.gate));

    this.rigEl = this.requireElement(".vcube-rig");
    this.tiltEl = this.requireElement(".vcube-tilt");
    this.haloEl = this.requireElement(".vcube-halo");
    this.splitAxisEl = this.requireElement(".vcube-split-axis");
    this.pulseEl = this.requireElement(".vcube-pulse");
    this.spineEl = this.requireElement(".vcube-spine");
    this.headingEl = this.requireElement(".vcube-heading");
    this.captionEl = this.requireElement(".vcube-caption");

    this.slabEls = Array.from(this.container.querySelectorAll<HTMLElement>(".vcube-slab"));
    this.faceLabelEls = Array.from(this.container.querySelectorAll<HTMLElement>(".vcube-face-label"));
    this.calloutEls = Array.from(this.container.querySelectorAll<HTMLElement>(".vcube-callout"));
    this.gateFaceTextEls = Array.from(
      this.container.querySelectorAll<HTMLElement>('[data-gate-face-text="true"]'),
    );
    this.gateCalloutTitleEl = this.container.querySelector<HTMLElement>('[data-gate-callout-title="true"]');

    this.resizeObserver = new ResizeObserver(() => this.measure());
    this.resizeObserver.observe(this.container);
    this.measure();
    this.startLoop();
  }

  setScrollState(state: ScrollState): void {
    this.sceneIndex = state.sceneIndex;
    this.heroScroll = state.heroScroll;
    this.beat01Runway = state.beat01Runway;
    this.beat01Exit = state.beat01Exit;
    this.reducedMotion = state.reducedMotion;

    const visible = this.isCompactLayout
      ? this.sceneIndex <= 1
      : this.sceneIndex <= 1 || this.beat01Exit < 1;
    this.active = visible;
    this.container.hidden = !visible;

    if (visible && !this.rafId) {
      this.lastTimestamp = 0;
      this.startLoop();
    }
    if (this.reducedMotion && visible) {
      this.renderReducedMotion();
    }
  }

  setConfidenceGate(gate: ConfidenceGate): void {
    this.gate = gate;
    const gateText = `P ≥ ${gate}`;
    for (const el of this.gateFaceTextEls) {
      el.textContent = gateText;
    }
    if (this.gateCalloutTitleEl) {
      this.gateCalloutTitleEl.textContent = `4. ${gateText} confidence gate`;
    }
  }

  destroy(): void {
    if (this.rafId) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.pulseTimer) {
      window.clearTimeout(this.pulseTimer);
      this.pulseTimer = 0;
    }
    this.resizeObserver.disconnect();
  }

  private requireElement(selector: string): HTMLElement {
    const el = this.container.querySelector<HTMLElement>(selector);
    if (!el) throw new Error(`ValidationCube missing required element: ${selector}`);
    return el;
  }

  private measure(): void {
    const rect = this.container.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      this.stageWidth = rect.width;
      this.stageHeight = rect.height;
    }
    this.isCompactLayout = window.innerWidth <= 720;
    if (this.reducedMotion && this.active) {
      this.renderReducedMotion();
    }
  }

  private buildMarkup(layers: SlabLayerSpec[]): string {
    const slabsMarkup = layers
      .map((layer, index) => {
        const isGate = layer.variant === "gate";
        const face = (
          side: "front" | "back" | "right" | "left",
          text: string,
        ): string => {
          const dynamicAttr = isGate && (side === "front" || side === "right")
            ? ' data-gate-face-text="true"'
            : "";
          return `
            <div class="vcube-face vcube-face--${side}">
              <span class="vcube-face-label">
                <span class="vcube-face-idx">${layer.index}</span>
                <span class="vcube-face-tag"${dynamicAttr}>${text}</span>
              </span>
            </div>`;
        };
        return `
          <div class="vcube-slab vcube-slab--${layer.variant} vcube-slab--${index + 1}">
            <div class="vcube-face vcube-face--top"></div>
            <div class="vcube-face vcube-face--bottom"></div>
            ${face("front", layer.faces.front)}
            ${face("back", layer.faces.back)}
            ${face("right", layer.faces.right)}
            ${face("left", layer.faces.left)}
          </div>`;
      })
      .join("");

    const calloutsMarkup = layers
      .map((layer, index) => {
        const titleAttr = layer.variant === "gate" ? ' data-gate-callout-title="true"' : "";
        return `
          <li class="vcube-callout vcube-callout--${layer.variant} vcube-callout--${index + 1}">
            <span class="vcube-callout__stem" aria-hidden="true"></span>
            <span class="vcube-callout__text">
              <span class="vcube-callout__title"${titleAttr}>${layer.title}</span>
              <span class="vcube-callout__detail">${layer.detail}</span>
            </span>
          </li>`;
      })
      .join("");

    return `
      <p class="vcube-heading">Five verification checks before a label is assigned</p>
      <div class="vcube-halo" aria-hidden="true"></div>
      <div class="vcube-split-axis" aria-hidden="true"></div>
      <div class="vcube-pulse" aria-hidden="true"></div>
      <div class="vcube-spine" aria-hidden="true"></div>
      <div class="vcube-scene" aria-hidden="true">
        <div class="vcube-rig">
          <div class="vcube-tilt">
            ${slabsMarkup}
          </div>
        </div>
      </div>
      <ol class="vcube-callouts" aria-label="Five validation layers">
        ${calloutsMarkup}
      </ol>
      <p class="vcube-caption">Each layer is a statistical check, not a claim about personal identity.</p>
    `;
  }

  private startLoop(): void {
    const tick = (timestamp: number): void => {
      if (!this.active) {
        this.rafId = 0;
        return;
      }
      if (this.reducedMotion) {
        this.renderReducedMotion();
        this.rafId = 0;
        return;
      }
      const dt = this.lastTimestamp
        ? Math.min(0.05, Math.max(0.001, (timestamp - this.lastTimestamp) / 1000))
        : 1 / 60;
      this.lastTimestamp = timestamp;
      this.stepPhysics(dt);
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  private computeLayoutTargets(): {
    heroScale: number;
    equilibriumScale: number;
    equilibriumRigX: number;
    equilibriumGap: number;
    offPageGap: number;
  } {
    const w = this.stageWidth;
    const h = this.stageHeight;
    const heroScale = clamp(Math.min(w / 340, h / 340), 0.92, 1.55);
    const equilibriumScale = clamp(Math.min(w / 620, h / 480), 0.56, 0.92);
    const equilibriumRigX = -Math.min(w * 0.30, Math.max(118, w * 0.27));
    const usableHalfHeight = Math.max(120, (h - 148) / 2);
    const equilibriumGap = clamp(
      usableHalfHeight / (2 * equilibriumScale * COS_PITCH),
      64,
      104,
    );
    // Guarantee even the inner outer-pair (k = ±1) clears the full viewport height
    const viewportHalf = Math.max(window.innerHeight, h) * 0.66;
    const offPageGap = Math.max(460, viewportHalf / (heroScale * COS_PITCH));
    return { heroScale, equilibriumScale, equilibriumRigX, equilibriumGap, offPageGap };
  }

  private stepPhysics(dt: number): void {
    const { heroScale, equilibriumScale, equilibriumRigX, equilibriumGap, offPageGap } =
      this.computeLayoutTargets();

    // On mobile stacked layout, stay calmly in Beat 01 equilibrium so the diagram is always legible
    if (this.isCompactLayout) {
      this.currentGap = equilibriumGap;
      this.gapVelocity = 0;
      this.currentScale = equilibriumScale;
      this.currentRigX = equilibriumRigX;
      this.currentYaw = LOCKED_YAW_DEG;
      this.currentFaceLabelOpacity = 1;
      this.applyVisuals(1, 0, 0, 1);
      return;
    }

    // Determine active choreography phase from monotonic scroll landmarks
    let phase: "hero" | "split" | "reunion" | "equilibrium";
    if (this.heroScroll <= 0.06 && this.beat01Runway === 0) {
      phase = "hero";
    } else if (this.heroScroll < 0.68 && this.beat01Runway === 0) {
      phase = "split";
    } else if (this.beat01Runway < 0.20) {
      phase = "reunion";
    } else {
      phase = "equilibrium";
    }

    let targetGap = FLUSH_GAP_PX;
    let targetScale = heroScale;
    let targetRigX = 0;
    let targetFaceLabelOpacity = 0;
    let stiffness = 180;
    let damping = 24;
    let equilibriumProgress = 0;
    let haloOpacity = 0;
    let splitAxisOpacity = 0;

    if (phase === "hero") {
      targetGap = FLUSH_GAP_PX;
      targetScale = heroScale;
      targetRigX = 0;
      targetFaceLabelOpacity = 0;
      stiffness = 190;
      damping = 24;
      haloOpacity = 1;
      this.currentYaw += HERO_SPIN_DEG_PER_SEC * dt;
    } else if (phase === "split") {
      // Fast whip outward along the single locked axis so layers exit the viewport
      const splitT = clamp((this.heroScroll - 0.06) / 0.34, 0, 1);
      targetGap = FLUSH_GAP_PX + (offPageGap - FLUSH_GAP_PX) * easeOutCubic(splitT);
      targetScale = heroScale * 0.96;
      targetRigX = 0;
      targetFaceLabelOpacity = 0;
      stiffness = 300;
      damping = 30;
      haloOpacity = clamp(1 - splitT * 2.4, 0, 1);
      splitAxisOpacity = clamp(splitT * 1.35, 0, 0.85);

      const lockYaw = nearestLockedYaw(this.currentYaw);
      const yawLerp = 1 - Math.exp(-10 * dt);
      this.currentYaw += (lockYaw - this.currentYaw) * yawLerp;
    } else if (phase === "reunion") {
      // Underdamped spring slams layers back together along the identical single axis
      targetGap = FLUSH_GAP_PX;
      targetScale = heroScale * 0.94;
      targetRigX = 0;
      targetFaceLabelOpacity = 1;
      stiffness = 220;
      damping = 13.5;
      splitAxisOpacity = clamp((this.currentGap - 45) / 220, 0, 0.7);

      const lockYaw = nearestLockedYaw(this.currentYaw);
      const yawLerp = 1 - Math.exp(-14 * dt);
      this.currentYaw += (lockYaw - this.currentYaw) * yawLerp;

      if (this.lastPhase === "split") {
        // Kick inward velocity so the reunion feels crisp even on slow scroll crossings
        this.gapVelocity = Math.min(this.gapVelocity, -680);
      }
    } else {
      // Phase 4: Calm equilibrium space-out with aligned 5 validation callouts
      equilibriumProgress = easeInOutCubic(clamp((this.beat01Runway - 0.20) / 0.56, 0, 1));
      targetGap = FLUSH_GAP_PX + (equilibriumGap - FLUSH_GAP_PX) * equilibriumProgress;
      targetScale =
        heroScale * 0.94 + (equilibriumScale - heroScale * 0.94) * equilibriumProgress;
      targetRigX = equilibriumRigX * equilibriumProgress;
      targetFaceLabelOpacity = 1;
      stiffness = 130;
      damping = 22.8;

      const lockYaw = nearestLockedYaw(this.currentYaw);
      const yawLerp = 1 - Math.exp(-14 * dt);
      this.currentYaw += (lockYaw - this.currentYaw) * yawLerp;
    }

    // Integrate damped harmonic oscillator for single-axis gap spacing
    const previousGap = this.currentGap;
    const force = (targetGap - this.currentGap) * stiffness;
    this.gapVelocity += (force - this.gapVelocity * damping) * dt;
    this.currentGap += this.gapVelocity * dt;

    if (this.currentGap < MIN_COMPRESS_GAP_PX) {
      this.currentGap = MIN_COMPRESS_GAP_PX;
      if (this.gapVelocity < 0) {
        this.gapVelocity = -this.gapVelocity * 0.38;
      }
    }

    // Trigger subtle Burnt Fig impact ring when layers slam back together in Beat 01
    if (phase === "reunion" && previousGap > 42 && this.currentGap <= 42) {
      this.triggerReunionPulse();
    }

    // Smoothly track rig horizontal glide, scale, and 4-sided face label reveal
    const smoothRate = 1 - Math.exp(-11 * dt);
    this.currentRigX += (targetRigX - this.currentRigX) * smoothRate;
    this.currentScale += (targetScale - this.currentScale) * smoothRate;
    const labelRate = 1 - Math.exp(-(targetFaceLabelOpacity > this.currentFaceLabelOpacity ? 7 : 12) * dt);
    this.currentFaceLabelOpacity += (targetFaceLabelOpacity - this.currentFaceLabelOpacity) * labelRate;

    this.lastPhase = phase;

    const stageOpacity = clamp(1 - this.beat01Exit * 1.4, 0, 1);
    this.applyVisuals(equilibriumProgress, haloOpacity, splitAxisOpacity, stageOpacity);
  }

  private renderReducedMotion(): void {
    const { heroScale, equilibriumScale, equilibriumRigX, equilibriumGap } =
      this.computeLayoutTargets();
    const inBeat01 = this.sceneIndex >= 1 || this.isCompactLayout;
    this.currentYaw = LOCKED_YAW_DEG;
    this.gapVelocity = 0;
    if (inBeat01) {
      this.currentGap = equilibriumGap;
      this.currentScale = equilibriumScale;
      this.currentRigX = equilibriumRigX;
      this.currentFaceLabelOpacity = 1;
      this.applyVisuals(1, 0, 0, 1);
    } else {
      this.currentGap = FLUSH_GAP_PX;
      this.currentScale = heroScale;
      this.currentRigX = 0;
      this.currentFaceLabelOpacity = 0;
      this.applyVisuals(0, 1, 0, 1);
    }
  }

  private triggerReunionPulse(): void {
    this.pulseEl.classList.remove("vcube-pulse--active");
    // Force restart of the one-shot pulse animation
    void this.pulseEl.offsetWidth;
    this.pulseEl.classList.add("vcube-pulse--active");
    if (this.pulseTimer) window.clearTimeout(this.pulseTimer);
    this.pulseTimer = window.setTimeout(() => {
      this.pulseEl.classList.remove("vcube-pulse--active");
      this.pulseTimer = 0;
    }, 650);
  }

  private applyVisuals(
    equilibriumProgress: number,
    haloOpacity: number,
    splitAxisOpacity: number,
    stageOpacity: number,
  ): void {
    this.container.style.opacity = stageOpacity.toFixed(3);

    this.rigEl.style.transform =
      `translate3d(${this.currentRigX.toFixed(2)}px, 0px, 0px) scale(${this.currentScale.toFixed(4)})`;
    // Locked pitch axis (-28deg) is identical across Hero, Split, Reunion, and Equilibrium
    this.tiltEl.style.transform =
      `rotateX(${AXIS_PITCH_DEG}deg) rotateY(${this.currentYaw.toFixed(2)}deg)`;

    const centerY = this.stageHeight / 2;
    const centerX = this.stageWidth / 2;
    const slabHalfDiamond = 85 * this.currentScale;
    const calloutLeft = Math.min(
      this.stageWidth - 220,
      Math.max(120, centerX + this.currentRigX + slabHalfDiamond + 14),
    );

    this.slabEls.forEach((slab, index) => {
      const k = index - 2;
      const y = k * this.currentGap;
      slab.style.transform = `translate3d(0px, ${y.toFixed(2)}px, 0px)`;
    });

    const faceOpacityStr = this.currentFaceLabelOpacity.toFixed(3);
    for (const label of this.faceLabelEls) {
      label.style.opacity = faceOpacityStr;
    }

    this.haloEl.style.opacity = haloOpacity.toFixed(3);
    this.splitAxisEl.style.opacity = splitAxisOpacity.toFixed(3);
    this.splitAxisEl.style.transform = `translateX(${this.currentRigX.toFixed(2)}px)`;

    const spineOpacity = clamp((equilibriumProgress - 0.35) / 0.45, 0, 0.55);
    const topSlabScreenY = centerY - 2 * this.currentGap * this.currentScale * COS_PITCH;
    const bottomSlabScreenY = centerY + 2 * this.currentGap * this.currentScale * COS_PITCH;
    this.spineEl.style.opacity = spineOpacity.toFixed(3);
    this.spineEl.style.left = `${(centerX + this.currentRigX).toFixed(1)}px`;
    this.spineEl.style.top = `${Math.max(40, topSlabScreenY).toFixed(1)}px`;
    this.spineEl.style.height = `${Math.max(0, bottomSlabScreenY - topSlabScreenY).toFixed(1)}px`;

    const chromeOpacity = clamp((equilibriumProgress - 0.28) / 0.4, 0, 1);
    this.headingEl.style.opacity = chromeOpacity.toFixed(3);
    this.captionEl.style.opacity = chromeOpacity.toFixed(3);

    this.calloutEls.forEach((callout, index) => {
      const k = index - 2;
      const screenY = centerY + k * this.currentGap * this.currentScale * COS_PITCH;
      const start = 0.22 + index * 0.11;
      const end = start + 0.26;
      const opacity = clamp((equilibriumProgress - start) / (end - start), 0, 1);
      const slideX = (1 - opacity) * 14;
      callout.style.top = `${screenY.toFixed(1)}px`;
      callout.style.left = `${calloutLeft.toFixed(1)}px`;
      callout.style.opacity = opacity.toFixed(3);
      callout.style.transform = `translate3d(${slideX.toFixed(1)}px, -50%, 0)`;
    });
  }
}
