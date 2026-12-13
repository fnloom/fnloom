/**
 * The Data page's "Ask in words" and a type's generated fns, apart from any component: the fns they run, what their
 * answers hold (read loosely, so a field the hub adds later doesn't break the page), the saved query's name and title
 * in words, which record a row of an answer is, and the widget a person keeps of an answer (`widgets/save_widget`'s
 * args: the saved query as its source, the values it ran with as its chips' defaults, the visual shown first).
 */
import { humanize, Json, QualifiedName, splitName, type PagingArgs, type ResultTable } from '@fnloom/core';
import { z } from 'zod';
import type { VisualChoice } from '../../components/results/visuals.ts';

/** Ask the hub's data in words: the authoring agent reuses or writes a saved query and runs it once. */
export const GET_QUERY_FN = QualifiedName.parse('hub/records_get_query');
/** Make (or bring up to date) a type's generated fns. */
export const GENERATE_FNS_FN = QualifiedName.parse('hub/records_fns_generate');
/** Keep a widget (the widgets system's Save). */
export const SAVE_WIDGET_FN = QualifiedName.parse('widgets/save_widget');
/** Where the Data page's questions look: the hub's own records. */
export const ASK_SOURCE = 'hub';
/** The args a saved query that lists rows pages by. */
export const QUERY_PAGING: PagingArgs = { offset: 'offset', limit: 'limit' };

/** The parts of `hub/records_get_query`'s answer (`QueryAnswer`) the page reads. */
export const AskAnswer = z.object({
  fn: z.object({
    name: QualifiedName,
    signature: z.string(),
    about: z.string().optional(),
    how: z.enum(['reused', 'created', 'edited']).optional(),
    version: z.number().optional(),
    call: z.string().optional(),
  }),
  query: z.object({ params: z.record(z.string(), Json).optional() }).optional(),
  result: z.object({ shown: z.string().optional(), total: z.number().optional(), rowCount: z.number().optional() }).optional(),
  approval: z.object({ state: z.string(), says: z.string() }).optional(),
  notes: z.array(z.string()).optional(),
});
export type AskAnswer = z.infer<typeof AskAnswer>;

/** The parts of `hub/records_fns_generate`'s answer (`GeneratedFnsMade`) the page reads. */
export const FnsMade = z.object({
  type: z.string(),
  fns: z.array(z.object({ fn: z.string(), signature: z.string(), version: z.number().optional(), status: z.enum(['created', 'updated', 'unchanged']) })),
  skipped: z.array(z.object({ name: z.string(), why: z.string() })).optional(),
});
export type FnsMade = z.infer<typeof FnsMade>;

/** The answer of `hub/records_get_query`, or undefined when its output isn't one. */
export function askAnswerOf(output: Json | undefined): AskAnswer | undefined {
  const parsed = AskAnswer.safeParse(output);
  return parsed.success ? parsed.data : undefined;
}

/** The answer of `hub/records_fns_generate`, or undefined when its output isn't one. */
export function fnsMadeOf(output: Json | undefined): FnsMade | undefined {
  const parsed = FnsMade.safeParse(output);
  return parsed.success ? parsed.data : undefined;
}

/** A saved query's own name, without its system and `data.` (`hub/data.open_tasks_by_board` is `open_tasks_by_board`). */
export function queryName(fn: QualifiedName): string {
  const { local } = splitName(fn);
  return local.startsWith('data.') ? local.slice('data.'.length) : local;
}

/** A saved query's title in words ("Open tasks by board"). */
export function queryTitle(fn: QualifiedName): string {
  return humanize(queryName(fn));
}

/** How the query was come by, in words. */
export const HOW_WORDS = { reused: 'Reused a saved query', created: 'Saved as a new query', edited: 'Changed a saved query' } as const;

/** The record a row of an answer is (`ResultTable.records`), by its id column; undefined when its rows aren't records. */
export function answerRecordOf(table: Pick<ResultTable, 'columns' | 'records'>, row: readonly Json[]): { readonly type: QualifiedName; readonly id: string } | undefined {
  const records = table.records;
  if (records === undefined) { return undefined; }
  const at = table.columns.findIndex((column) => column.name === records.id);
  const id = at < 0 ? undefined : row[at];
  return typeof id === 'string' && id !== '' ? { type: records.type, id } : undefined;
}

/** A widget's name from a saved query's (letters, digits and `_` only). */
export function widgetName(fn: QualifiedName): string {
  const name = queryName(fn).replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(name) ? name : `q_${name}`;
}

/** What the widget keeps: the saved query, the values it ran with, the visual shown and whether the query pages. */
export interface AnswerWidget {
  readonly fn: QualifiedName;
  readonly title: string;
  readonly about: string;
  readonly params: Readonly<Record<string, Json>>;
  readonly visual: VisualChoice;
  readonly pages: boolean;
}

/**
 * `widgets/save_widget`'s args for an answer: the saved query as its source, each value it ran with a chip opening on
 * it, the visual shown first (then the table, always there), paged when the query pages.
 */
export function saveWidgetArgs(widget: AnswerWidget): Json {
  const shown = { visual: widget.visual.visual, style: widget.visual.style ?? widget.visual.visual, bind: {} };
  const visuals = widget.visual.visual === 'table' ? [shown] : [shown, { visual: 'table', style: 'table', bind: {} }];
  const args = Object.fromEntries(Object.entries(widget.params).map(([name, value]) => [name, { show: 'control', default: { literal: value } }]));
  return {
    name: widgetName(widget.fn),
    description: widget.about === '' ? `${widget.title}, from ${widget.fn}.` : widget.about,
    spec: { title: widget.title, source: widget.fn, visuals, args, presets: [], ...(widget.pages ? { paging: { ...QUERY_PAGING } } : {}) },
  };
}

/** The saved widget's fn, from `widgets/save_widget`'s answer. */
export function savedWidgetOf(output: Json | undefined): QualifiedName | undefined {
  const parsed = z.object({ fn: QualifiedName }).safeParse(output);
  return parsed.success ? parsed.data.fn : undefined;
}

/** The values a saved query ran with, from the URL (`args`, JSON); anything that isn't an object reads as none. */
export function argsOf(param: string | undefined): Record<string, Json> {
  if (param === undefined || param === '') { return {}; }
  try {
    const parsed = z.record(z.string(), Json).safeParse(JSON.parse(param));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** Values as the URL writes them; '' for none. */
export function argsParam(args: Readonly<Record<string, Json>>): string {
  return Object.keys(args).length === 0 ? '' : JSON.stringify(args);
}

/** A generated fns answer in words: "12 fns: 8 new, 3 updated, 1 already up to date". */
export function madeWords(made: Pick<FnsMade, 'fns'>): string {
  const count = (status: FnsMade['fns'][number]['status']): number => made.fns.filter((fn) => fn.status === status).length;
  const parts = [
    ...(count('created') > 0 ? [`${String(count('created'))} new`] : []),
    ...(count('updated') > 0 ? [`${String(count('updated'))} updated`] : []),
    ...(count('unchanged') > 0 ? [`${String(count('unchanged'))} already up to date`] : []),
  ];
  const total = `${String(made.fns.length)} ${made.fns.length === 1 ? 'fn' : 'fns'}`;
  return parts.length === 0 ? 'No fns' : `${total}: ${parts.join(', ')}`;
}

/** A generated fn's status in words. */
export const MADE_WORDS = { created: 'New', updated: 'Updated', unchanged: 'Up to date' } as const;
