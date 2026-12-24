/**
 * The sheet artifact a deck's charts are drawn from: our charts are over a sheet's range, so each chart of an imported
 * presentation gets a sheet with its numbers (named for its slide), and the deck's widgets point there. Changing a
 * number changes the chart.
 */
import { a1, sheetChartProblem, type CellInput, type SheetData, type Workbook } from '../../shared/sheet.ts';
import { cleanText } from './inlines.ts';
import type { ChartBlock } from './tree.ts';

/** The most charts that get a sheet: as many as a workbook has. The others become tables. */
export const MAX_CHART_SHEETS = 50;
/** The most points of a chart that is kept as one; a longer one becomes a table as well. */
const MAX_POINTS = 2_000;

/** A chart, and the slide it is on. */
export interface SlideChart {
  readonly chart: ChartBlock;
  readonly slide: number;
}

/** A workbook with a sheet for each chart, and the range each chart's numbers are in; undefined when there is none. */
export function chartWorkbook(charts: readonly SlideChart[]): { readonly book: Workbook; readonly ranges: ReadonlyMap<ChartBlock, string> } | undefined {
  const sheets: SheetData[] = [];
  const ranges = new Map<ChartBlock, string>();
  const perSlide = new Map<number, number>();
  for (const { chart, slide } of charts) {
    if (sheets.length >= MAX_CHART_SHEETS || chart.series.length === 0 || chart.labels.length === 0 || chart.labels.length > MAX_POINTS) { continue; }
    if (chart.draw === undefined || sheetChartProblem(chart.draw, { top: 1, left: 1, bottom: chart.labels.length + 1, right: chart.series.length + 1 }) !== undefined) { continue; }
    const count = (perSlide.get(slide) ?? 0) + 1;
    perSlide.set(slide, count);
    const name = `Slide ${String(slide)}${count === 1 ? '' : ` (${String(count)})`}`;
    const cells: Record<string, CellInput> = { A1: 'Category' };
    chart.series.forEach((set, index) => { cells[a1({ row: 1, col: index + 2 })] = words(set.name ?? '', `Series ${String(index + 1)}`); });
    chart.labels.forEach((label, index) => {
      cells[a1({ row: index + 2, col: 1 })] = words(label, String(index + 1));
      chart.series.forEach((set, at) => { const value = cellOf(set.values[index] ?? ''); if (value !== undefined) { cells[a1({ row: index + 2, col: at + 2 })] = value; } });
    });
    sheets.push({ name, cells, styles: { [`A1:${a1({ row: 1, col: chart.series.length + 1 })}`]: { bold: true } }, frozen: { rows: 1 } });
    ranges.set(chart, `'${name}'!A1:${a1({ row: chart.labels.length + 1, col: chart.series.length + 1 })}`);
  }
  return sheets.length === 0 ? undefined : { book: { sheets }, ranges };
}

/** Words as a cell: never a formula, and never a number read out of a label. */
function words(said: string, otherwise: string): string {
  const line = cleanText(said).replace(/\s+/g, ' ').trim().slice(0, 500);
  return line === '' ? otherwise : /^['=+\-@\d.]/.test(line) ? `'${line}` : line;
}

/** A point's value: a number when it is one, nothing when it is empty. */
function cellOf(value: string): CellInput | undefined {
  const line = value.trim();
  if (line === '') { return undefined; }
  const number = Number(line);
  return Number.isFinite(number) ? number : words(line, line);
}
