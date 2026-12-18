/**
 * Shown tables on the web side, apart from any component: telling a shown result (core's `ShownResult`: a widget's run
 * is one), a proposal's preview or a plain result table from any other run result, the visuals a result offers (its own
 * list, in its order, with its bindings), the actions a row can take and the args a click sends, the drill levels kept
 * in the URL, and the words around them. The page a table is drawn on provides a `TableHost`, which runs what the view
 * asks for, so the view knows nothing of where it is.
 *
 * This is the app's generic result view, shared by the chat, the Data page and the fn page, with or without the widgets
 * system. What only widgets do (chips and presets, a proposal's card with Save, keeping a saved widget's look, the
 * saved widgets' page, every chart) is the widgets system's own client (`systems/widgets/client`), drawn through the
 * result-renderer slot, the result view's `controls` slot, the visual registry and its page.
 */
import {
  ExportQuery, humanize, labelFor, PreviewProposal, QualifiedName, ResultTable, PagingArgs, ShownResult, type FnMode, type Json,
  type RecordUpdate, type RowActionsQuery, type RowActionOption, type RowDrill, type OfferedVisual,
} from '@fnloom/core';
import type { RunOutcome } from '@fnloom/sdk';
import type { InjectionKey } from 'vue';
import { z } from 'zod';
import type { RankedVisual } from '../results/visuals.ts';

// ─── Telling results apart ────────────────────────────────────────────────────

/** A run result as a shown result (rows with what the view needs: a widget's run), when it is one. */
export function shownResultOf(value: Json | undefined): ShownResult | undefined {
  if (value === undefined) { return undefined; }
  const parsed = ShownResult.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** A run result as a proposal with a preview (a widget proposal, which its system draws with Save), when it is one. */
export function previewOf(value: Json | undefined): PreviewProposal | undefined {
  if (value === undefined) { return undefined; }
  const parsed = PreviewProposal.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** A run result as a result table, when it is one. */
export function resultTableOf(value: Json | undefined): ResultTable | undefined {
  if (value === undefined) { return undefined; }
  const parsed = ResultTable.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Whether a result is rows (a shown result, a proposal's preview or a result table), which the chat draws in full. */
export function showsRows(value: Json | undefined): boolean {
  return shownResultOf(value) !== undefined || previewOf(value) !== undefined || resultTableOf(value) !== undefined;
}

// ─── Visuals ──────────────────────────────────────────────────────────────────

/**
 * The visuals a result offers: its own, in its order, each with its label, its style first, its look (`options`) and its bindings (the
 * ranking's default only where it binds none: a channel it left empty stays empty); one the result can no longer draw
 * is left out. When none of its own fit, every visual that does.
 */
export function offeredVisuals(ranked: readonly RankedVisual[], own: readonly OfferedVisual[]): RankedVisual[] {
  const offered = own.flatMap((entry): RankedVisual[] => {
    const match = ranked.find((r) => r.visual.name === entry.visual);
    if (match === undefined) { return []; }
    const styles = match.rank.styles.includes(entry.style) ? [entry.style, ...match.rank.styles.filter((s) => s !== entry.style)] : match.rank.styles;
    const [first, ...rest] = styles;
    const labelled = entry.label === undefined ? match.visual : { ...match.visual, label: entry.label };
    return [{
      // its look (a chart's colours, legend, axis, labels) is drawn with it, as one of its props
      visual: entry.options === undefined ? labelled : { ...labelled, props: { ...labelled.props, options: entry.options } },
      rank: { ...match.rank, bind: Object.keys(entry.bind).length === 0 ? match.rank.bind : entry.bind, styles: first === undefined ? match.rank.styles : [first, ...rest] },
    }];
  });
  return offered.length > 0 ? offered : [...ranked];
}

// ─── Rows ─────────────────────────────────────────────────────────────────────

/** The most row types one ask for actions names (`RowActionsQuery`'s bound). */
export const MAX_ROW_TYPES = 20;

/** The named types a table's rows refer to (columns with `ref`, and the table's record type), each once. */
export function rowTypes(table: Pick<ResultTable, 'columns' | 'records'>): QualifiedName[] {
  const types: QualifiedName[] = table.records === undefined ? [] : [table.records.type];
  for (const column of table.columns) {
    if (column.ref !== undefined && !types.includes(column.ref)) { types.push(column.ref); }
  }
  return types.slice(0, MAX_ROW_TYPES);
}

/** The args a click takes from a row (`bind`: arg → column); undefined when a bound column is missing or empty there. */
export function rowArgs(bind: Readonly<Record<string, string>>, table: Pick<ResultTable, 'columns' | 'rows'>, rowIndex: number): Record<string, Json> | undefined {
  const row = table.rows[rowIndex];
  if (row === undefined) { return undefined; }
  const args: Record<string, Json> = {};
  for (const [arg, column] of Object.entries(bind)) {
    const at = table.columns.findIndex((c) => c.name === column);
    const value = at < 0 ? undefined : row[at];
    if (value === undefined || value === null) { return undefined; }
    args[arg] = value;
  }
  return args;
}

/** The actions one row can take: those whose bound columns all have a value in it. */
export function actionsForRow(options: readonly RowActionOption[], table: Pick<ResultTable, 'columns' | 'rows'>, rowIndex: number): RowActionOption[] {
  return options.filter((option) => rowArgs(option.bind, table, rowIndex) !== undefined);
}

/** The args an action runs with: what its form filled in (an object; anything else is ignored), then what the row binds. */
export function actionArgs(bound: Readonly<Record<string, Json>>, form: Json | undefined): Record<string, Json> {
  return form !== null && typeof form === 'object' && !Array.isArray(form) ? { ...form, ...bound } : { ...bound };
}

/** What an action does, in words, beside it in the menu (a read says nothing). */
export const ACTION_MODE_WORDS = { read: '', write: 'changes it', delete: 'removes it' } as const satisfies Record<FnMode, string>;

/** Columns whose value names a row, best first. */
const NAMING_COLUMNS = ['title', 'name', 'label'] as const;

/** A row's name for the menu that acts on it and a drill's crumb: its title (or name, or label), else its first text cell. */
export function rowName(table: Pick<ResultTable, 'columns' | 'rows'>, rowIndex: number): string | undefined {
  const row = table.rows[rowIndex];
  if (row === undefined) { return undefined; }
  const named = NAMING_COLUMNS.map((name) => table.columns.findIndex((column) => column.name === name)).find((at) => at >= 0 && typeof row[at] === 'string' && row[at] !== '');
  const at = named ?? row.findIndex((cell) => typeof cell === 'string' && cell !== '');
  const cell = row[at];
  return typeof cell === 'string' && cell !== '' ? cell : undefined;
}

/** What a person is asked before an action runs: "Archive “Trip notes”?" with what it does. */
export function confirmText(option: Pick<RowActionOption, 'label' | 'mode'>, name: string | undefined): string {
  const what = option.mode === 'delete' ? 'It removes something and may not be undone.' : option.mode === 'read' ? 'It only reads.' : 'It changes something.';
  return `${option.label} ${name === undefined ? 'this row' : `“${name}”`}? ${what}`;
}

// ─── Drill levels in the URL ──────────────────────────────────────────────────

/**
 * One drill step: the fn it ran, its crumb and the args it took from the clicked row, and the paging args its rows are
 * read in pages by (a drill through the query: `limit` / `offset`).
 */
export const DrillStep = z.object({ fn: QualifiedName, label: z.string().min(1), args: z.record(z.string(), z.json()), paging: PagingArgs.optional() });
export type DrillStep = z.infer<typeof DrillStep>;

/** The paging args a drill through the query reads the rows behind a group with. */
export const DRILL_PAGING: PagingArgs = { offset: 'offset', limit: 'limit' };

/** Whether a group key's value pins rows: NULL (or nothing) stands for no group a query can pin, a list for none. */
function pinnable(value: Json | undefined): value is Json {
  return value !== undefined && value !== null && !Array.isArray(value);
}

/**
 * The drill through the query for one clicked row (`ResultTable.drill`, build-9 feedback): its source's drill fn with the
 * source's args and the row's value of each group key column, its crumb the keys' labels (humanized names when they
 * have none) and values ("Status: paid", `groupCrumbHint` keeps the raw names),
 * paged. Undefined when the table can't be drilled into or the row has no value for a key (a NULL group).
 */
export function groupDrill(table: Pick<ResultTable, 'columns' | 'rows' | 'drill'>, rowIndex: number): DrillStep | undefined {
  const drill = table.drill;
  const row = table.rows[rowIndex];
  if (drill === undefined || row === undefined) { return undefined; }
  const group: Record<string, Json> = {};
  const words: string[] = [];
  for (const key of drill.keys) {
    const at = table.columns.findIndex((column) => column.name === key);
    const value = at < 0 ? undefined : row[at];
    if (!pinnable(value)) { return undefined; }
    group[key] = value;
    const column = table.columns[at];
    words.push(`${column === undefined ? humanize(key) : labelFor(column)}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  }
  return { fn: drill.fn, label: words.length === 0 ? 'Every row' : words.join(' · '), args: { ...drill.args, group }, paging: DRILL_PAGING };
}

/**
 * What a click on a row's mark opens: the result's own drill when it binds one (`RowDrill`, a fn its author chose),
 * else the drill through the query when the source's result says it has one; undefined for neither.
 */
export function drillStepOf(own: RowDrill | undefined, table: Pick<ResultTable, 'columns' | 'rows' | 'drill'>, rowIndex: number): DrillStep | undefined {
  if (own === undefined) { return groupDrill(table, rowIndex); }
  const args = rowArgs(own.bind, table, rowIndex);
  return args === undefined ? undefined : { fn: own.fn, label: crumbLabel(own.label, rowName(table, rowIndex)), args };
}

/** The drill levels of one view (`of`, its view key), as the URL's `level` keeps them. */
export const TableLevels = z.object({ of: z.string().min(1), steps: z.array(DrillStep).min(1).max(8) });
export type TableLevels = z.infer<typeof TableLevels>;

/** A `level` query value read back; undefined when it doesn't parse. */
export function readLevels(text: string): TableLevels | undefined {
  if (text === '') { return undefined; }
  try {
    const parsed = TableLevels.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

// ─── Saving, export and the host ──────────────────────────────────────────────

/** The streamed export of a shown result's whole result (`GET /api/export`); undefined when its source doesn't page. */
export function exportQuery(result: Pick<ShownResult, 'source' | 'paging'>): ExportQuery | undefined {
  const paging = result.paging;
  if (paging === undefined) { return undefined; }
  const args = Object.fromEntries(Object.entries(result.source.args).filter(([name]) => name !== paging.offset && name !== paging.limit));
  return ExportQuery.parse({ fn: result.source.fn, args: JSON.stringify(args), offset: paging.offset, limit: paging.limit, format: 'csv' });
}

/** How an ordinary run the person sees ended: its output, or why it didn't finish (the SDK's, which renderers get too). */
export type { RunOutcome } from '@fnloom/sdk';

/** What a table view needs from the page it is drawn on. */
export interface TableHost {
  /** The actions rows of these types offer (for a plain table; a shown result carries its own). */
  actions(query: RowActionsQuery): Promise<readonly RowActionOption[]>;
  /**
   * Read a fn as the person and give its output (fetching more rows, a range, a drill level, a refresh). `quiet`
   * says whether such reads stay out of the page's history; only then does a live result re-run on its own.
   */
  read(fn: QualifiedName, args: Readonly<Record<string, Json>>): Promise<Json>;
  readonly quiet: boolean;
  /**
   * Run a fn as an ordinary run the person sees (an action, Save), resolving when it settles. `waiting` is called once
   * if the run stops for the person's approval, which is given where the page shows it (the chat's approval card).
   */
  run(fn: QualifiedName, args: Json, waiting?: () => void): Promise<RunOutcome>;
  /** Download a read fn's whole result as CSV (the hub's streamed export). */
  exportCsv(query: ExportQuery, fileName: string): Promise<void>;
  /** The drill levels kept in the URL (`level`), read and written as text; absent where the page keeps none. */
  readonly levels?: { get(): string; set(text: string): void } | undefined;
  /** Ask the agent something about a result (a system's result item asks it); absent where there is no agent to ask. */
  readonly ask?: ((text: string, send: boolean) => Promise<boolean>) | undefined;
  /** Change some fields of a stored record in place (the Data page's inline edit); absent where cells aren't edited. */
  readonly update?: ((change: RecordUpdate) => Promise<void>) | undefined;
}

/** Where a page provides its table host. */
export const TABLE_HOST: InjectionKey<TableHost> = Symbol('table-host');

/**
 * A drill-through-the-query crumb's hover text: the raw group keys and values its humanized words stand for
 * ("due_date: 2026-11-14"); undefined for a step that pins no group.
 */
export function groupCrumbHint(step: Pick<DrillStep, 'args'> | undefined): string | undefined {
  const group = step?.args['group'];
  if (group === null || group === undefined || typeof group !== 'object' || Array.isArray(group)) { return undefined; }
  const words = Object.entries(group).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return words.length === 0 ? undefined : words.join(' · ');
}

/** A level's crumb: the drill's or action's label and the row it was asked for ("Orders: Oslo"). */
export function crumbLabel(label: string, row: string | undefined): string {
  return row === undefined ? label : `${label}: ${row}`;
}
