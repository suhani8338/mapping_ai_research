import type { StorySummary } from "../types/story";

function formatBytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function receiptRow(label: string, value: string): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "receipt-row";
  const name = document.createElement("dt");
  name.textContent = label;
  const result = document.createElement("dd");
  result.textContent = value;
  row.append(name, result);
  return row;
}

export class MethodologyReceipt {
  private readonly latencyValue: HTMLElement;
  private readonly shareStatus: HTMLElement;

  constructor(
    private readonly container: HTMLElement,
    private readonly onError: (error: unknown) => void,
  ) {
    this.latencyValue = document.createElement("dd");
    this.shareStatus = document.createElement("span");
  }

  render(summary: StorySummary, queryLatencyMs: number | undefined): void {
    this.container.replaceChildren();
    const heading = document.createElement("div");
    heading.className = "receipt-heading";
    const title = document.createElement("div");
    const eyebrow = document.createElement("p");
    eyebrow.className = "eyebrow";
    eyebrow.textContent = "METHOD NOTES · CLIENT-SIDE ANALYSIS";
    const h2 = document.createElement("h2");
    h2.id = "methodology-receipt-title";
    h2.textContent = "METHODOLOGY — THE RECEIPT";
    title.append(eyebrow, h2);

    const share = document.createElement("button");
    share.className = "button button-secondary";
    share.type = "button";
    share.textContent = "SHARE VIEW LINK";
    share.addEventListener("click", () => {
      void this.copyShareLink();
    });
    heading.append(title, share);

    const details = document.createElement("dl");
    details.className = "receipt-ledger";
    details.append(
      receiptRow("Corpus", `${summary.corpusMeta.total_papers.toLocaleString()} papers · ${summary.corpusMeta.total_authors.toLocaleString()} author records`),
      receiptRow("Classification gate", "P ≥ 0.95"),
      receiptRow("Surname-based race profiling", "0 · not performed"),
      receiptRow("Backend servers", "0 · browser-only processing"),
      receiptRow(
        "Parquet datasets",
        `Authors ${formatBytes(summary.corpusMeta.parquet_file_sizes.authors_enriched)} · Papers ${formatBytes(summary.corpusMeta.parquet_file_sizes.papers)}`,
      ),
    );
    const latencyRow = document.createElement("div");
    latencyRow.className = "receipt-row";
    const latencyLabel = document.createElement("dt");
    latencyLabel.textContent = "Latest filter-query batch";
    this.latencyValue.textContent = this.formatLatency(queryLatencyMs);
    latencyRow.append(latencyLabel, this.latencyValue);
    details.append(latencyRow);

    const footer = document.createElement("p");
    footer.className = "receipt-footnote";
    footer.textContent =
      "Gender labels are uncertain estimates, not identity claims. Public paper metadata only; no individual inferred gender is displayed.";
    this.shareStatus.className = "receipt-share-status";
    this.shareStatus.setAttribute("role", "status");
    this.container.append(heading, details, footer, this.shareStatus);
  }

  setQueryLatency(queryLatencyMs: number): void {
    this.latencyValue.textContent = this.formatLatency(queryLatencyMs);
  }

  private formatLatency(queryLatencyMs: number | undefined): string {
    if (queryLatencyMs === undefined) return "Measuring…";
    const target = queryLatencyMs < 25 ? " · under 25 ms" : "";
    return `${queryLatencyMs.toFixed(2)} ms${target}`;
  }

  private async copyShareLink(): Promise<void> {
    try {
      await navigator.clipboard.writeText(window.location.href);
      this.shareStatus.textContent = "View link copied.";
    } catch (error) {
      this.shareStatus.textContent = "Could not copy the view link.";
      this.onError(error);
    }
  }
}
