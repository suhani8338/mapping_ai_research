import { TabulatorFull as Tabulator } from "tabulator-tables";
import type { PaperBrowserRow } from "../db/queries";
import { formatCountryName, formatSubfield } from "../utils/formatters";

export class DataTable {
  private readonly table: Tabulator;
  private allRows: PaperBrowserRow[] = [];
  private searchQuery = "";

  constructor(
    selector: string,
    onExport: () => Promise<void>,
    onError: (error: unknown) => void,
  ) {
    const tableElement = document.querySelector<HTMLElement>(selector);
    const exportButton = document.querySelector<HTMLButtonElement>("#download-csv");
    const searchInput = document.querySelector<HTMLInputElement>("#paper-search-input");
    if (!tableElement || !exportButton) {
      throw new Error("Missing paper table or CSV export button");
    }

    this.table = new Tabulator(tableElement, {
      height: 560,
      layout: "fitColumns",
      data: [],
      placeholder: "No papers match these filters.",
      pagination: true,
      paginationMode: "local",
      paginationSize: 50,
      paginationSizeSelector: false,
      movableColumns: true,
      columns: [
        { title: "Paper ID", field: "paper_id", width: 120 },
        {
          title: "Paper title",
          field: "paper_title",
          minWidth: 300,
          formatter: (cell) => {
            const row = cell.getData() as PaperBrowserRow;
            const span = document.createElement("span");
            span.textContent = row.paper_title;
            span.title = row.paper_title;
            return span;
          },
        },
        {
          title: "Subfield",
          field: "subfield",
          minWidth: 200,
          formatter: (cell) => {
            const row = cell.getData() as PaperBrowserRow;
            return formatSubfield(row.subfield);
          },
        },
        { title: "Year", field: "publication_year", width: 84, hozAlign: "right" },
        {
          title: "Country",
          field: "country_code",
          width: 145,
          formatter: (cell) => {
            const row = cell.getData() as PaperBrowserRow;
            const formatted = formatCountryName(row.country_code);
            const span = document.createElement("span");
            span.textContent = formatted;
            if (formatted === "Unknown") span.className = "cell-muted";
            return span;
          },
        },
        {
          title: "arXiv",
          field: "arxiv_url",
          width: 96,
          hozAlign: "right",
          formatter: (cell) => {
            const row = cell.getData() as PaperBrowserRow;
            const link = document.createElement("a");
            link.href = row.arxiv_url;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.textContent = "Open ↗";
            link.setAttribute("aria-label", `Open ${row.paper_title} on arXiv (opens in new tab)`);
            return link;
          },
        },
      ],
    });

    searchInput?.addEventListener("input", () => {
      this.searchQuery = searchInput.value.trim().toLowerCase();
      void this.applySearch();
    });

    exportButton.addEventListener("click", async () => {
      exportButton.disabled = true;
      try {
        await onExport();
      } catch (error) {
        onError(error);
      } finally {
        exportButton.disabled = false;
      }
    });
  }

  async setData(rows: PaperBrowserRow[]): Promise<void> {
    this.allRows = rows;
    await this.applySearch();
  }

  private async applySearch(): Promise<void> {
    if (!this.searchQuery) {
      await this.table.setData(this.allRows);
      return;
    }
    const query = this.searchQuery;
    const filtered = this.allRows.filter((row) =>
      row.paper_title.toLowerCase().includes(query) ||
      row.paper_id.toLowerCase().includes(query) ||
      formatSubfield(row.subfield).toLowerCase().includes(query) ||
      formatCountryName(row.country_code).toLowerCase().includes(query),
    );
    await this.table.setData(filtered);
  }

  redraw(): void {
    this.table.redraw(true);
  }
}
