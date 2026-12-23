/**
 * The embeds a document's Markdown may hold, read the same way on the server (checks, exports) and in the browser
 * (the live preview): ` ```mermaid ` fences (a diagram) and ` ```widget ` fences (a widget as JSON: a saved one by its
 * fn name with its args, or a spec written inline). Also a plain splitter of Markdown into text and fences, so the
 * preview can draw each widget where it stands without a Markdown parser in the browser.
 */
import { Json, QualifiedName, fnOfModelNameByRule } from '@fnloom/core';
import { ChartAxis, ChartColour, ChartLegend, MAX_CHART_COLOURS, WidgetSpec, type ChartOptions } from '@fnloom/system-widgets';
import { z } from 'zod';
import { SHEET_CHARTS, SheetChartType, sheetChartOptions, sheetChartSpec } from './sheet.ts';

/** A widget fence's body: a saved widget by name (with args), or a spec written inline. */
export const WidgetEmbed = z.union([
  z.object({
    widget: QualifiedName,
    args: z.record(z.string(), Json).optional(),
    title: z.string().min(1).optional(),
  }).strict(),
  z.object({
    spec: WidgetSpec,
    args: z.record(z.string(), Json).optional(),
    title: z.string().min(1).optional(),
  }).strict(),
]);
export type WidgetEmbed = z.infer<typeof WidgetEmbed>;

/** A widget fence read: the embed (and `asOf` false when an export leaves out when its data was read), or why it can't be one. */
export type WidgetFence = { readonly ok: true; readonly embed: WidgetEmbed; readonly asOf?: boolean } | { readonly ok: false; readonly problem: string };

/** A fn name as the hub keeps it, from the model's tools' spelling (`hub__records_table`) when written that way. */
function fnNameOf(value: unknown): unknown {
  return typeof value === 'string' && !value.includes('/') ? fnOfModelNameByRule(value.trim()) ?? value : value;
}

const Fence = z.record(z.string(), z.unknown());

/**
 * A fence's JSON with its fn names (the saved widget, a spec's source and drill) read back from the tools' spelling:
 * a model copies names as its tools spell them.
 */
function withFnNames(value: unknown): unknown {
  const fence = Fence.safeParse(value);
  if (!fence.success) { return value; }
  const spec = Fence.safeParse(fence.data['spec']);
  const drill = spec.success ? Fence.safeParse(spec.data['drill']) : undefined;
  return {
    ...fence.data,
    ...('widget' in fence.data ? { widget: fnNameOf(fence.data['widget']) } : {}),
    ...(spec.success ? { spec: { ...spec.data, source: fnNameOf(spec.data['source']), ...(drill?.success === true ? { drill: { ...drill.data, fn: fnNameOf(drill.data['fn']) } } : {}) } } : {}),
  };
}

/**
 * A chart over a sheet artifact's range, as a fence writes it: `{"sheet": "rec_…", "range": "Budget!A1:B7", "chart": "bar"}`,
 * with the same look a sheet chart takes (colors, legend, axis, labels).
 */
export const SheetChartFence = z.object({
  sheet: z.string().regex(/^rec_[0-9A-Za-z]+$/, "sheet is the sheet artifact's id (rec_…)"),
  range: z.string().min(1),
  chart: SheetChartType.optional(),
  title: z.string().min(1).optional(),
  colors: z.array(ChartColour).min(1).max(MAX_CHART_COLOURS).optional(),
  legend: ChartLegend.optional(),
  axis: ChartAxis.optional(),
  labels: z.boolean().optional(),
  /** false: an export doesn't say when the numbers were read, since they are nobody's live data (they came with a file). */
  asOf: z.boolean().optional(),
}).strict();

/**
 * The widget embed that draws a chart over a sheet artifact's range (the widgets system reads it through
 * artifacts/sheet_table), in its look when given (the widgets system's chart options).
 */
export function sheetChartEmbed(id: string, range: string, type: SheetChartType, title: string, options?: ChartOptions): WidgetEmbed {
  return WidgetEmbed.parse({ spec: sheetChartSpec(id, range, type, title, options), title });
}

/** Read a widget fence's body. */
export function readWidgetFence(body: string): WidgetFence {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { ok: false, problem: 'A widget fence holds one JSON object: {"widget": "widgets/<name>", "args": {…}} for a saved widget, {"spec": {…}} for one written inline, or {"sheet": "rec_…", "range": "Budget!A1:B7", "chart": "bar"} for a chart of a sheet artifact\'s range.' };
  }
  const record = Fence.safeParse(value);
  if (record.success && 'sheet' in record.data) {
    const chart = SheetChartFence.safeParse(record.data);
    if (!chart.success) { return { ok: false, problem: `A sheet chart fence is {"sheet": "rec_…", "range": "Budget!A1:B7", "chart": ${SHEET_CHARTS.map((type) => `"${type}"`).join(' | ')}, "title"?: "…", "colors"?: ["#4b5fd0", …], "legend"?: "top" | "bottom" | "right" | "none", "axis"?: {"title"?, "format"?, "min"?, "max"?}, "labels"?: true, "asOf"?: false}: ${chart.error.issues.map((issue) => `${issue.path.join('.') || 'the object'}: ${issue.message}`).join('; ')}.` }; }
    return { ok: true, embed: sheetChartEmbed(chart.data.sheet, chart.data.range, chart.data.chart ?? 'bar', chart.data.title ?? 'Chart', sheetChartOptions(chart.data)), ...(chart.data.asOf === undefined ? {} : { asOf: chart.data.asOf }) };
  }
  const parsed = WidgetEmbed.safeParse(withFnNames(value));
  if (!parsed.success) {
    return { ok: false, problem: `A widget fence needs "widget" (a saved widget's fn name) or "spec" (a widget spec), with optional "args" and "title": ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'the object'}: ${issue.message}`).join('; ')}.` };
  }
  return { ok: true, embed: parsed.data };
}

/** What a widget embed is called, for captions and search. */
export function widgetTitle(embed: WidgetEmbed): string {
  if (embed.title !== undefined) { return embed.title; }
  if ('widget' in embed) { return embed.widget; }
  return embed.spec.title;
}

/** One piece of a split document: Markdown text, or a fence of one of the embed languages. */
export type DocPiece =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'fence'; readonly lang: 'widget' | 'mermaid'; readonly body: string; readonly line: number };

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)[^\n]*$/;

/**
 * Split Markdown into text and the fences of `langs`, line by line (CommonMark's fence rules: an opening run of three
 * or more backticks or tildes, closed by a run as long or longer of the same character). Other fences stay text.
 */
export function splitFences(source: string, langs: readonly ('widget' | 'mermaid')[] = ['widget']): DocPiece[] {
  const lines = source.split('\n');
  const pieces: DocPiece[] = [];
  let text: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    const open = FENCE_OPEN.exec(line);
    if (open === null) { text.push(line); index += 1; continue; }
    const marker = open[2] ?? '```';
    const lang = (open[3] ?? '').toLowerCase();
    const close = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${String(marker.length)},}\\s*$`);
    let end = index + 1;
    while (end < lines.length && !close.test(lines[end] ?? '')) { end += 1; }
    const fenceLines = lines.slice(index, Math.min(end + 1, lines.length));
    if ((lang === 'widget' || lang === 'mermaid') && langs.includes(lang)) {
      if (text.length > 0) { pieces.push({ kind: 'text', text: text.join('\n') }); text = []; }
      pieces.push({ kind: 'fence', lang, body: lines.slice(index + 1, end).join('\n'), line: index + 1 });
    } else {
      text.push(...fenceLines);
    }
    index = end + 1;
  }
  if (text.length > 0) { pieces.push({ kind: 'text', text: text.join('\n') }); }
  return pieces;
}
