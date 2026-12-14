export function initializeLegendAndDrawer(
  onUnknownCoverageChange: (visible: boolean) => void,
): () => void {
  const summary = document.querySelector<HTMLElement>("#canvasA11ySummary");
  if (summary && !summary.textContent?.trim()) {
    summary.textContent =
      "This research explorer presents aggregate author representation, unknown classification " +
      "coverage, and public paper metadata. Gender labels are uncertain research estimates, " +
      "not identity claims.";
  }

  onUnknownCoverageChange(true);
  return () => {};
}
