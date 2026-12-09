export function initializeLegendAndDrawer(
  onUnknownCoverageChange: (visible: boolean) => void,
): () => void {
  const toggles = [
    document.querySelector<HTMLInputElement>("#show-unknown-coverage"),
    document.querySelector<HTMLInputElement>("#story-show-unknown"),
    document.querySelector<HTMLInputElement>("#explorer-show-unknown"),
  ].filter((el): el is HTMLInputElement => el !== null);
  const details = document.querySelector<HTMLDetailsElement>(".data-collection");
  const summary = document.querySelector<HTMLElement>("#canvasA11ySummary");
  if (!toggles.length || !details || !summary) {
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

  const initialVisible = toggles[0].checked;
  for (const input of toggles) input.checked = initialVisible;
  onUnknownCoverageChange(initialVisible);

  const handlers = toggles.map((input) => {
    const handler = (): void => {
      const checked = input.checked;
      for (const other of toggles) other.checked = checked;
      onUnknownCoverageChange(checked);
    };
    input.addEventListener("change", handler);
    return () => input.removeEventListener("change", handler);
  });

  const onDocumentClick = (event: MouseEvent): void => {
    if (details.open && !details.contains(event.target as Node)) {
      details.open = false;
    }
  };
  document.addEventListener("click", onDocumentClick);

  return () => {
    for (const cleanup of handlers) cleanup();
    document.removeEventListener("click", onDocumentClick);
  };
}
