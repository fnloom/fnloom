/**
 * A file's charts as a sheet's: ours are over one block of cells whose first row names the series and whose first
 * column holds the categories. A chart over such a block points at it; the numbers of any other are gathered in a
 * sheet of their own, by formulas where the file says which cells they are, so they still follow the sheet.
 */
import { a1, areaText, parseRange, sheetChartProblem, sheetRef, type Area, type CellInput, type SheetChart, type SheetData, type Workbook } from '../../shared/sheet.ts';
import type { ChartPart, ChartSeries } from './charts.ts';
import type { ReportBuilder } from './report.ts';

/** The sheet numbers are gathered in. */
const GATHERED = 'Chart data';
/** The most charts of a file that are kept, and points of one that is gathered. */
const MAX_CHARTS = 100;
const MAX_POINTS = 2_000;
const MAX_SERIES = 25;

/** A chart, and the sheet it is on. */
export interface PlacedChart {
  readonly sheet: string;
  readonly chart: ChartPart;
}

/** One row or column of cells of a named sheet. */
interface Line {
  readonly sheet: string;
  readonly area: Area;
}

function lineOf(ref: string | undefined, sheet: string): Line | undefined {
  const range = ref === undefined ? undefined : parseRange(ref);
  return range === undefined || (range.area.left !== range.area.right && range.area.top !== range.area.bottom) ? undefined : { sheet: range.sheet ?? sheet, area: range.area };
}
const isColumn = (line: Line | undefined): line is Line => line !== undefined && line.area.left === line.area.right;
const lengthOf = ({ area }: Line) => (area.bottom - area.top + 1) * (area.right - area.left + 1);

/** The block a chart is over, when its series stand as ours do: columns side by side under their names, after the categories. */
function blockOf({ series }: ChartPart, sheet: string): { sheet: string; area: Area } | undefined {
  const labels = lineOf(series[0]?.labelsRef, sheet);
  if (!isColumn(labels) || labels.area.top < 2) { return undefined; }
  const { top, bottom, left } = labels.area;
  const fits = series.every((one, index) => {
    const [name, own, values] = [lineOf(one.nameRef, sheet), lineOf(one.labelsRef, sheet) ?? labels, lineOf(one.valuesRef, sheet)];
    const col = left + index + 1;
    return isColumn(values) && isColumn(name) && isColumn(own) && [name, own, values].every((line) => line.sheet === labels.sheet) && own.area.left === left && own.area.top === top && own.area.bottom === bottom
      && values.area.left === col && values.area.top === top && values.area.bottom === bottom && name.area.left === col && name.area.top === top - 1 && name.area.bottom === top - 1;
  });
  return fits ? { sheet: labels.sheet, area: { top: top - 1, left, bottom, right: left + series.length } } : undefined;
}

/** The charts put on their sheets; those over no block of ours get one on a sheet added at the end. */
export function withCharts(book: Workbook, charts: readonly PlacedChart[], report: ReportBuilder): Workbook {
  const known = new Map(book.sheets.map((sheet) => [sheet.name.toLowerCase(), sheet]));
  const added = new Map<string, SheetChart[]>();
  const gathered: Record<string, CellInput> = {};
  let row = 1;
  let name = GATHERED;
  for (let count = 2; known.has(name.toLowerCase()); count += 1) { name = `${GATHERED} ${String(count)}`; }
  const place = (from: Line | undefined, index: number): string | undefined => {
    if (from === undefined || !known.has(from.sheet.toLowerCase()) || index >= lengthOf(from)) { return undefined; }
    const { top, left } = from.area;
    return `=${sheetRef(from.sheet)}!${a1(isColumn(from) ? { row: top + index, col: left } : { row: top, col: left + index })}`;
  };
  /** Write a chart's numbers under the ones already gathered. */
  const gather = (series: readonly ChartSeries[], sheet: string, title: string): string | undefined => {
    const labels = lineOf(series[0]?.labelsRef, sheet);
    const values = series.map((one) => lineOf(one.valuesRef, sheet));
    const points = Math.max(...series.map((one, index) => { const line = values[index]; return Math.max(one.values.length, line === undefined ? 0 : lengthOf(line)); }));
    if (points === 0 || points > MAX_POINTS || series.length > MAX_SERIES) { return undefined; }
    const top = row;
    gathered[a1({ row: top, col: 1 })] = asText(title);
    series.forEach((one, index) => { gathered[a1({ row: top, col: index + 2 })] = place(lineOf(one.nameRef, sheet), 0) ?? asText(one.name ?? `Series ${String(index + 1)}`); });
    for (let point = 0; point < points; point += 1) {
      gathered[a1({ row: top + point + 1, col: 1 })] = place(labels, point) ?? asText(series[0]?.labels[point] ?? String(point + 1));
      series.forEach((one, index) => {
        const said = one.values[point]?.trim() ?? '';
        const value = place(values[index], point) ?? (said === '' ? undefined : Number.isFinite(Number(said)) ? Number(said) : asText(said));
        if (value !== undefined) { gathered[a1({ row: top + point + 1, col: index + 2 })] = value; }
      });
    }
    // a line between one chart's numbers and the next's
    row = top + points + 2;
    return `${sheetRef(name)}!${areaText({ top, left: 1, bottom: top + points, right: series.length + 1 })}`;
  };
  for (const { sheet, chart } of charts.slice(0, MAX_CHARTS)) {
    const on = known.get(sheet.toLowerCase());
    if (on === undefined || chart.type === undefined || chart.series.length === 0) { report.add('dropped', 'chart', { how: 'of a kind we have none of', where: sheet }); continue; }
    const title = (chart.title ?? '').trim() === '' ? `Chart on ${sheet}` : (chart.title ?? '').trim();
    const block = blockOf(chart, sheet);
    const range = block === undefined ? gather(chart.series, sheet, title) : `${block.sheet.toLowerCase() === sheet.toLowerCase() ? '' : `${sheetRef(block.sheet)}!`}${areaText(block.area)}`;
    const area = range === undefined ? undefined : parseRange(range)?.area;
    if (range === undefined || area === undefined) { report.add('dropped', 'chart', { how: 'its numbers are not in the file', where: sheet }); continue; }
    const type = sheetChartProblem({ type: chart.type }, area) === undefined ? chart.type : chart.type === 'mixed' ? 'bar' as const : 'line' as const;
    added.set(on.name, [...added.get(on.name) ?? [], { title: title.slice(0, 120), range, type, ...chart.style }]);
    report.add('kept', 'chart', block === undefined ? { how: `with numbers gathered on the sheet ${name}` } : {});
    if (type !== chart.type) { report.add('approximated', 'chart', { how: `drawn as ${type === 'bar' ? 'bars' : 'lines'}`, where: sheet }); } else if (chart.how !== undefined) { report.add('approximated', 'chart', { how: chart.how, where: sheet }); }
  }
  report.add('dropped', 'chart', { count: charts.length - MAX_CHARTS, how: 'over the most a file may have' });
  const sheets = book.sheets.map((sheet): SheetData => { const own = added.get(sheet.name); return own === undefined ? sheet : { ...sheet, charts: own }; });
  return { ...book, sheets: row === 1 ? sheets : [...sheets, { name, cells: gathered }] };
}

/** Words as a cell that is never a formula. */
function asText(said: string): string {
  return /^['=]/.test(said) || (said.trim() !== '' && Number.isFinite(Number(said))) ? `'${said}` : said;
}
