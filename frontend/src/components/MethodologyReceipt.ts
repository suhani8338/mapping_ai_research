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
  private readonly gateValue: HTMLElement;
  private readonly latencyValue: HTMLElement;
  private readonly shareStatus: HTMLElement;

  constructor(
    private readonly container: HTMLElement,
    private readonly onError: (error: unknown) => void,
  ) {
    this.gateValue = document.createElement("dd");
    this.latencyValue = document.createElement("dd");
    this.shareStatus = document.createElement("span");
  }

  render(
    summary: StorySummary,
    queryLatencyMs: number | undefined,
    confidenceGate = "0.95",
  ): void {
    this.container.replaceChildren();
    const heading = document.createElement("div");
    heading.className = "receipt-heading";
    const h2 = document.createElement("h2");
    h2.id = "methodology-receipt-title";
    h2.textContent = "Methodology receipt";

    const share = document.createElement("button");
    share.className = "button button-secondary button-compact";
    share.type = "button";
    share.textContent = "Share view";
    share.addEventListener("click", () => {
      void this.copyShareLink();
    });
    heading.append(h2, share);

    const details = document.createElement("dl");
    details.className = "receipt-ledger";
    const gateRow = document.createElement("div");
    gateRow.className = "receipt-row";
    const gateLabel = document.createElement("dt");
    gateLabel.textContent = "Confidence gate";
    this.gateValue.textContent = `P ≥ ${confidenceGate}`;
    gateRow.append(gateLabel, this.gateValue);

    const coverageSummary =
      summary.corpusMeta.country_coverage_pct !== undefined &&
      summary.corpusMeta.age_coverage_pct !== undefined
        ? `${summary.corpusMeta.country_coverage_pct.toFixed(1)}% country · ${summary.corpusMeta.age_coverage_pct.toFixed(1)}% age`
        : "Measured per corpus";

    details.append(
      gateRow,
      receiptRow("Gender classifier", summary.corpusMeta.gender_engine ?? "nomquamgender"),
      receiptRow("Enrichment coverage", coverageSummary),
      receiptRow("Surname race profiling", "0"),
      receiptRow("Backend servers", "0"),
      receiptRow(
        "Parquet size",
        `${formatBytes(summary.corpusMeta.parquet_file_sizes.authors_enriched)} authors · ${formatBytes(summary.corpusMeta.parquet_file_sizes.papers)} papers`,
      ),
    );
    const latencyRow = document.createElement("div");
    latencyRow.className = "receipt-row receipt-row--latency";
    const latencyLabel = document.createElement("dt");
    latencyLabel.textContent = "Query latency";
    this.latencyValue.textContent = this.formatLatency(queryLatencyMs);
    latencyRow.append(latencyLabel, this.latencyValue);
    details.append(latencyRow);

    this.shareStatus.className = "receipt-share-status";
    this.shareStatus.setAttribute("role", "status");
    this.container.append(heading, details, this.shareStatus);
  }

  setConfidenceGate(confidenceGate: string): void {
    this.gateValue.textContent = `P ≥ ${confidenceGate}`;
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
