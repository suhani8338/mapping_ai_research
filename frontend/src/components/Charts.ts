import { BarChart, LinesChart, ScatterChart } from "echarts/charts";
import {
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
} from "echarts/components";
import * as echarts from "echarts/core";
import type { ECharts } from "echarts/core";
import type { EChartsOption } from "echarts";
import { CanvasRenderer } from "echarts/renderers";
import type {
  CountryMetricRow,
  MetricRow,
  PipelineDropoffRow,
} from "../db/queries";

echarts.use([
  BarChart,
  LinesChart,
  ScatterChart,
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
  CanvasRenderer,
]);

function cssToken(name: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!value) throw new Error(`Missing CSS token "${name}"`);
  return value;
}

const FONT_FAMILY = cssToken("--font-sans");
const COLORS = {
  applied: cssToken("--chart-applied"),
  core: cssToken("--chart-infrastructure"),
  bridge: cssToken("--chart-bridge"),
  female: cssToken("--chart-female"),
  male: cssToken("--chart-male"),
  nonBinary: cssToken("--chart-nonbinary"),
  unknown: cssToken("--chart-unknown"),
  unknownBorder: cssToken("--chart-unknown-border"),
  text: cssToken("--chart-text"),
  muted: cssToken("--chart-muted"),
  grid: cssToken("--chart-grid"),
};

const CLUSTER_COLORS: Record<string, string> = {
  applied_socio_technical: COLORS.applied,
  core_infrastructure: COLORS.core,
  methodological_bridge: COLORS.bridge,
};

const FIG_AUBERGINE_THEME = "fig-aubergine";
echarts.registerTheme(FIG_AUBERGINE_THEME, {
  color: [COLORS.female, COLORS.core, COLORS.bridge, COLORS.unknownBorder],
  backgroundColor: cssToken("--chart-bg"),
  textStyle: { fontFamily: FONT_FAMILY, color: COLORS.text },
  axisLine: { lineStyle: { color: COLORS.grid } },
  splitLine: { lineStyle: { color: COLORS.grid } },
  legend: { textStyle: { color: COLORS.text } },
  tooltip: {
    backgroundColor: cssToken("--plum-raised"),
    borderColor: COLORS.unknownBorder,
    textStyle: { color: COLORS.text },
  },
});

function label(value: string): string {
  const acronyms: Record<string, string> = { ai: "AI", nlp: "NLP", edtech: "EdTech" };
  return value.split("_").map((word) =>
    acronyms[word] ?? `${word.charAt(0).toUpperCase()}${word.slice(1)}`,
  ).join(" ");
}

function formatPercent(value: number | null): string {
  return value === null ? "N/A" : `${(value * 100).toFixed(1)}%`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

export class Charts {
  private readonly instances = new Map<string, ECharts>();
  private readonly resizeObserver: ResizeObserver;
  private showUnknownCoverage = true;
  private lastMetrics: MetricRow[] | undefined;

  constructor() {
    this.resizeObserver = new ResizeObserver(() => this.resize());
    for (const id of ["subfield-chart", "dropoff-chart", "coverage-chart", "country-chart"]) {
      const element = document.getElementById(id);
      if (element) this.resizeObserver.observe(element);
    }
  }

  render(
    metrics: MetricRow[],
    dropoff: PipelineDropoffRow[],
    countries: CountryMetricRow[],
  ): void {
    this.lastMetrics = metrics;
    this.renderSegregationChart("subfield-chart", metrics);
    this.renderDumbbellDropoff("dropoff-chart", dropoff);
    this.renderCoverageChart("coverage-chart", metrics);
    this.renderCountryChart("country-chart", countries);
  }

  setUnknownCoverageVisible(visible: boolean): void {
    this.showUnknownCoverage = visible;
    if (this.lastMetrics) this.renderCoverageChart("coverage-chart", this.lastMetrics);
  }

  renderSegregationChart(containerId: string, data: MetricRow[]): void {
    const rows = [...data].sort((a, b) =>
      a.macro_cluster.localeCompare(b.macro_cluster) || a.subfield.localeCompare(b.subfield),
    );
    this.setHorizontalChartHeight(containerId, rows.length);
    if (rows.length === 0) {
      this.setOption(containerId, {}, "No subfield records match these filters.");
      return;
    }
    const subfields = rows.map((row) => row.subfield);
    const clusters = [...new Set(rows.map((row) => row.macro_cluster))];
    const options: EChartsOption = {
      color: clusters.map((cluster) => CLUSTER_COLORS[cluster] ?? COLORS.muted),
      grid: { top: 44, bottom: 28, left: 12, right: 20, containLabel: true },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        formatter: (items) => {
          const itemList = Array.isArray(items) ? items : [items];
          const index = Number(itemList[0]?.dataIndex ?? 0);
          const row = rows[index];
          if (!row) return "";
          return `<strong>${escapeHtml(label(row.subfield))}</strong><br/>` +
            `Macro-cluster: ${escapeHtml(label(row.macro_cluster))}<br/>` +
            `Female: ${row.female_pct.toFixed(1)}% of classified authors<br/>` +
            `Classified author count: ${row.known_authors.toLocaleString()}<br/>` +
            `Total authors: ${row.total_authors.toLocaleString()}`;
        },
      },
      legend: { top: 0, left: 0, textStyle: { color: COLORS.text } },
      xAxis: {
        type: "value",
        min: 0,
        max: 60,
        axisLabel: { formatter: "{value}%" },
        splitLine: { lineStyle: { color: COLORS.grid } },
      },
      yAxis: {
        type: "category",
        data: subfields.map(label),
        inverse: true,
        axisLabel: { color: COLORS.text, width: 170, overflow: "truncate" },
        axisTick: { show: false },
        axisLine: { show: false },
      },
      series: clusters.map((cluster) => ({
        name: label(cluster),
        type: "bar",
        barMaxWidth: 18,
        data: rows.map((row) => row.macro_cluster === cluster ? row.female_pct : null),
        itemStyle: { borderRadius: [0, 5, 5, 0] },
      })),
    };
    this.setOption(containerId, options, "No subfield records match these filters.");
  }

  renderDumbbellDropoff(containerId: string, data: PipelineDropoffRow[]): void {
    const rows = data.filter((row) => row.p_first !== null && row.p_last !== null);
    this.setHorizontalChartHeight(containerId, rows.length);
    if (rows.length === 0) {
      this.setOption(containerId, {}, "No first/last-author records match these filters.");
      return;
    }
    const subfields = rows.map((row) => row.subfield);
    const connectors = rows.map((row, index) => ({
      coords: [
        [row.p_first! * 100, index],
        [row.p_last! * 100, index],
      ],
    }));
    const options: EChartsOption = {
      grid: { top: 44, bottom: 28, left: 12, right: 20, containLabel: true },
      tooltip: {
        trigger: "item",
        formatter: (item) => {
          const itemParams = Array.isArray(item) ? item[0] : item;
          const row = rows[Number(itemParams?.dataIndex ?? 0)];
          if (!row) return "";
          return `<strong>${escapeHtml(label(row.subfield))}</strong><br/>` +
            `First author: ${formatPercent(row.p_first)} (n=${row.first_known_authors})<br/>` +
            `Last author: ${formatPercent(row.p_last)} (n=${row.last_known_authors})<br/>` +
            `First − last: ${row.delta === null ? "N/A" : `${(row.delta * 100).toFixed(1)} pp`}`;
        },
      },
      legend: { top: 0, left: 0, data: ["First author", "Last author"] },
      xAxis: {
        type: "value",
        min: 0,
        max: 100,
        axisLabel: { formatter: "{value}%" },
        splitLine: { lineStyle: { color: COLORS.grid } },
      },
      yAxis: {
        type: "category",
        data: subfields.map(label),
        inverse: true,
        axisLabel: { color: COLORS.text, width: 170, overflow: "truncate" },
        axisTick: { show: false },
        axisLine: { show: false },
      },
      series: [
        {
          type: "lines",
          coordinateSystem: "cartesian2d",
          data: connectors,
          polyline: false,
          symbol: ["none", "none"],
          symbolSize: 8,
          lineStyle: { color: "#acb6bd", width: 2, opacity: 0.8 },
          silent: true,
          tooltip: { show: false },
        },
        {
          name: "First author",
          type: "scatter",
          data: rows.map((row, index) => [row.p_first! * 100, index]),
          symbolSize: 10,
          itemStyle: { color: COLORS.female },
        },
        {
          name: "Last author",
          type: "scatter",
          data: rows.map((row, index) => [row.p_last! * 100, index]),
          symbolSize: 10,
          itemStyle: { color: COLORS.core },
        },
      ],
    };
    this.setOption(containerId, options, "No first/last-author records match these filters.");
  }

  renderCoverageChart(containerId: string, data: MetricRow[]): void {
    const rows = [...data].sort((a, b) => a.subfield.localeCompare(b.subfield));
    this.setHorizontalChartHeight(containerId, rows.length);
    if (rows.length === 0) {
      this.setOption(containerId, {}, "No coverage records match these filters.");
      return;
    }
    const unknownSeries = {
      name: "Unknown",
      type: "bar",
      stack: "coverage",
      data: rows.map((row) => row.unknown_pct),
      itemStyle: {
        color: COLORS.unknown,
        borderColor: COLORS.unknownBorder,
        borderType: "dashed",
        borderWidth: 1.5,
      },
    } as const;
    const options: EChartsOption = {
      grid: { top: 44, bottom: 28, left: 12, right: 20, containLabel: true },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        formatter: (items) => {
          const itemList = Array.isArray(items) ? items : [items];
          const index = Number(itemList[0]?.dataIndex ?? 0);
          const row = rows[index];
          if (!row) return "";
          return `<strong>${escapeHtml(label(row.subfield))}</strong><br/>` +
            itemList.map((item) => `${escapeHtml(String(item.seriesName))}: ` +
              `${Number(item.value).toFixed(1)}%`).join("<br/>") +
            `<br/>Total authors: ${row.total_authors.toLocaleString()}`;
        },
      },
      legend: { top: 0, left: 0 },
      xAxis: {
        type: "value",
        min: 0,
        max: 100,
        axisLabel: { formatter: "{value}%" },
        splitLine: { lineStyle: { color: COLORS.grid } },
      },
      yAxis: {
        type: "category",
        data: rows.map((row) => label(row.subfield)),
        inverse: true,
        axisLabel: { color: COLORS.text, width: 170, overflow: "truncate" },
        axisTick: { show: false },
        axisLine: { show: false },
      },
      series: [
        {
          name: "Female",
          type: "bar",
          stack: "coverage",
          data: rows.map((row) => row.female_total_pct),
          itemStyle: { color: COLORS.female },
        },
        {
          name: "Male",
          type: "bar",
          stack: "coverage",
          data: rows.map((row) => row.male_pct),
          itemStyle: { color: COLORS.male },
        },
        {
          name: "Non-binary",
          type: "bar",
          stack: "coverage",
          data: rows.map((row) => row.non_binary_pct),
          itemStyle: { color: COLORS.nonBinary },
        },
        ...(this.showUnknownCoverage ? [unknownSeries] : []),
      ],
    };
    this.setOption(containerId, options, "No coverage records match these filters.");
  }

  private renderCountryChart(containerId: string, data: CountryMetricRow[]): void {
    const rows = [...data].sort((a, b) => b.total_authors - a.total_authors).slice(0, 12);
    if (rows.length === 0) {
      this.setOption(containerId, {
        title: {
          text: "No verified country codes in this selection",
          left: "center",
          top: "middle",
          textStyle: { color: COLORS.muted, fontSize: 14, fontWeight: "normal" },
        },
      });
      return;
    }
    const options: EChartsOption = {
      grid: { top: 44, bottom: 28, left: 12, right: 20, containLabel: true },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        formatter: (items) => {
          const itemList = Array.isArray(items) ? items : [items];
          const index = Number(itemList[0]?.dataIndex ?? 0);
          const row = rows[index];
          return row
            ? `<strong>${escapeHtml(row.country_code)}</strong><br/>` +
              `Authors: ${row.total_authors.toLocaleString()}<br/>` +
              `Female among classified: ${row.female_pct.toFixed(1)}%<br/>` +
              `Classified: ${row.known_authors.toLocaleString()}`
            : "";
        },
      },
      xAxis: {
        type: "category",
        data: rows.map((row) => row.country_code),
        axisTick: { show: false },
        axisLine: { lineStyle: { color: COLORS.grid } },
      },
      yAxis: {
        type: "value",
        name: "Authors",
        splitLine: { lineStyle: { color: COLORS.grid } },
      },
      legend: { top: 0, left: 0 },
      series: [{
        name: "Authors",
        type: "bar",
        data: rows.map((row) => ({
          value: row.total_authors,
          itemStyle: { color: COLORS.core },
        })),
        barMaxWidth: 42,
        itemStyle: { borderRadius: [5, 5, 0, 0] },
      }],
    };
    this.setOption(containerId, options);
  }

  private setHorizontalChartHeight(containerId: string, rowCount: number): void {
    const element = document.getElementById(containerId);
    if (!element) throw new Error(`Missing chart container "${containerId}"`);
    element.style.height = `${Math.max(300, rowCount * 26 + 80)}px`;
  }

  private setOption(containerId: string, option: EChartsOption, emptyText?: string): void {
    const element = document.getElementById(containerId);
    if (!element) throw new Error(`Missing chart container "${containerId}"`);
    const chart = this.instances.get(containerId) ??
      echarts.init(element, FIG_AUBERGINE_THEME);
    this.instances.set(containerId, chart);
    chart.clear();
    if (emptyText && !option.series) {
      chart.setOption({
        backgroundColor: cssToken("--chart-bg"),
        textStyle: { fontFamily: FONT_FAMILY, color: COLORS.text },
        title: {
          text: emptyText,
          left: "center",
          top: "middle",
          textStyle: { color: COLORS.muted, fontSize: 14, fontWeight: "normal" },
        },
      });
    } else {
      chart.setOption({
        ...option,
        backgroundColor: cssToken("--chart-bg"),
        textStyle: { fontFamily: FONT_FAMILY, color: COLORS.text },
      });
    }
    chart.resize();
  }

  resize(): void {
    for (const chart of this.instances.values()) chart.resize();
  }
}
