/**
 * A chart drawn with its look (`ChartOptions`: colours, legend, value axis, value labels), the same in the browser
 * (`ChartVisual`) and on the server (`server/svg.ts`): the family builds its option with the chosen colours as its
 * palette's series, and the option is then adjusted, whatever the family, by what it holds: the legend moved or
 * hidden (and the plot's room with it; on a phone a legend asked on the right goes under the plot), the value axis
 * (the first axis of type `value`) titled, bounded and formatted, and value labels shown or hidden on bars, lines,
 * areas, pies and radars (a 100% chart's shares written as percentages). With no options a family draws exactly as it
 * always has.
 */
import type { VisualPalette } from '@fnloom/sdk';
import type { ChartFamily } from '../../shared/charts.ts';
import { formatNumber, readChartOptions, type ChartLegend, type ChartOptions } from '../../shared/chart-options.ts';
import type { ChartBuilder, ChartInput } from './chart-data.ts';
import type { ChartOption } from './echarts-setup.ts';
import { CHART_BUILDERS } from './families/index.ts';

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function list(value: unknown): unknown[] {
  if (Array.isArray(value)) { return value; }
  return value === undefined ? [] : [value];
}

/** The room a legend at the bottom or top takes, in pixels. */
const LEGEND_ROOM = 28;
/** The room a legend on the right takes, in pixels. */
const LEGEND_SIDE = 140;

/** The palette a family builds with: the chosen colours as its series (a waterfall's rises and falls too). */
export function paletteWith(palette: VisualPalette, options: ChartOptions | undefined, waterfall = false): VisualPalette {
  const colors = options?.colors;
  if (colors === undefined) { return palette; }
  return { ...palette, series: [...colors], ...(waterfall ? { up: colors[0] ?? palette.up, down: colors[1] ?? palette.down } : {}) };
}

/** The number a mark stands for, from an ECharts label or tooltip callback's params (a dataset row by its encoding). */
export function markValue(params: unknown): number | undefined {
  if (!isObj(params)) { return undefined; }
  const value = params['value'];
  if (typeof value === 'number') { return value; }
  if (!Array.isArray(value)) { return undefined; }
  const encode = isObj(params['encode']) ? params['encode'] : {};
  for (const key of ['value', 'y', 'x', 'radius', 'angle']) {
    for (const dim of list(encode[key])) {
      const at: unknown = typeof dim === 'number' ? value[dim] : undefined;
      if (typeof at === 'number') { return at; }
    }
  }
  const first: unknown = value.find((cell) => typeof cell === 'number');
  return typeof first === 'number' ? first : undefined;
}

/** How a chart's numbers are written. */
type NumberWriter = (value: number) => string;

/**
 * How numbers are written: in the format when given, else plainly (grouped, at most two places). A 100% chart's values
 * are shares out of 100: written as percentages, and a format with `%` reads them as fractions (`0.0%` → 25.0%).
 */
export function numberWriter(format: string | undefined, share = false): NumberWriter {
  if (share && (format === undefined || format.includes('%'))) { return (value) => formatNumber(value / 100, format ?? '0%'); }
  if (format !== undefined) { return (value) => formatNumber(value, format); }
  return (value) => value.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** Where the value axis is: the first axis of type `value`, y before x. */
function valueAxis(option: Obj): { readonly key: 'xAxis' | 'yAxis'; readonly index: number } | undefined {
  for (const key of ['yAxis', 'xAxis'] as const) {
    const index = list(option[key]).findIndex((axis) => isObj(axis) && axis['type'] === 'value');
    if (index >= 0) { return { key, index }; }
  }
  return undefined;
}

/** The legend placed: shown where asked (or hidden), the plot's room moved with it. */
function placeLegend(option: Obj, legend: ChartLegend): void {
  const before = isObj(option['legend']) ? option['legend'] : {};
  const wasShown = before['show'] === true && before['bottom'] !== undefined;
  const { top: _top, bottom: _bottom, left: _left, right: _right, orient: _orient, ...rest } = before;
  const place: Obj = legend === 'top' ? { top: 0, left: 'center', orient: 'horizontal' }
    : legend === 'right' ? { right: 0, top: 'middle', orient: 'vertical' }
      : { bottom: 0, left: 'center', orient: 'horizontal' };
  option['legend'] = { type: 'scroll', icon: 'roundRect', itemWidth: 12, itemHeight: 8, ...rest, ...place, show: legend !== 'none' };
  const grid = option['grid'];
  if (isObj(grid)) {
    const next: Obj = { ...grid };
    const bottom = typeof grid['bottom'] === 'number' ? grid['bottom'] : 8;
    if (wasShown && legend !== 'bottom') { next['bottom'] = Math.max(8, bottom - LEGEND_ROOM); }
    if (!wasShown && legend === 'bottom') { next['bottom'] = bottom + LEGEND_ROOM; }
    if (legend === 'top') { next['top'] = (typeof grid['top'] === 'number' ? grid['top'] : 24) + LEGEND_ROOM; }
    if (legend === 'right') { next['right'] = (typeof grid['right'] === 'number' ? grid['right'] : 16) + LEGEND_SIDE; }
    option['grid'] = next;
  }
  // round charts move their middle away from a legend at the side or top
  const shift = (center: unknown): unknown => {
    if (!Array.isArray(center)) { return center; }
    const x: unknown = center[0];
    const y: unknown = center[1];
    if (legend === 'right') { return ['42%', y]; }
    if (legend === 'top' && typeof y === 'string' && y.endsWith('%')) { return [x, `${String(Number.parseFloat(y) + 6)}%`]; }
    return center;
  };
  option['series'] = list(option['series']).map((series) => (isObj(series) && Array.isArray(series['center']) ? { ...series, center: shift(series['center']) } : series));
  for (const key of ['radar', 'polar']) {
    const part = option[key];
    if (isObj(part) && Array.isArray(part['center'])) { option[key] = { ...part, center: shift(part['center']) }; }
  }
}

/** The value axis titled, bounded and formatted. */
function shapeAxis(option: Obj, axis: NonNullable<ChartOptions['axis']>, write: NumberWriter): void {
  const at = valueAxis(option);
  if (at === undefined) { return; }
  const axes = list(option[at.key]).map((each, index) => {
    if (index !== at.index || !isObj(each)) { return each; }
    const label = isObj(each['axisLabel']) ? each['axisLabel'] : {};
    return {
      ...each,
      ...(axis.title === undefined ? {} : { name: axis.title, nameLocation: 'middle', nameGap: at.key === 'yAxis' ? 48 : 30 }),
      ...(axis.min === undefined ? {} : { min: axis.min }),
      ...(axis.max === undefined ? {} : { max: axis.max }),
      ...(axis.format === undefined ? {} : { axisLabel: { ...label, formatter: write } }),
    };
  });
  option[at.key] = Array.isArray(option[at.key]) ? axes : axes[0];
  // the title sits outside the labels: the plot keeps room for it
  const grid = option['grid'];
  if (axis.title !== undefined && isObj(grid)) {
    option['grid'] = { ...grid, outerBoundsContain: 'all', ...(at.key === 'yAxis' ? { left: (typeof grid['left'] === 'number' ? grid['left'] : 8) + 20 } : { bottom: (typeof grid['bottom'] === 'number' ? grid['bottom'] : 8) + 20 }) };
  }
}

/** Value labels shown (or hidden) on the marks that take them, in the axis's format. */
function shapeLabels(option: Obj, labels: boolean | undefined, format: string | undefined, write: NumberWriter, palette: VisualPalette): void {
  const sideways = valueAxis(option)?.key === 'xAxis';
  const text = (params: unknown): string => { const value = markValue(params); return value === undefined ? '' : write(value); };
  option['series'] = list(option['series']).map((series) => {
    if (!isObj(series) || series['silent'] === true) { return series; }
    const type = series['type'];
    const label = isObj(series['label']) ? series['label'] : {};
    if (labels === false) { return { ...series, label: { ...label, show: false }, ...(type === 'pie' ? { labelLine: { show: false } } : {}) }; }
    if (type === 'pie' || type === 'funnel') {
      if (labels !== true && format === undefined) { return series; }
      const named = (params: unknown): string => { const name = isObj(params) ? params['name'] : undefined; return `${typeof name === 'string' || typeof name === 'number' ? String(name) : ''}: ${text(params)}`; };
      return { ...series, label: { ...label, ...(labels === true ? { show: true } : {}), ...(format === undefined ? {} : { formatter: named }) }, ...(labels === true ? { labelLine: { show: true } } : {}) };
    }
    if (type !== 'bar' && type !== 'line' && type !== 'pictorialBar' && type !== 'scatter' && type !== 'radar') { return series; }
    if (labels !== true) {
      // a style that writes its values (bars with values) takes the format
      return label['show'] === true && format !== undefined ? { ...series, label: { ...label, formatter: text } } : series;
    }
    // stacked bars write theirs inside; a waterfall's steps (one bar a category) above, where a narrow bar has room
    const inside = type === 'bar' && series['stack'] !== undefined && series['stack'] !== 'steps';
    const position = inside ? 'inside' : sideways ? 'right' : 'top';
    return { ...series, label: { ...label, show: true, position, color: inside ? '#ffffff' : palette.text, fontSize: 11, formatter: text } };
  });
}

/** A family's option with a chart's look over it (a copy; the option given is left as it was). */
export function applyChartOptions(option: ChartOption, options: ChartOptions, input: { readonly palette: VisualPalette; readonly phone: boolean; readonly style?: string | undefined }): ChartOption {
  const out: Obj = { ...option };
  const format = options.axis?.format;
  const write = numberWriter(format, input.style === 'percent');
  if (options.colors !== undefined) { out['color'] = [...options.colors]; }
  // a phone has no room beside the plot: a legend asked on the right goes under it
  if (options.legend !== undefined) { placeLegend(out, options.legend === 'right' && input.phone ? 'bottom' : options.legend); }
  if (options.axis !== undefined) { shapeAxis(out, options.axis, write); }
  if (options.labels !== undefined || format !== undefined) { shapeLabels(out, options.labels, format, write, input.palette); }
  if (format !== undefined && isObj(out['tooltip'])) {
    out['tooltip'] = { ...out['tooltip'], valueFormatter: (value: unknown) => (typeof value === 'number' ? write(value) : typeof value === 'string' ? value : '') };
  }
  return out;
}

/**
 * A family's chart with a look: built with the chosen colours, then adjusted by `applyChartOptions`. `options` is a
 * visual's options as saved (anything that isn't a chart's look draws the family as it is).
 */
export function drawChart(family: ChartFamily, input: ChartInput, options: unknown): ReturnType<ChartBuilder> {
  const look = readChartOptions(options);
  if (look === undefined) { return CHART_BUILDERS[family](input); }
  const palette = paletteWith(input.palette, look, family === 'category' && input.style === 'waterfall');
  const built = CHART_BUILDERS[family]({ ...input, palette });
  if ('problem' in built) { return built; }
  const view = { palette, phone: input.phone, style: input.style };
  return { ...built, option: applyChartOptions(built.option, look, view), ...(built.picture === undefined ? {} : { picture: applyChartOptions(built.picture, look, view) }) };
}
