/**
 * A chart's look, as a widget's visual keeps it (`WidgetVisual.options`, core's `OfferedVisual.options`): the series'
 * colours, where the legend goes, the value axis (title, number format, min and max) and value labels on the marks.
 * Every chart family takes the colours and the legend; the axis is for charts with a value axis (bars, lines, areas,
 * over time) and labels for bars, lines, areas and pies. Absent, each family draws as it always has, so widgets saved
 * before these options draw unchanged.
 *
 * Also what a chart resolves to (`chartLook`): its mark, direction, grouping, colours, legend, axis and labels in plain
 * terms, for code that draws the same chart elsewhere (the artifacts system's decks write it as a native PPTX chart).
 * The browser and the server's SVG apply the options with `client/charts/chart-options.ts`.
 */
import { z } from 'zod';

/** Where a chart's legend goes; `none` hides it. */
export const CHART_LEGENDS = ['top', 'bottom', 'right', 'none'] as const;
export const ChartLegend = z.enum(CHART_LEGENDS);
export type ChartLegend = z.infer<typeof ChartLegend>;

/** A colour: `#rgb` or `#rrggbb`. */
export const ChartColour = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, 'a colour is #rgb or #rrggbb');

/**
 * The value axis: its title, its numbers' format (a spreadsheet number format such as `#,##0`, `$#,##0.00`, `0.0%`,
 * or a template with `{value}` such as `{value} kg`), and where it starts and ends.
 */
export const ChartAxis = z.object({
  title: z.string().min(1).max(80).optional(),
  format: z.string().min(1).max(40).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
}).strict();
export type ChartAxis = z.infer<typeof ChartAxis>;

/** The most colours a chart takes (more series reuse them in order). */
export const MAX_CHART_COLOURS = 12;

/** A chart's look; every part optional. */
export const ChartOptions = z.object({
  /** The series' colours in order (a pie's slices; a waterfall's rises then falls). */
  colors: z.array(ChartColour).min(1).max(MAX_CHART_COLOURS).optional(),
  legend: ChartLegend.optional(),
  axis: ChartAxis.optional(),
  /** Values written on the marks (true), or none (false); absent: the style's own. */
  labels: z.boolean().optional(),
}).strict();
export type ChartOptions = z.infer<typeof ChartOptions>;

/** The colours charts take when none are given, in a light theme (the app's light palette, and exports). */
export const CHART_COLOURS: readonly string[] = ['#4b5fd0', '#d06a2c', '#1d8a62', '#c2408e', '#2283a8', '#9a8414', '#7a46b5', '#c8414a'];

const GroundColour = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour is #rrggbb');

/** What a drawn chart stands on when it isn't white paper: the colour behind it, and the text and lines that read there. */
export const ChartGround = z.object({
  /** The colour behind the chart, which is drawn without a background of its own. */
  background: GroundColour,
  text: GroundColour,
  /** Axis labels and the legend. */
  muted: GroundColour,
  /** Axis and grid lines. */
  grid: GroundColour,
}).strict();
export type ChartGround = z.infer<typeof ChartGround>;

/** A colour's relative luminance (WCAG). */
function luminance(colour: string): number {
  const part = (at: number) => { const c = Number.parseInt(colour.slice(at, at + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * part(1) + 0.7152 * part(3) + 0.0722 * part(5);
}

/** Whether a background is dark. */
export function isDark(background: string): boolean {
  return luminance(background) < 0.2;
}

/** The usual series colours on a background: on a dark one, each made lighter until it stands out (WCAG's 3:1 for graphics). */
export function chartColoursOn(background: string): string[] {
  if (!isDark(background)) { return [...CHART_COLOURS]; }
  const behind = luminance(background) + 0.05;
  return CHART_COLOURS.map((colour) => {
    let made = colour;
    for (let step = 1; step < 10 && (luminance(made) + 0.05) / behind < 3.5; step += 1) {
      made = `#${[1, 3, 5].map((at) => { const value = Number.parseInt(colour.slice(at, at + 2), 16); return Math.round(value + (255 - value) * step * 0.1).toString(16).padStart(2, '0'); }).join('')}`;
    }
    return made;
  });
}

/** What is wrong with a chart's look that its schema can't say: an axis whose min is not below its max. */
export function chartOptionProblems(options: ChartOptions): string[] {
  const axis = options.axis;
  return axis?.min !== undefined && axis.max !== undefined && axis.min >= axis.max ? [`the axis min (${String(axis.min)}) must be below its max (${String(axis.max)})`] : [];
}

/** A visual's options read as a chart's look; anything that isn't one (a mistyped saved value) is no options. */
export function readChartOptions(options: unknown): ChartOptions | undefined {
  if (options === undefined || options === null) { return undefined; }
  const parsed = ChartOptions.safeParse(options);
  return parsed.success && Object.keys(parsed.data).length > 0 ? parsed.data : undefined;
}

// ─── Number formats ───────────────────────────────────────────────────────────

/** A number format read: text before and after, decimals, grouping, a percent and thousands scaling. */
interface NumberFormat {
  readonly prefix: string;
  readonly suffix: string;
  readonly decimals: number;
  readonly group: boolean;
  readonly percent: boolean;
  readonly scale: number;
}

/** A format's literal text: quotes and backslash escapes taken off, a currency code (`[$€-x]`) as its symbol, other codes (`[Red]`) dropped. */
function literal(text: string): string {
  return text.replace(/\[\$([^\]-]*)(?:-[^\]]*)?\]/g, '$1').replace(/\[[^\]]*\]/g, '').replace(/\\(.)/g, '$1').replace(/"([^"]*)"/g, '$1');
}

/** A spreadsheet number format's first section read; `undefined` when it has no digits. */
function readFormat(format: string): NumberFormat | undefined {
  const section = format.split(';')[0] ?? format;
  // the digits are looked for outside quoted text, escaped characters and bracketed codes (`"No. "`, `\0`, `[$€-407]`)
  const masked = section.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, (part) => ' '.repeat(part.length));
  const digits = /[#0?][#0?,.]*/.exec(masked);
  if (digits === null) { return undefined; }
  const before = section.slice(0, digits.index);
  const after = section.slice(digits.index + digits[0].length);
  const body = section.slice(digits.index, digits.index + digits[0].length);
  const trailing = /,+$/.exec(body)?.[0].length ?? 0;
  const core = body.slice(0, body.length - trailing);
  const point = core.indexOf('.');
  return {
    prefix: literal(before), suffix: literal(after), decimals: point < 0 ? 0 : core.slice(point + 1).replace(/[^0?#]/g, '').length,
    group: core.includes(','), percent: section.includes('%'), scale: 1000 ** trailing,
  };
}

/**
 * A number as a format writes it: a spreadsheet number format (`#,##0`, `$#,##0.00`, `0.0%`, `#,##0,"k"`) or a
 * template with `{value}` (`{value} kg`). A format with neither gives the number as it is.
 */
export function formatNumber(value: number, format: string | undefined): string {
  if (format === undefined) { return String(value); }
  if (format.includes('{value}')) { return format.replaceAll('{value}', String(Math.round(value * 1e6) / 1e6)); }
  const read = readFormat(format);
  if (read === undefined) { return String(value); }
  const scaled = (read.percent ? value * 100 : value) / read.scale;
  const text = Math.abs(scaled).toLocaleString('en-US', { minimumFractionDigits: read.decimals, maximumFractionDigits: read.decimals, useGrouping: read.group });
  const negative = scaled < 0 && Number(text.replace(/,/g, '')) !== 0;
  return `${negative ? '-' : ''}${read.prefix}${text}${read.suffix}`;
}

// ─── What a chart resolves to ─────────────────────────────────────────────────

/** The mark a chart draws, in the terms other chart makers use. */
export type ChartKind = 'bar' | 'line' | 'area' | 'pie' | 'doughnut' | 'radar' | 'other';

/** A chart resolved: what it draws and the look it takes, defaults filled in. */
export interface ChartLook {
  readonly family: string;
  readonly style: string;
  readonly kind: ChartKind;
  /** Bars along the value axis sideways (categories read top to bottom). */
  readonly horizontal: boolean;
  /** Side by side, stacked, or stacked to 100%. */
  readonly grouping: 'clustered' | 'stacked' | 'percent';
  readonly smooth: boolean;
  /** The first series as bars and the rest as lines on a second axis (bars and a line; a pareto's running share). */
  readonly combo: boolean;
  /** A waterfall (steps from a running total) or a pareto (bars largest first with the running share). */
  readonly special?: 'waterfall' | 'pareto' | undefined;
  /** The series' colours in order: the chosen ones, else `CHART_COLOURS`. */
  readonly colors: readonly string[];
  /** Where the legend goes: the chosen place, else at the bottom for pies and for more than one series, else none. */
  readonly legend: ChartLegend;
  readonly axis: ChartAxis;
  /** Whether values are written on the marks. */
  readonly labels: boolean;
}

/** The mark, direction, grouping and smoothing of a family's style. */
function shapeOf(family: string, style: string): Pick<ChartLook, 'kind' | 'horizontal' | 'grouping' | 'smooth' | 'combo' | 'special'> {
  const plain = { horizontal: false, grouping: 'clustered' as const, smooth: false, combo: false };
  if (family === 'part') {
    switch (style) {
      case 'pie': case 'rose': case 'rose-area': return { ...plain, kind: 'pie' };
      case 'doughnut': case 'half': case 'total': return { ...plain, kind: 'doughnut' };
      default: return { ...plain, kind: 'other' };
    }
  }
  if (family === 'category' || family === 'time') {
    switch (style) {
      case 'bar': case 'labels': return { ...plain, kind: 'bar' };
      case 'stacked': return family === 'time' ? { ...plain, kind: 'area', grouping: 'stacked' } : { ...plain, kind: 'bar', grouping: 'stacked' };
      case 'percent': return { ...plain, kind: 'bar', grouping: 'percent' };
      case 'horizontal': return { ...plain, kind: 'bar', horizontal: true };
      case 'stacked-horizontal': return { ...plain, kind: 'bar', horizontal: true, grouping: 'stacked' };
      case 'line': case 'step': return { ...plain, kind: 'line' };
      case 'smooth': return { ...plain, kind: 'line', smooth: true };
      case 'area': return { ...plain, kind: 'area' };
      case 'radar': return { ...plain, kind: 'radar' };
      case 'mixed': return { ...plain, kind: 'bar', combo: true };
      case 'waterfall': return { ...plain, kind: 'bar', grouping: 'stacked', special: 'waterfall' };
      case 'pareto': return { ...plain, kind: 'bar', combo: true, special: 'pareto' };
      default: return { ...plain, kind: 'other' };
    }
  }
  if (family === 'profile' && (style === 'radar' || style === 'filled' || style === 'circle')) { return { ...plain, kind: 'radar' }; }
  return { ...plain, kind: 'other' };
}

/**
 * What a chart visual resolves to: its mark, direction and grouping from its family and style, and its look with the
 * defaults filled in (`series` is how many series it draws, for the legend's default). The same chart drawn elsewhere
 * (a deck's native PPTX chart) reads this rather than the ECharts option.
 *
 * ```ts
 * chartLook({ visual: 'category', style: 'stacked', options: { legend: 'top', axis: { format: '$#,##0' } } }, 2)
 * // → { kind: 'bar', grouping: 'stacked', legend: 'top', colors: CHART_COLOURS, labels: false, … }
 * ```
 */
export function chartLook(visual: { readonly visual: string; readonly style: string; readonly options?: unknown }, series = 1): ChartLook {
  const options = readChartOptions(visual.options) ?? {};
  const shape = shapeOf(visual.visual, visual.style);
  const round = shape.kind === 'pie' || shape.kind === 'doughnut';
  return {
    family: visual.visual, style: visual.style, ...shape,
    colors: options.colors ?? CHART_COLOURS,
    legend: options.legend ?? (round || series > 1 || shape.combo ? 'bottom' : 'none'),
    axis: options.axis ?? {},
    labels: options.labels ?? visual.style === 'labels',
  };
}
