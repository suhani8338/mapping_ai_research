export function initializeLegendAndDrawer(
  onUnknownCoverageChange: (visible: boolean) => void,
): () => void {
  const toggle = document.querySelector<HTMLInputElement>("#show-unknown-coverage");
  const details = document.querySelector<HTMLDetailsElement>(".data-collection");
  const summary = document.querySelector<HTMLElement>("#canvasA11ySummary");
  if (!toggle || !details || !summary) {
    throw new Error("Legend requires the coverage toggle, data drawer, and canvas summary");
  }
  const dataCollectionSummary = details.querySelector("summary");
  const popover = details.querySelector<HTMLElement>(".data-collection__popover");
  if (!dataCollectionSummary || !popover) {
    throw new Error("Data collection drawer requires its toggle and popover");
  }

  const description =
    "This research explorer presents aggregate author representation, unknown classification " +
    "coverage, and public paper metadata. Gender labels are uncertain research estimates, " +
    "not identity claims.";
  if (!summary.textContent?.trim()) summary.textContent = description;
  popover.id = "data-collection-notes";
  dataCollectionSummary.setAttribute("aria-controls", popover.id);
  onUnknownCoverageChange(toggle.checked);

  const onToggle = (): void => onUnknownCoverageChange(toggle.checked);
  toggle.addEventListener("change", onToggle);

  return () => toggle.removeEventListener("change", onToggle);
}
