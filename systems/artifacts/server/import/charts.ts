/**
 * What a chart part of an Office file (`ppt/charts/chart1.xml`, `xl/charts/chart1.xml`) or an OpenDocument chart says:
 * which of our charts it is, its look in our terms, and its series with the ranges and the numbers they were saved
 * with. Read for presentations and spreadsheets alike; nothing it points to outside the file is followed.
 */
import { CHART_COLOURS } from '@fnloom/system-widgets';
import type { Document, Element, ParentNode } from 'domhandler';
import { textContent } from 'domutils';
import { hexColor } from '../../shared/deck-look.ts';
import type { SheetChart, SheetChartType } from '../../shared/sheet.ts';
import { find, kids, num, walk } from './ooxml.ts';

/** A chart's look in our terms. */
export type ChartStyle = Pick<SheetChart, 'colors' | 'legend' | 'axis' | 'labels'>;

export interface ChartSeries {
  readonly name?: string;
  /** Where the name, the categories and the values stand (`Budget!$B$4:$B$9`), as the file writes it. */
  readonly nameRef?: string;
  readonly labelsRef?: string;
  readonly valuesRef?: string;
  readonly labels: readonly string[];
  readonly values: readonly string[];
}

export interface ChartPart {
  /** Undefined when none of our charts draws it. */
  readonly type?: SheetChartType;
  /** What of its kind ours can't show (`drawn as lines`). */
  readonly how?: string;
  readonly title?: string;
  readonly style: ChartStyle;
  readonly series: readonly ChartSeries[];
}

/** Colours by their names in the theme (`accent1`). */
export type NamedColour = (name: string) => string | undefined;

/** The most series, and points of one, that are read. */
const MAX_SERIES = 40;
const MAX_POINTS = 5_000;
const MAX_COLOURS = 12;

/** A name without its prefix: some programs write chart parts with none. */
const local = (element: Element) => element.name.slice(element.name.indexOf(':') + 1);
const parts = (node: ParentNode | undefined, name: string) => kids(node).filter((one) => local(one) === name);
/** The element down a path of names. */
function down(node: ParentNode | undefined, path: string): Element | undefined {
  let here: ParentNode | undefined = node;
  let found: Element | undefined;
  for (const name of path.split('/')) {
    found = parts(here, name)[0];
    here = found;
  }
  return found;
}
const val = (node: ParentNode | undefined, path: string) => down(node, path)?.attribs['val'];
const isOn = (node: ParentNode | undefined, path: string) => { const one = down(node, path); return one !== undefined && !['0', 'false'].includes(one.attribs['val'] ?? '1'); };

/** Words on one line. */
function words(node: Element | undefined): string {
  return [...walk(node)].filter((one) => local(one) === 't' || local(one) === 'v').map((one) => textContent(one)).join(' ').replace(/\s+/g, ' ').trim();
}

/** A cached list's points in their places. */
function points(source: Element | undefined): string[] {
  // a list of its own or a range's cache; categories in levels give their innermost
  const cache = kids(source).find((one) => /Cache$|Lit$/.test(local(one))) ?? kids(kids(source)[0]).find((one) => /Cache$/.test(local(one)));
  const list = cache !== undefined && local(cache) === 'multiLvlStrCache' ? parts(cache, 'lvl')[0] : cache;
  const count = Math.min(MAX_POINTS, num(down(cache, 'ptCount'), 'val') ?? 0);
  const out = Array.from({ length: Number.isInteger(count) && count > 0 ? count : 0 }, () => '');
  for (const point of parts(list, 'pt')) {
    const index = num(point, 'idx') ?? -1;
    if (Number.isInteger(index) && index >= 0 && index < MAX_POINTS) { while (out.length <= index) { out.push(''); } out[index] = textContent(down(point, 'v') ?? point).trim(); }
  }
  return out;
}
const reference = (source: Element | undefined) => { const f = kids(source).flatMap((one) => parts(one, 'f'))[0]; const text = f === undefined ? '' : textContent(f).trim(); return text === '' ? undefined : text; };

/** The colour a shape is filled, or drawn, with. */
function colourOf(look: Element | undefined, named: NamedColour, line: boolean): string | undefined {
  const fill = line ? down(look, 'ln/solidFill') ?? down(look, 'solidFill') : down(look, 'solidFill') ?? down(look, 'ln/solidFill');
  const colour = kids(fill)[0];
  if (colour === undefined) { return undefined; }
  return local(colour) === 'schemeClr' ? named(colour.attribs['val'] ?? '') : hexColor(`#${colour.attribs['lastClr'] ?? colour.attribs['val'] ?? ''}`);
}

/** One kind of plot in a chart, with its series. */
interface Plot {
  readonly name: string;
  readonly node: Element;
  readonly series: readonly Element[];
}

/** Which of ours a chart's plots are. */
function typeOf(plots: readonly Plot[]): { type?: SheetChartType; how?: string } {
  const [first] = plots;
  if (first === undefined) { return {}; }
  const grouping = val(first.node, 'grouping');
  const flat = first.name.replace(/3D(?=Chart$)/, '');
  const solid = flat === first.name ? undefined : 'drawn flat, not in 3D';
  const made = (type: SheetChartType, how = solid) => ({ type, ...(how === undefined ? {} : { how }) });
  if (plots.length > 1) {
    const [bars, lines] = [plots.filter((one) => one.name === 'barChart'), plots.filter((one) => one.name === 'lineChart')];
    if (bars.length + lines.length < plots.length) { return {}; }
    if (bars.length === 0) { return made('line', 'its lines share one axis'); }
    const count = bars.reduce((sum, one) => sum + one.series.length, 0);
    return count === 1 && lines.length > 0 ? made('mixed') : made('bar', 'its lines are drawn as bars');
  }
  switch (flat) {
    case 'barChart': {
      const sideways = val(first.node, 'barDir') === 'bar';
      if (grouping === 'percentStacked') { return sideways ? made('percent', 'drawn upright, not sideways') : made('percent'); }
      if (grouping === 'stacked') { return made(sideways ? 'stacked-horizontal' : 'stacked'); }
      return made(sideways ? 'horizontal' : 'bar');
    }
    case 'lineChart': return made(first.series.length > 0 && first.series.every((one) => isOn(one, 'smooth')) ? 'smooth' : 'line', grouping === undefined || grouping === 'standard' ? solid : 'its lines are not stacked');
    case 'areaChart': return made('area', grouping === undefined || grouping === 'standard' ? solid : 'its areas are not stacked');
    case 'pieChart': case 'ofPieChart': return made('pie', flat === 'ofPieChart' ? 'drawn as one pie' : solid);
    case 'doughnutChart': return made('doughnut');
    case 'radarChart': return made('radar');
    case 'scatterChart': return made('line', 'drawn as lines over its x values');
    default: return {};
  }
}

/** The place of a legend in our terms. */
function legendOf(chart: Element | undefined): ChartStyle['legend'] {
  const legend = down(chart, 'legend');
  if (legend === undefined) { return 'none'; }
  const place = val(legend, 'legendPos') ?? 'r';
  return place === 't' ? 'top' : place === 'b' ? 'bottom' : 'right';
}

/** A format of plain numbers with words around (`General" kg"`) as our template (`{value} kg`), and any other as it is. */
function templateOf(format: string): string {
  const match = /^(?:"([^"{}]*)")?general(?:"([^"{}]*)")?$/i.exec(format);
  return match === null || (match[1] ?? match[2]) === undefined ? format : `${match[1] ?? ''}{value}${match[2] ?? ''}`;
}

/** Whether colours are the ones our charts have when nobody chose any: a chart of ours that came back. */
const isPlain = (colors: readonly string[]) => colors.every((colour, index) => colour === CHART_COLOURS[index % CHART_COLOURS.length]);

/** The value axis's title, format and ends. */
function axisOf(plot: Element | undefined, values: Element | undefined): ChartStyle['axis'] {
  // a scatter chart has two value axes: the second is the upright one
  const axis = parts(plot, 'valAx').find((one) => ['l', 'r'].includes(val(one, 'axPos') ?? '')) ?? parts(plot, 'valAx')[0];
  const format = down(axis, 'numFmt');
  const cached = [...walk(values)].find((one) => local(one) === 'formatCode');
  const code = format?.attribs['sourceLinked'] === '1' && cached !== undefined ? textContent(cached) : format?.attribs['formatCode'];
  const section = templateOf(code?.split(';')[0]?.trim() ?? '');
  const title = words(down(axis, 'title')).slice(0, 80);
  const min = num(down(axis, 'scaling/min'), 'val');
  const max = num(down(axis, 'scaling/max'), 'val');
  const made = {
    ...(title === '' ? {} : { title }), ...(section === '' || section.length > 40 || /^general$/i.test(section) ? {} : { format: section }),
    ...(min === undefined || (max !== undefined && min >= max) ? {} : { min }), ...(max === undefined || (min !== undefined && min >= max) ? {} : { max }),
  };
  return Object.keys(made).length === 0 ? undefined : made;
}

/** Whether points go up all the way, so a line through them reads left to right. */
const climbs = (values: readonly string[]) => values.every((value, index) => value !== '' && Number.isFinite(Number(value)) && (index === 0 || Number(value) >= Number(values[index - 1])));

/** Read an Office chart part. */
export function readChart(doc: Document | undefined, named: NamedColour): ChartPart {
  const chart = down(doc, 'chartSpace/chart');
  const plotArea = down(chart, 'plotArea');
  const plots = kids(plotArea).filter((one) => local(one).endsWith('Chart')).map((node): Plot => ({ name: local(node), node, series: parts(node, 'ser') }));
  let { type, how } = typeOf(plots);
  // bars come first in ours: they are the ones a mixed chart draws as bars
  const ordered = [...plots].sort((a, b) => Number(b.name.startsWith('bar')) - Number(a.name.startsWith('bar')));
  const all = ordered.flatMap((plot) => plot.series.map((node) => ({ node, line: /^(?:line|scatter|radar)/.test(plot.name) }))).slice(0, MAX_SERIES);
  const scatter = plots.some((one) => one.name === 'scatterChart');
  const series = all.map(({ node }): ChartSeries => {
    const [tx, cat, values] = [down(node, 'tx'), down(node, scatter ? 'xVal' : 'cat'), down(node, scatter ? 'yVal' : 'val')];
    const [name, nameRef, labelsRef, valuesRef] = [words(tx), reference(tx), reference(cat), reference(values)];
    return { ...(name === '' ? {} : { name }), ...(nameRef === undefined ? {} : { nameRef }), ...(labelsRef === undefined ? {} : { labelsRef }), ...(valuesRef === undefined ? {} : { valuesRef }), labels: points(cat), values: points(values) };
  });
  if (scatter && !series.every((one) => climbs(one.labels) && one.labels.join() === series[0]?.labels.join())) { type = undefined; how = undefined; }
  const round = type === 'pie' || type === 'doughnut';
  // the slices of a pie have colours of their own, over the theme's in turn
  const accent = (index: number) => named(`accent${String((index % 6) + 1)}`);
  const slices = new Map(parts(all[0]?.node, 'dPt').map((one) => [num(down(one, 'idx'), 'val'), colourOf(down(one, 'spPr'), named, false)]));
  const colours = round
    ? Array.from({ length: Math.min(MAX_COLOURS, series[0]?.values.length ?? 0) }, (_unused, index) => slices.get(index) ?? accent(index))
    : all.slice(0, MAX_COLOURS).map(({ node, line }, index) => colourOf(down(node, 'spPr'), named, line) ?? accent(index));
  const colors = colours.flatMap((one) => one === undefined ? [] : [one]);
  const labels = [...plots.map((one) => one.node), ...all.map((one) => one.node)].some((node) => isOn(node, 'dLbls/showVal') || isOn(node, 'dLbls/showPercent'));
  const axis = round ? undefined : axisOf(plotArea, down(all[0]?.node, scatter ? 'yVal' : 'val'));
  const legend = legendOf(chart);
  const said = words(down(chart, 'title/tx'));
  // a chart with a title nobody wrote shows its one series' name
  const title = said !== '' ? said : down(chart, 'title') !== undefined && series.length === 1 ? series[0]?.name : undefined;
  return {
    ...(type === undefined ? {} : { type }), ...(how === undefined ? {} : { how }), ...(title === undefined ? {} : { title: title.slice(0, 120) }),
    style: { ...(colors.length < colours.length || isPlain(colors) ? {} : { colors }), ...(legend === undefined ? {} : { legend }), ...(axis === undefined ? {} : { axis }), ...(labels ? { labels: true } : {}) },
    series,
  };
}

/** An OpenDocument range (`Budget.$B$4:.$B$9`) as a spreadsheet writes it, or undefined when it is not one plain range. */
export function odfRange(text: string | undefined): string | undefined {
  const match = /^\$?((?:'(?:[^']|'')+'|[^.'\s:]+))?\.(\$?[A-Z]{1,3}\$?\d+)(?::(?:\$?(?:'(?:[^']|'')+'|[^.'\s:]+))?\.(\$?[A-Z]{1,3}\$?\d+))?$/.exec(text?.trim() ?? '');
  if (match === null) { return undefined; }
  const [, sheet, from = '', to] = match;
  return `${sheet === undefined ? '' : `${sheet}!`}${from}${to === undefined ? '' : `:${to}`}`;
}

/** Read an OpenDocument chart (`Object 1/content.xml`): its kind, look and ranges; its numbers are in the file it is in. */
export function readOdfChart(doc: Document | undefined): ChartPart {
  const chart = find(doc, 'chart:chart');
  const plot = find(chart, 'chart:plot-area');
  const styles = new Map([...walk(doc)].filter((one) => one.name === 'style:style').map((one) => [one.attribs['style:name'], one]));
  const look = (element: Element | undefined, property: string) => {
    for (const one of kids(styles.get(element?.attribs['chart:style-name']))) { const found = one.attribs[property]; if (found !== undefined) { return found; } }
    return undefined;
  };
  const nodes = kids(plot, 'chart:series').slice(0, MAX_SERIES);
  const kindOf = (node: Element | undefined) => (node?.attribs['chart:class'] ?? '').replace(/^chart:/, '');
  const kind = kindOf(chart);
  const [stacked, percent, sideways] = ['chart:stacked', 'chart:percentage', 'chart:vertical'].map((name) => look(plot, name) === 'true');
  const lines = nodes.filter((one) => kindOf(one) === 'line');
  const type = ((): SheetChartType | undefined => {
    switch (kind) {
      case 'bar':
        if (lines.length > 0) { return nodes.length - lines.length === 1 ? 'mixed' : 'bar'; }
        return percent === true ? 'percent' : stacked === true ? (sideways === true ? 'stacked-horizontal' : 'stacked') : sideways === true ? 'horizontal' : 'bar';
      case 'line': return (look(plot, 'chart:interpolation') ?? 'none') === 'none' ? 'line' : 'smooth';
      case 'area': return 'area';
      case 'circle': case 'pie': return 'pie';
      case 'ring': return 'doughnut';
      case 'radar': case 'net': case 'filled-radar': return 'radar';
      default: return undefined;
    }
  })();
  const ordered = type === 'mixed' ? [...nodes].sort((a, b) => Number(kindOf(a) === 'line') - Number(kindOf(b) === 'line')) : nodes;
  const labelsRef = odfRange([...walk(plot)].find((one) => one.name === 'chart:categories')?.attribs['table:cell-range-address']);
  const legend = find(chart, 'chart:legend');
  const place = legend?.attribs['chart:legend-position'];
  const title = textContent(kids(chart, 'chart:title')).replace(/\s+/g, ' ').trim().slice(0, 120);
  const colours = type === 'pie' || type === 'doughnut' ? kids(nodes[0], 'chart:data-point').map((one) => look(one, 'draw:fill-color')) : ordered.map((one) => hexColor(look(one, kindOf(one) === 'line' || kind === 'line' ? 'svg:stroke-color' : 'draw:fill-color')));
  const colors = colours.slice(0, MAX_COLOURS).flatMap((one) => { const hex = hexColor(one); return hex === undefined ? [] : [hex]; });
  return {
    ...(type === undefined ? {} : { type }), ...(type === 'bar' && lines.length > 0 ? { how: 'its lines are drawn as bars' } : type === 'area' && stacked === true ? { how: 'its areas are not stacked' } : {}), ...(title === '' ? {} : { title }),
    style: { ...(colors.length === 0 || colors.length < Math.min(MAX_COLOURS, colours.length) ? {} : { colors }), legend: legend === undefined ? 'none' : place === 'top' ? 'top' : place === 'bottom' ? 'bottom' : 'right' },
    series: ordered.map((one): ChartSeries => {
      const nameRef = odfRange(one.attribs['chart:label-cell-address']);
      const valuesRef = odfRange(one.attribs['chart:values-cell-range-address']);
      return { ...(nameRef === undefined ? {} : { nameRef }), ...(labelsRef === undefined ? {} : { labelsRef }), ...(valuesRef === undefined ? {} : { valuesRef }), labels: [], values: [] };
    }),
  };
}
