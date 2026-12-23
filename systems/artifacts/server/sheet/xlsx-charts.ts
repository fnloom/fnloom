/**
 * A sheet's charts as Excel's own, in its XLSX file: a chart part each over the cells the chart draws, so it follows
 * them in Excel as it does here, in the kind, colours, legend, value axis and labels the widgets system draws it with.
 * The names and numbers are kept beside the references, for programs that show a chart without working out the sheet.
 * A waterfall and a pareto are columns over the same cells: Excel has them only in a newer form of its own, which
 * other programs don't read.
 */
import { chartLook, isDark, type ChartLook } from '@fnloom/system-widgets';
import { a1, areaText, chartRange, chartVisual, colName, MAX_COL, MAX_ROW, sheetChartOptions, sheetRef, usedArea, type Area, type SheetChart, type SheetData, type Workbook } from '../../shared/sheet.ts';
import type { CellResult, Evaluated } from './engine.ts';
import { findRange } from './ops.ts';

/** A chart of a sheet as its part, and the cell at its top left, counted from 0. */
export interface ChartPartXml {
  readonly title: string;
  readonly xml: string;
  readonly row: number;
  readonly col: number;
}

/** A chart's size on its sheet, in pixels, and the room after one. */
const CHART_WIDTH = 640;
const CHART_HEIGHT = 320;
const CHART_GAP = 20;
/** The most rows a chart takes, series it draws, and slices with a colour of their own. */
const MAX_POINTS = 5_000;
const MAX_SERIES = 25;
const MAX_SLICES = 100;
/** The most points whose places on a line are marked. */
const MAX_MARKS = 30;
/** How high a row is, in pixels, when nothing sets it. */
const PLAIN_ROW = 20;

/** The colours of a chart's words and lines, as Excel's own charts have them. */
const WORDS = '#595959';
const LINES = '#d9d9d9';

/** Text safe in XML, without the characters it can't hold. */
function xml(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A value axis's format as an Excel number format: a spreadsheet format as it is, a `{value} kg` template quoted around. */
export function excelFormat(format: string | undefined): string | undefined {
  if (format === undefined || format.trim() === '') { return undefined; }
  if (!format.includes('{value}')) { return format; }
  const quote = (text: string) => (text === '' ? '' : `"${text.replace(/"/g, '')}"`);
  const [before = '', after = ''] = format.split('{value}');
  return `${quote(before)}General${quote(after)}`;
}

function fill(colour: string): string {
  const hex = colour.slice(1);
  return `<a:solidFill><a:srgbClr val="${(hex.length === 3 ? hex.split('').map((digit) => digit + digit).join('') : hex).toUpperCase()}"/></a:solidFill>`;
}
const line = (colour: string, points: number) => `<a:ln w="${String(Math.round(points * 12_700))}">${fill(colour)}<a:round/></a:ln>`;
const NO_LINE = '<a:ln><a:noFill/></a:ln>';
const words = (points: number, colour = WORDS) => `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${String(points * 100)}" b="0">${fill(colour)}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`;
const heading = (text: string, points: number) => {
  const look = `sz="${String(points * 100)}" b="0"`;
  return `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr ${look}>${fill(WORDS)}</a:defRPr></a:pPr><a:r><a:rPr lang="en-US" ${look}>${fill(WORDS)}</a:rPr><a:t>${xml(text)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`;
};

/** A range as a chart names it (`'My sheet'!$B$2:$B$9`). */
function reference(sheet: string, area: Area): string {
  return xml(`${sheetRef(sheet)}!${areaText(area).replace(/([A-Z]+)(\d+)/g, '$$$1$$$2')}`);
}

/** One series: its name, its categories and its values, as references with what they hold now. */
interface Series {
  readonly name: string;
  readonly categories: string;
  readonly values: string;
}

/** A chart's series over its block of cells: each column after the first that holds numbers. */
function seriesOf(sheet: string, area: Area, cells: Evaluated['sheets'][number]['cells'] | undefined, most: number): { series: Series[]; points: number } {
  const at = (row: number, col: number): CellResult | undefined => cells?.get(a1({ row, col }));
  const rows = Array.from({ length: Math.min(MAX_POINTS, area.bottom - area.top) }, (_unused, index) => area.top + 1 + index);
  const under = (col: number) => reference(sheet, { top: area.top + 1, left: col, bottom: area.top + rows.length, right: col });
  const cache = (held: (row: number) => string | undefined) => `<c:ptCount val="${String(rows.length)}"/>${rows.map((row, index) => { const value = held(row) ?? ''; return value === '' ? '' : `<c:pt idx="${String(index)}"><c:v>${xml(value)}</c:v></c:pt>`; }).join('')}`;
  const number = (row: number, col: number) => { const cell = at(row, col); return cell?.error === undefined && typeof cell?.value === 'number' ? String(cell.value) : undefined; };
  const categories = `<c:cat><c:strRef><c:f>${under(area.left)}</c:f><c:strCache>${cache((row) => at(row, area.left)?.text)}</c:strCache></c:strRef></c:cat>`;
  const columns = Array.from({ length: area.right - area.left }, (_unused, index) => area.left + 1 + index);
  const numbers = columns.filter((col) => rows.some((row) => number(row, col) !== undefined));
  const series = numbers.slice(0, most).map((col): Series => {
    const name = at(area.top, col)?.text.trim() ?? '';
    const own = reference(sheet, { top: area.top, left: col, bottom: area.top, right: col });
    return {
      name: `<c:tx>${name === '' ? `<c:v>${colName(col)}</c:v>` : `<c:strRef><c:f>${own}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${xml(name)}</c:v></c:pt></c:strCache></c:strRef>`}</c:tx>`,
      categories, values: `<c:val><c:numRef><c:f>${under(col)}</c:f><c:numCache>${cache((row) => number(row, col))}</c:numCache></c:numRef></c:val>`,
    };
  });
  return { series, points: rows.length };
}

/** Draws a chart's plots and axes in its look. */
class Plot {
  readonly #look: ChartLook;
  readonly #series: readonly Series[];
  readonly #points: number;

  constructor(look: ChartLook, series: readonly Series[], points: number) {
    this.#look = look;
    this.#series = series;
    this.#points = points;
  }

  draw(): string {
    const look = this.#look;
    const all = this.#series.map((one, index) => ({ one, index }));
    const [first, second] = [{ categories: 111_111_111, values: 111_111_112 }, { categories: 111_111_113, values: 111_111_114 }];
    const ids = (axes: typeof first) => `<c:axId val="${String(axes.categories)}"/><c:axId val="${String(axes.values)}"/>`;
    switch (look.kind) {
      case 'pie': return `<c:pieChart><c:varyColors val="1"/>${this.#slices()}<c:firstSliceAng val="0"/></c:pieChart>`;
      case 'doughnut': return `<c:doughnutChart><c:varyColors val="1"/>${this.#slices()}<c:firstSliceAng val="0"/><c:holeSize val="55"/></c:doughnutChart>`;
      case 'radar': {
        const series = all.map(({ one, index }) => this.#ser(one, index, line(this.#colour(index), 2.25), '<c:marker><c:symbol val="none"/></c:marker>')).join('');
        return `<c:radarChart><c:radarStyle val="marker"/><c:varyColors val="0"/>${series}${ids(first)}</c:radarChart>${this.#axes(first, false)}`;
      }
      case 'line': return `${this.#lines(all, ids(first))}${this.#axes(first, false)}`;
      case 'area': return `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${all.map(({ one, index }) => this.#ser(one, index, fill(this.#colour(index)))).join('')}${ids(first)}</c:areaChart>${this.#axes(first, false)}`;
      case 'bar': case 'other':
        // bars and lines: the lines have an axis of their own on the right
        return look.combo && all.length > 1
          ? `${this.#bars(all.slice(0, 1), ids(first))}${this.#lines(all.slice(1), ids(second))}${this.#axes(first, false)}${this.#axes(second, true)}`
          : `${this.#bars(all, ids(first))}${this.#axes(first, false)}`;
    }
  }

  #colour(index: number): string {
    return this.#look.colors[index % this.#look.colors.length] ?? WORDS;
  }

  /** A series: `before` is what its kind has between its look and its labels, `after` what it ends with. */
  #ser(one: Series, index: number, style: string, before = '', after = ''): string {
    return `<c:ser><c:idx val="${String(index)}"/><c:order val="${String(index)}"/>${one.name}<c:spPr>${style}</c:spPr>${before}${this.#labels(this.#colour(index), style.startsWith('<a:ln'))}${one.categories}${one.values}${after}</c:ser>`;
  }

  #bars(list: ReadonlyArray<{ one: Series; index: number }>, ids: string): string {
    const { horizontal, grouping } = this.#look;
    const series = list.map(({ one, index }) => this.#ser(one, index, fill(this.#colour(index)), '<c:invertIfNegative val="0"/>')).join('');
    return `<c:barChart><c:barDir val="${horizontal ? 'bar' : 'col'}"/><c:grouping val="${grouping === 'percent' ? 'percentStacked' : grouping}"/><c:varyColors val="0"/>${series}<c:gapWidth val="80"/>${grouping === 'clustered' ? '' : '<c:overlap val="100"/>'}${ids}</c:barChart>`;
  }

  #lines(list: ReadonlyArray<{ one: Series; index: number }>, ids: string): string {
    const series = list.map(({ one, index }) => {
      const mark = this.#points > MAX_MARKS ? '<c:symbol val="none"/>' : `<c:symbol val="circle"/><c:size val="5"/><c:spPr>${fill(this.#colour(index))}${NO_LINE}</c:spPr>`;
      return this.#ser(one, index, line(this.#colour(index), 2.25), `<c:marker>${mark}</c:marker>`, `<c:smooth val="${this.#look.smooth ? '1' : '0'}"/>`);
    }).join('');
    return `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:marker val="1"/>${ids}</c:lineChart>`;
  }

  /** The one series of a pie, a colour to each slice. */
  #slices(): string {
    const [only] = this.#series;
    if (only === undefined) { return ''; }
    const points = Array.from({ length: Math.min(this.#points, MAX_SLICES) }, (_unused, index) => `<c:dPt><c:idx val="${String(index)}"/><c:bubble3D val="0"/><c:spPr>${fill(this.#colour(index))}${line('#ffffff', 0.75)}</c:spPr></c:dPt>`).join('');
    return `<c:ser><c:idx val="0"/><c:order val="0"/>${only.name}${points}${this.#labels(this.#colour(0), false)}${only.categories}${only.values}</c:ser>`;
  }

  /** The labels of a series of a colour: on what they stand on where they are inside it, else over or beside it. */
  #labels(colour: string, isLine: boolean): string {
    const { labels, kind, axis, grouping } = this.#look;
    const round = kind === 'pie' || kind === 'doughnut';
    const inside = kind === 'doughnut' || kind === 'area' || (kind === 'bar' && grouping !== 'clustered' && !isLine);
    const place = kind === 'pie' ? 'outEnd' : isLine && kind !== 'radar' ? 't' : undefined;
    const format = round ? undefined : excelFormat(axis.format);
    const shown = labels ? `${format === undefined ? '' : `<c:numFmt formatCode="${xml(format)}" sourceLinked="0"/>`}<c:spPr><a:noFill/>${NO_LINE}</c:spPr>${words(9, inside ? (isDark(colour) ? '#ffffff' : '#1a1a1a') : WORDS)}${place === undefined ? '' : `<c:dLblPos val="${place}"/>`}` : '';
    return `<c:dLbls>${shown}<c:showLegendKey val="0"/><c:showVal val="${labels && !round ? '1' : '0'}"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="${labels && round ? '1' : '0'}"/><c:showBubbleSize val="0"/></c:dLbls>`;
  }

  /** The categories' axis and the values', by their ids; the second pair has its values on the right and shows no categories. */
  #axes(id: { categories: number; values: number }, second: boolean): string {
    const { horizontal, kind } = this.#look;
    const { min, max, title, format }: ChartLook['axis'] = second ? {} : this.#look.axis;
    const code = excelFormat(format);
    const ticks = (labels: string) => `<c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="${labels}"/>`;
    const categories = `<c:catAx><c:axId val="${String(id.categories)}"/><c:scaling><c:orientation val="${horizontal ? 'maxMin' : 'minMax'}"/></c:scaling><c:delete val="${second ? '1' : '0'}"/><c:axPos val="${horizontal ? 'l' : 'b'}"/><c:numFmt formatCode="General" sourceLinked="1"/>${ticks(kind === 'radar' ? 'nextTo' : 'low')}<c:spPr>${line(LINES, 0.75)}</c:spPr>${words(9)}<c:crossAx val="${String(id.values)}"/><c:crosses val="autoZero"/><c:auto val="0"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`;
    const scaling = `<c:scaling><c:orientation val="minMax"/>${max === undefined ? '' : `<c:max val="${String(max)}"/>`}${min === undefined ? '' : `<c:min val="${String(min)}"/>`}</c:scaling>`;
    // sideways bars read from the top down, which leaves the values' axis at the far end of the categories
    const values = `<c:valAx><c:axId val="${String(id.values)}"/>${scaling}<c:delete val="0"/><c:axPos val="${second ? 'r' : horizontal ? 'b' : 'l'}"/>${second ? '' : `<c:majorGridlines><c:spPr>${line(LINES, 0.75)}</c:spPr></c:majorGridlines>`}${title === undefined ? '' : heading(title, 10)}<c:numFmt formatCode="${xml(code ?? 'General')}" sourceLinked="${code === undefined ? '1' : '0'}"/>${ticks('nextTo')}<c:spPr>${NO_LINE}</c:spPr>${words(9)}<c:crossAx val="${String(id.categories)}"/><c:crosses val="${second || horizontal ? 'max' : 'autoZero'}"/><c:crossBetween val="between"/></c:valAx>`;
    return categories + values;
  }
}

/** The kinds that are plain columns in Excel: their steps and shares are numbers no cell holds. */
const isPlain = (type: SheetChart['type']) => type === 'waterfall' || type === 'pareto';

/** One chart as its part, or undefined when its range holds nothing to draw. */
function chartXml(evaluated: Evaluated, sheet: SheetData, chart: SheetChart): string | undefined {
  const found = findRange(evaluated.book, chartRange(sheet.name, chart.range));
  if (typeof found === 'string') { return undefined; }
  const used = usedArea(found.sheet) ?? found.area;
  const area = { ...found.area, bottom: found.area.bottom === MAX_ROW ? used.bottom : found.area.bottom, right: found.area.right === MAX_COL ? used.right : found.area.right };
  const type = isPlain(chart.type) ? 'bar' as const : chart.type;
  const single = isPlain(chart.type) || type === 'pie' || type === 'doughnut';
  const { series, points } = seriesOf(found.sheet.name, area, evaluated.sheets[found.index]?.cells, single ? 1 : MAX_SERIES);
  if (series.length === 0) { return undefined; }
  const look = chartLook({ ...chartVisual(type), options: sheetChartOptions(chart) }, series.length);
  const legend = look.legend === 'none' ? '' : `<c:legend><c:legendPos val="${{ top: 't', bottom: 'b', right: 'r' }[look.legend]}"/><c:overlay val="0"/>${words(9)}</c:legend>`;
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c:roundedCorners val="0"/>'
    + `<c:chart>${heading(chart.title, 14)}<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>${new Plot(look, series, points).draw()}<c:spPr><a:noFill/></c:spPr></c:plotArea>${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart><c:spPr>${fill('#ffffff')}${line(LINES, 0.75)}</c:spPr></c:chartSpace>`;
}

/** The first row that starts at least `pixels` down a sheet, counted from 0. */
function rowAt(sheet: SheetData, pixels: number): number {
  let [row, down] = [0, 0];
  while (down < pixels) { row += 1; down += sheet.heights?.[String(row)] ?? PLAIN_ROW; }
  return row;
}

/** A sheet's charts as parts, one under another beside its cells. */
export function chartParts(evaluated: Evaluated, sheet: SheetData): ChartPartXml[] {
  const col = Math.min((usedArea(sheet)?.right ?? 0) + 1, MAX_COL - 1);
  const made: ChartPartXml[] = [];
  for (const chart of sheet.charts ?? []) {
    const part = chartXml(evaluated, sheet, chart);
    if (part !== undefined) { made.push({ title: chart.title, xml: part, col, row: rowAt(sheet, PLAIN_ROW + made.length * (CHART_HEIGHT + CHART_GAP)) }); }
  }
  return made;
}

/** What of a workbook's charts its XLSX says another way, in words for the export's notes. */
export function chartNotes(book: Workbook): string[] {
  const plain = book.sheets.flatMap((sheet) => (sheet.charts ?? []).filter((chart) => isPlain(chart.type)).map((chart) => `"${chart.title}"`));
  return plain.length === 0 ? [] : [`Waterfall and pareto charts are plain columns over the same cells in the XLSX: ${plain.join(', ')}.`];
}

/** A sheet's drawing: each chart at its cell, by the relationship its part has. */
export function drawingXml(charts: readonly ChartPartXml[], links: readonly string[]): string {
  const emu = (pixels: number) => String(pixels * 9_525);
  const frames = charts.map((chart, index) => `<xdr:oneCellAnchor><xdr:from><xdr:col>${String(chart.col)}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${String(chart.row)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="${emu(CHART_WIDTH)}" cy="${emu(CHART_HEIGHT)}"/>`
    + `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${String(index + 2)}" name="Chart ${String(index + 1)}" descr="${xml(chart.title)}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>`
    + `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="${links[index] ?? ''}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${frames}</xdr:wsDr>`;
}
