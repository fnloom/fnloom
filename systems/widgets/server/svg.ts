/**
 * A widget's result drawn as an SVG picture on the server, for exports (the artifacts system freezes a widget into a
 * PDF, Word file or HTML page this way): its first chart visual built by the same family builders the client draws
 * with, in its look (`ChartOptions`: colours, legend, value axis, value labels), rendered by ECharts' server-side SVG
 * renderer in a light palette on white, or in the colours of what it goes on (`ChartGround`) with nothing behind it,
 * without animation. A widget whose visuals are only the table is drawn as a plain table
 * picture of its first rows.
 */
import { init } from 'echarts/core';
import type { Json, ResultTable } from '@fnloom/core';
import type { VisualPalette } from '@fnloom/sdk';
import { isChartFamily } from '../shared/charts.ts';
import type { WidgetResult } from '../shared/spec.ts';
import { chartTheme } from '../client/charts/echarts-setup.ts';
import { drawChart } from '../client/charts/chart-options.ts';
import { CHART_COLOURS, chartColoursOn, isDark, type ChartGround } from '../shared/chart-options.ts';

/** The light palette exports are drawn in (the app's light theme). */
export const EXPORT_PALETTE: VisualPalette = {
  series: [...CHART_COLOURS],
  text: '#1d1f24', muted: '#5b5f69', grid: '#e2e3e7', surface: '#ffffff', up: '#25875a', down: '#c8414a', font: 'Inter, sans-serif', dark: false,
};

/** The palette of a drawing: the light one, or one that reads on its ground. */
function paletteOn(ground: ChartGround | undefined): VisualPalette {
  if (ground === undefined) { return EXPORT_PALETTE; }
  return { ...EXPORT_PALETTE, series: chartColoursOn(ground.background), text: ground.text, muted: ground.muted, grid: ground.grid, surface: ground.background, dark: isDark(ground.background) };
}

/** A drawn picture, or why there is none. */
export type WidgetPicture = { readonly svg: string; readonly width: number; readonly height: number } | { readonly problem: string };

/** XML-escaped text. */
function esc(text: string): string {
  return text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] ?? char);
}

/** A cell as words. */
function cellText(value: Json | undefined): string {
  if (value === null || value === undefined) { return ''; }
  if (typeof value === 'object') { return JSON.stringify(value); }
  return String(value);
}

/** The first rows of a table as an SVG picture. */
export function tableSvg(table: ResultTable, width: number, maxRows = 15, ground?: ChartGround): { svg: string; width: number; height: number } {
  const palette = paletteOn(ground);
  const columns = table.columns.filter((column) => column.ref === undefined || column.name !== 'id').slice(0, 8);
  const rows = table.rows.slice(0, maxRows);
  const rowHeight = 24;
  const height = rowHeight * (rows.length + 1) + (table.rows.length > maxRows || table.truncated ? rowHeight : 0) + 2;
  const colWidth = width / Math.max(columns.length, 1);
  const clip = (text: string) => (text.length * 6.5 > colWidth - 12 ? `${text.slice(0, Math.max(1, Math.floor((colWidth - 12) / 6.5) - 1))}…` : text);
  const cells: string[] = [];
  columns.forEach((column, index) => {
    cells.push(`<text x="${String(index * colWidth + 6)}" y="16" font-weight="600">${esc(clip(column.label ?? column.name))}</text>`);
  });
  rows.forEach((row, rowIndex) => {
    const y = (rowIndex + 1) * rowHeight;
    cells.push(`<line x1="0" x2="${String(width)}" y1="${String(y)}" y2="${String(y)}" stroke="${palette.grid}"/>`);
    columns.forEach((column, index) => {
      const at = table.columns.indexOf(column);
      cells.push(`<text x="${String(index * colWidth + 6)}" y="${String(y + 16)}">${esc(clip(cellText(row[at])))}</text>`);
    });
  });
  if (table.rows.length > maxRows || table.truncated) {
    cells.push(`<text x="6" y="${String((rows.length + 1) * rowHeight + 16)}" fill="${palette.muted}">…and more rows</text>`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}" viewBox="0 0 ${String(width)} ${String(height)}" font-family="Inter, sans-serif" font-size="12" fill="${palette.text}">${ground === undefined ? '<rect width="100%" height="100%" fill="#ffffff"/>' : ''}${cells.join('')}</svg>`;
  return { svg, width, height };
}

/** A widget's result as an SVG picture: its first chart, else its table. */
export function widgetSvg(result: WidgetResult, size: { width: number; height: number }, ground?: ChartGround): WidgetPicture {
  const chart = result.visuals.find((visual) => isChartFamily(visual.visual));
  if (chart === undefined || !isChartFamily(chart.visual)) {
    return tableSvg(result.table, size.width, undefined, ground);
  }
  const palette = paletteOn(ground);
  const built = drawChart(chart.visual, {
    table: result.table, facts: result.facts, bind: chart.bind, style: chart.style, palette, phone: false, shift: 0,
  }, chart.options);
  if ('problem' in built) { return { problem: built.problem }; }
  const height = built.height ?? size.height;
  const width = size.width;
  const instance = init(null, chartTheme(palette), { renderer: 'svg', ssr: true, width, height });
  try {
    // no zoom slider or tooltip in a picture; a chart whose labels the app draws beside it (a gantt) draws them in
    instance.setOption({ ...(built.picture ?? built.option), animation: false, backgroundColor: ground === undefined ? '#ffffff' : 'transparent', dataZoom: [], tooltip: { show: false } });
    return { svg: instance.renderToSVGString(), width, height };
  } finally {
    instance.dispose();
  }
}
