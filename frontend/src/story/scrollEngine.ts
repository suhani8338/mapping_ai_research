export interface ScrollState {
  progress: number;
  sceneIndex: number;
  explorerInView: boolean;
  sceneProgress: number;
  heroScroll: number;
  beat01Runway: number;
  beat01Exit: number;
  reducedMotion: boolean;
}

export type ScrollStateListener = (state: ScrollState) => void;

const clamp = (value: number, minimum = 0, maximum = 1): number =>
  Math.min(maximum, Math.max(minimum, value));

function smoothstep(value: number): number {
  const progress = clamp(value);
  return progress * progress * (3 - 2 * progress);
}

interface VisibilityWindow {
  start: number;
  end: number;
  fadeOutStart?: number;
  fadeOutEnd?: number;
}

function readWindow(element: HTMLElement): VisibilityWindow {
  const values = element.dataset.w?.split(",").map(Number);
  if (
    !values ||
    (values.length !== 2 && values.length !== 4) ||
    values.some((value, index) =>
      !Number.isFinite(value) || (index > 0 && value < values[index - 1]),
    )
  ) {
    return { start: 0, end: 1 };
  }
  const [start, end, fadeOutStart, fadeOutEnd] = values.map((value) => clamp(value));
  return { start, end, fadeOutStart, fadeOutEnd };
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
  const anatomyScene = scenes.find((scene) => scene.dataset.beat === "01");
  const explorer = document.querySelector<HTMLElement>("#explorer");
  const chapterLinks = Array.from(
    document.querySelectorAll<HTMLAnchorElement>(".chapter-track a[data-step]"),
  );
  let frame = 0;

  const updateSceneRunway = (): void => {
    if (!anatomyScene) return;
    if (window.innerWidth <= 720) {
      anatomyScene.style.minHeight = "";
      return;
    }
    anatomyScene.style.setProperty("--len", "2.1");
    const length = Number(anatomyScene.style.getPropertyValue("--len"));
    anatomyScene.style.minHeight = `${Math.round(window.innerHeight * length)}px`;
  };

  const updateChapterTrack = (activeStep: string): void => {
    for (const link of chapterLinks) {
      if (link.dataset.step === activeStep) {
        link.setAttribute("aria-current", "location");
      } else {
        link.removeAttribute("aria-current");
      }
    }
  };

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
    let containsViewportMiddle = false;

    scenes.forEach((scene, index) => {
      const bounds = scene.getBoundingClientRect();
      const localProgress = clamp((viewportMiddle - bounds.top) / bounds.height);
      const containsScene = bounds.top <= viewportMiddle && bounds.bottom >= viewportMiddle;
      const distance = containsScene
        ? 0
        : Math.min(Math.abs(bounds.top - viewportMiddle), Math.abs(bounds.bottom - viewportMiddle));
      if (containsScene) {
        containsViewportMiddle = true;
        nearestDistance = distance;
        sceneIndex = index;
        sceneProgress = localProgress;
      } else if (!containsViewportMiddle && distance < nearestDistance) {
        nearestDistance = distance;
        sceneIndex = index;
        sceneProgress = localProgress;
      }
      scene.style.setProperty("--scene-progress", String(localProgress));
    });

    const activeScene = scenes[sceneIndex];
    const activeBeat = activeScene.dataset.beat ?? String(sceneIndex).padStart(2, "0");
    stage.style.setProperty("--art-dim", "1");
    stage.dataset.activeBeat = activeBeat;
    if (progressIndicator) {
      progressIndicator.style.transform = `scaleY(${progress})`;
      progressIndicator.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
    }

    const explorerInView = Boolean(
      explorer && explorer.getBoundingClientRect().top < window.innerHeight * 0.48,
    );
    updateChapterTrack(explorerInView ? "06" : activeBeat);

    const heroScene = scenes[0];
    const heroBounds = heroScene.getBoundingClientRect();
    const heroScroll = clamp(-heroBounds.top / Math.max(1, heroBounds.height));
    const beat01Bounds = anatomyScene?.getBoundingClientRect();
    const viewportHeight = Math.max(1, window.innerHeight);
    const beat01Runway = beat01Bounds
      ? clamp(-beat01Bounds.top / Math.max(1, beat01Bounds.height - viewportHeight))
      : 0;
    const beat01Exit = beat01Bounds
      ? clamp((viewportHeight - beat01Bounds.bottom) / (viewportHeight * 0.45))
      : 1;

    listener({
      progress,
      sceneIndex,
      explorerInView,
      sceneProgress: motionPreference.matches ? 1 : sceneProgress,
      heroScroll: motionPreference.matches ? Number(sceneIndex >= 1) : heroScroll,
      beat01Runway: motionPreference.matches ? Number(sceneIndex >= 1) : beat01Runway,
      beat01Exit: motionPreference.matches ? Number(sceneIndex >= 2) : beat01Exit,
      reducedMotion: motionPreference.matches,
    });

    document.querySelectorAll<HTMLElement>("[data-w]").forEach((element) => {
      const scene = element.closest<HTMLElement>(".scene");
      const bounds = scene?.getBoundingClientRect();
      const localProgress = motionPreference.matches
        ? 1
        : bounds
          ? clamp((viewportMiddle - bounds.top) / bounds.height)
          : sceneProgress;
      const { start, end, fadeOutStart, fadeOutEnd } = readWindow(element);
      const entranceProgress = end === start
        ? Number(localProgress >= end)
        : smoothstep((localProgress - start) / (end - start));
      const exitProgress = fadeOutStart === undefined || fadeOutEnd === undefined
        ? 1
        : fadeOutStart === fadeOutEnd
          ? Number(localProgress < fadeOutEnd)
          : 1 - smoothstep((localProgress - fadeOutStart) / (fadeOutEnd - fadeOutStart));
      const windowProgress = motionPreference.matches ? 1 : entranceProgress * exitProgress;
      element.style.setProperty("--w", String(windowProgress));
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

  const handleResize = (): void => {
    updateSceneRunway();
    scheduleUpdate();
  };

  const resizeObserver = new ResizeObserver(() => {
    updateStrokeCompensation();
    scheduleUpdate();
  });
  resizeObserver.observe(stage);
  window.addEventListener("scroll", scheduleUpdate, { passive: true });
  window.addEventListener("resize", handleResize, { passive: true });
  motionPreference.addEventListener("change", scheduleUpdate);
  updateSceneRunway();
  updateStrokeCompensation();
  update();

  return () => {
    if (frame) window.cancelAnimationFrame(frame);
    resizeObserver.disconnect();
    window.removeEventListener("scroll", scheduleUpdate);
    window.removeEventListener("resize", handleResize);
    motionPreference.removeEventListener("change", scheduleUpdate);
  };
}
