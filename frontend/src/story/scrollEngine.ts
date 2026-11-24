export interface ScrollState {
  progress: number;
  sceneIndex: number;
  sceneProgress: number;
  reducedMotion: boolean;
}

export type ScrollStateListener = (state: ScrollState) => void;

const clamp = (value: number, minimum = 0, maximum = 1): number =>
  Math.min(maximum, Math.max(minimum, value));

function smoothstep(value: number): number {
  const progress = clamp(value);
  return progress * progress * (3 - 2 * progress);
}

function readWindow(element: HTMLElement): [number, number] {
  const values = element.dataset.w?.split(",").map(Number);
  if (!values || values.length !== 2 || values.some((value) => !Number.isFinite(value))) {
    return [0, 1];
  }
  const start = clamp(values[0]);
  return [start, Math.max(start, clamp(values[1]))];
}

export function initializeScrollEngine(
  listener: ScrollStateListener,
): () => void {
  const scenes = Array.from(document.querySelectorAll<HTMLElement>(".scene"));
  const stage = document.querySelector<HTMLElement>(".stage");
  const storySequence = document.querySelector<HTMLElement>(".story-sequence");
  if (!scenes.length || !stage || !storySequence) {
    throw new Error("Scroll engine requires a .story-sequence with .scene sections and a .stage");
  }

  const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
  const progressIndicator = document.querySelector<HTMLElement>("#scroll-progress");
  let frame = 0;

  const update = (): void => {
    frame = 0;
    const storyStart = storySequence.getBoundingClientRect().top + window.scrollY;
    const scrollableDistance = Math.max(1, storySequence.offsetHeight - window.innerHeight);
    const progress = clamp((window.scrollY - storyStart) / scrollableDistance);
    document.documentElement.style.setProperty("--p", String(progress));
    const viewportMiddle = window.innerHeight / 2;
    let sceneIndex = 0;
    let nearestDistance = Number.POSITIVE_INFINITY;
    let sceneProgress = 0;

    scenes.forEach((scene, index) => {
      const bounds = scene.getBoundingClientRect();
      const localProgress = clamp((viewportMiddle - bounds.top) / bounds.height);
      const distance = Math.abs(bounds.top + bounds.height / 2 - viewportMiddle);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        sceneIndex = index;
        sceneProgress = localProgress;
      }
      scene.style.setProperty("--scene-progress", String(localProgress));
    });

    const activeScene = scenes[sceneIndex];
    const artworkDim = Number(activeScene.dataset.dim ?? 0);
    const effectiveProgress = motionPreference.matches ? 1 : sceneProgress;
    stage.style.setProperty("--art-dim", String(1 - clamp(artworkDim) * effectiveProgress));
    stage.dataset.activeBeat = activeScene.dataset.beat ?? String(sceneIndex);
    if (progressIndicator) {
      progressIndicator.style.transform = `scaleY(${progress})`;
      progressIndicator.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
    }

    listener({
      progress,
      sceneIndex,
      sceneProgress: motionPreference.matches ? 1 : sceneProgress,
      reducedMotion: motionPreference.matches,
    });

    document.querySelectorAll<HTMLElement>("[data-w], [data-dim]").forEach((element) => {
      const scene = element.closest<HTMLElement>(".scene");
      const bounds = scene?.getBoundingClientRect();
      const localProgress = motionPreference.matches
        ? 1
        : bounds
          ? clamp((viewportMiddle - bounds.top) / bounds.height)
          : sceneProgress;
      const [start, end] = readWindow(element);
      const windowProgress = end === start
        ? Number(localProgress >= end)
        : smoothstep((localProgress - start) / (end - start));
      element.style.setProperty("--w", String(windowProgress));

      const dim = Number(element.dataset.dim);
      if (Number.isFinite(dim) && !element.classList.contains("scene")) {
        element.style.opacity = String(clamp(1 - clamp(dim) * windowProgress));
      }
    });
  };

  const scheduleUpdate = (): void => {
    if (frame) return;
    frame = window.requestAnimationFrame(update);
  };

  const updateStrokeCompensation = (): void => {
    const width = stage.getBoundingClientRect().width;
    const scale = width > 0 ? 640 / width : 1;
    document.documentElement.style.setProperty("--k", String(clamp(scale, 0.75, 2)));
  };

  const resizeObserver = new ResizeObserver(() => {
    updateStrokeCompensation();
    scheduleUpdate();
  });
  resizeObserver.observe(stage);
  window.addEventListener("scroll", scheduleUpdate, { passive: true });
  window.addEventListener("resize", scheduleUpdate, { passive: true });
  motionPreference.addEventListener("change", scheduleUpdate);
  updateStrokeCompensation();
  update();

  return () => {
    if (frame) window.cancelAnimationFrame(frame);
    resizeObserver.disconnect();
    window.removeEventListener("scroll", scheduleUpdate);
    window.removeEventListener("resize", scheduleUpdate);
    motionPreference.removeEventListener("change", scheduleUpdate);
  };
}
