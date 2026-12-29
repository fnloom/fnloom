/**
 * Result tables shown to a person (generic: the chat's run cards, the Data page's records and any system's view draw
 * them, with or without the widgets system): what a shown result carries besides its rows (the visuals it offers, its
 * pager, the range args a chart drives, row actions and a drill, whether it is live), the hub's row actions, table
 * reads and streamed export, how the chat model reads a table, and the rules every row action follows. The widgets
 * system's own contract (`WidgetSpec`, its arg plans, chips and presets, `WidgetResult`, `make_widget`'s proposal) is
 * in `systems/widgets/shared/spec.ts` (moved out of `@fnloom/core` on 2026-11-29); only the hub's one-time migration's
 * parts stay here (`widgets-v1.ts`).
 *
 * Actions are derived, never listed by hand: every method of a row's type is offered, and a view may narrow them, add
 * any fn bound to columns, relabel them and declare a drill. Anything that is not a read confirms first (`confirmOf`);
 * a write with a form shows the form, then the confirm. What follows is derived (`deriveThen`).
 */
import { z } from 'zod';
import { GinTypeDef } from './gin.ts';
import { humanize } from './labels.ts';
import { FnMode } from './manifest.ts';
import { partialNote } from './partial.ts';
import { InstanceName, Json, LocalName, QualifiedName, RunId } from './primitives.ts';
import { ResultTable } from './registries.ts';
import { fenceUntrustedValue } from './untrusted.ts';
import { ResultFacts, VisualBinding } from './visuals.ts';

// ─── What a shown result carries ──────────────────────────────────────────────

/** A source's range args a visual's range claim drives (a calendar's month, a zoomed time axis). */
export const RangeArgs = z.object({ from: LocalName, to: LocalName });
export type RangeArgs = z.infer<typeof RangeArgs>;

/** A source's paging args, which the buffered pager drives. */
export const PagingArgs = z.object({ offset: LocalName, limit: LocalName });
export type PagingArgs = z.infer<typeof PagingArgs>;

/** One visual a result offers: its name in `HUB_VISUALS`, the style shown, and the columns bound to each channel. */
export const OfferedVisual = z.object({
  visual: LocalName,
  style: LocalName,
  /** The switcher's label instead of the visual's. */
  label: z.string().min(1).optional(),
  /** Channel → columns; a channel left out takes the default binding (`rankVisuals`). Bindings carry over between styles. */
  bind: VisualBinding,
  /**
   * The look it is drawn with, as the system that draws it defines it (the widgets system's chart options: colours,
   * legend, value axis, value labels); a visual that takes none ignores them.
   */
  options: z.record(z.string(), Json).optional(),
});
export type OfferedVisual = z.infer<typeof OfferedVisual>;

/**
 * What follows an action: `open` its rows as a new level (with a breadcrumb back), `refresh` the view, or a `status`
 * line. Derived (`deriveThen`): rows returned open, a write refreshes, anything else is a status line.
 */
export const ActionThen = z.enum(['open', 'refresh', 'status']);
export type ActionThen = z.infer<typeof ActionThen>;

/** One action a view keeps, relabels or confirms: a method of the row's type, or any fn with args bound to columns. */
export const RowAction = z.object({
  /** The fn: a type method (`fs/Entry.reveal`) or any fn. */
  fn: QualifiedName,
  label: z.string().min(1).optional(),
  /** `true` asks before running even a read. Writes and deletes always ask. */
  confirm: z.literal(true).optional(),
  /** Argument → the column whose value it takes from the row (`self` for a method is bound by the row's type). */
  bind: z.record(LocalName, z.string().min(1)),
  /** Instead of the derived `then`. */
  then: ActionThen.optional(),
});
export type RowAction = z.infer<typeof RowAction>;

/**
 * What clicking a bar, slice, point or row runs: a read fn returning a table, its args from the clicked row's columns,
 * opened as a new level with a breadcrumb. Without one, a click opens the drill its rows declare, else the row's menu.
 */
export const RowDrill = z.object({ fn: QualifiedName, label: z.string().min(1), bind: z.record(LocalName, z.string().min(1)) });
export type RowDrill = z.infer<typeof RowDrill>;

/**
 * How the buffered pager asks for more: the paging args, the window the run applied (`limit`), and whether more may
 * follow (a full window means there may be; a short one is the last). The pager pages locally through what it holds and
 * runs the source again (offset = rows held) only when a page needs rows it lacks.
 */
export const ShownPager = z.object({ offset: LocalName, limit: LocalName, window: z.number().int().min(1), more: z.boolean() });
export type ShownPager = z.infer<typeof ShownPager>;

/** An action as a row's menu offers it: derived from the fn, narrowed and labelled by the view. */
export const RowActionOption = z.object({
  fn: QualifiedName,
  label: z.string().min(1),
  mode: FnMode,
  confirm: z.boolean(),
  bind: z.record(LocalName, z.string().min(1)),
  /** The args left for a form after binding (shown first; the confirm follows for anything above a read). */
  form: GinTypeDef.optional(),
  then: ActionThen,
});
export type RowActionOption = z.infer<typeof RowActionOption>;

/**
 * A fn's result that is rows shown with more than the rows (a widget's run is one): its title, the table and its facts,
 * the source run that made it (so the pager and refresh can ask again), the visuals it offers in its order, what no
 * longer fits, its range args, pager, row actions and drill, whether the rows came from a write (no fetching more, no
 * drill; "Run again" asks first), how often it re-runs while shown, and one line for the chat model. The result view
 * draws any of these, with or without the system that made it; a system may carry more (a widget's chips) and draw
 * them itself around the app's result view.
 */
export const ShownResult = z.object({
  title: z.string().min(1),
  table: ResultTable,
  /** The table's column facts (`columnFacts`, with the source's gin facts); the pager works them out again as it grows. */
  facts: ResultFacts,
  source: z.object({ fn: QualifiedName, run: RunId, args: z.record(z.string(), Json) }),
  /** The visuals offered that still fit, in order; the table always last. */
  visuals: z.array(OfferedVisual).min(1),
  /** Bindings that no longer fit (a column gone or of another kind), in words; it still draws. */
  problems: z.array(z.string()),
  range: RangeArgs.optional(),
  paging: ShownPager.optional(),
  /** The actions on rows of the table's row types, narrowed. */
  actions: z.array(RowActionOption),
  drill: RowDrill.optional(),
  /** The rows came from a write (`table.write`): no fetching more, no drill; "Run again" asks first. */
  readOnly: z.boolean(),
  /** How often the view re-runs it while shown, when it is live (never below the hub's floor). */
  live: z.object({ every: z.number().int().min(1) }).optional(),
  /** One line for the chat model ("Bar chart of count by stage, 12 rows"); `tableModelView` adds who sees the rows. */
  summary: z.string().min(1),
});
export type ShownResult = z.infer<typeof ShownResult>;

/**
 * A result that proposes something for the person to keep (a widget proposal), with the result its preview draws;
 * nothing is kept until they press the proposing system's Save.
 */
export const PreviewProposal = z.object({
  name: LocalName,
  description: z.string().min(1),
  preview: ShownResult,
  /** What it changes, when it edits one. */
  replaces: z.string().min(1).optional(),
});
export type PreviewProposal = z.infer<typeof PreviewProposal>;

// ─── Fns and routes ───────────────────────────────────────────────────────────

/**
 * The actions offered on rows of these types (hub `rowActions` and `hub/row_actions`), narrowed by a view's list. With
 * no row types (a source with no records type or ref columns) only the fns the view binds are offered.
 */
export const RowActionsQuery = z.object({ types: z.array(QualifiedName).max(20), narrow: z.array(RowAction).optional() })
  .refine((query) => query.types.length > 0 || (query.narrow?.length ?? 0) > 0, { message: 'name a row type or an action to offer' });
export type RowActionsQuery = z.infer<typeof RowActionsQuery>;

/** `hub/read_table`: run a read fn that returns a table, as a child run of the caller, as its person. */
export const ReadTableArgs = z.object({ fn: QualifiedName, args: z.record(z.string(), Json) });
export type ReadTableArgs = z.infer<typeof ReadTableArgs>;

/** The web's quiet read (`readFn`): a read fn and its args, and for a fleet the instance it runs on (`on`, else the hub picks). */
export const ReadFnArgs = ReadTableArgs.extend({ on: InstanceName.optional() });
export type ReadFnArgs = z.infer<typeof ReadFnArgs>;

/**
 * The hub's streamed export (`GET /api/export`): a read fn, its args as JSON text, its paging args, and the format. The
 * hub runs it page by page as the person, writes each page and lets it go, and ends a file cut at the row ceiling with a
 * line saying so.
 */
export const ExportQuery = z.object({ fn: QualifiedName, args: z.string(), offset: LocalName, limit: LocalName, format: z.literal('csv') });
export type ExportQuery = z.infer<typeof ExportQuery>;

// ─── Routing ──────────────────────────────────────────────────────────────────

/** The clause the chat's fn line gets for a fn whose declared return is a `ResultTable`. */
export const RESULT_TABLE_ROUTING = 'returns a table; the chat draws it as a chart, calendar, cards or a table chosen from its columns, every other fitting visual one click away';

/** The short instruction beside those lines. */
export const RESULT_TABLE_INSTRUCTION = 'To show data as a chart or table, call a fn that returns a table; never write a chart yourself. To keep one, call widgets/make_widget with that fn.';

/** What the chat model sees of a table result: one line, the columns, and the first rows. */
export const TableModelView = z.object({
  summary: z.string(), columns: z.array(z.string()), rows: z.array(z.array(Json)), more: z.number().int().min(0),
  /** When the model reads fewer rows than there are: which rows it has, how many were left out and how to read them (`partialNote`). */
  partial: z.string().optional(),
});
export type TableModelView = z.infer<typeof TableModelView>;

/**
 * How the chat model reads table results in one run: how many rows it gets, and whether a person is watching
 * (`RunInfo.watched`), so the table is drawn for them. Unwatched (a nested agent, a background or scheduled run) no one
 * sees the rows, so the model gets more of them and answers from those.
 */
export interface TableReading {
  readonly rows: number;
  readonly watched: boolean;
}

/**
 * A table result as the chat model sees it: the summary with who sees the rows, the column names and the first
 * `reading.rows` rows. Watched, the person has the whole table; unwatched, the summary says no one sees them. The cells
 * of a column marked `untrusted` (written by someone other than the person) are fenced as untrusted.
 */
export function tableModelView(summary: string, table: ResultTable, reading: TableReading): TableModelView {
  const rows = fencedRows(table, table.rows.slice(0, reading.rows));
  const more = table.rows.length - rows.length;
  const held = more > 0 ? `: answer from the first ${String(rows.length)}, and say the answer covers only those` : `: answer from them`;
  const seen = reading.watched ? `${summary}, shown to the person` : `${summary}. Nobody is watching this run, so no one sees them${held}`;
  // rows nobody sees (held back from an unwatched run, or past this page): the view says how many and how to read them;
  // a watched run's person has the whole page, and `more` counts what the model was not given
  const total = table.total ?? (table.truncated ? undefined : table.offset + table.rows.length);
  const rest = `run it again narrower${table.truncated ? ` or from offset ${String(table.offset + table.rows.length)}` : ''}`;
  const partial = (more > 0 && !reading.watched) || table.truncated
    ? partialNote({ unit: 'rows', offset: table.offset, shown: rows.length, ...(total === undefined ? {} : { total }), rest })
    : undefined;
  return { summary: seen, columns: table.columns.map((column) => column.name), rows, more, ...(partial === undefined ? {} : { partial }) };
}

/** Rows with the cells of the table's untrusted columns fenced (`untrusted.ts`): a text, or each text in a list or object. */
function fencedRows(table: ResultTable, rows: ResultTable['rows']): ResultTable['rows'] {
  const fenced = table.columns.flatMap((column, at) => (column.untrusted === true ? [{ at, what: column.label ?? column.name }] : []));
  if (fenced.length === 0) return rows;
  return rows.map((row) => {
    const out = [...row];
    for (const { at, what } of fenced) {
      const cell = out[at];
      if (cell !== undefined) out[at] = fenceUntrustedValue(cell, { what });
    }
    return out;
  });
}

/** How many rows a table holds, as the model reads it: "12 rows (more held back)". */
export function rowsLine(table: Pick<ResultTable, 'rows' | 'truncated'>): string {
  const count = table.rows.length === 1 ? '1 row' : `${String(table.rows.length)} rows`;
  return `${count}${table.truncated ? ' (more held back)' : ''}`;
}

// ─── Rules ────────────────────────────────────────────────────────────────────

/** Whether an action asks first: always for anything that is not a read, else when the view says so. */
export function confirmOf(mode: FnMode, declared: true | undefined): boolean {
  return mode !== 'read' || declared === true;
}

/** What follows an action by default: rows returned open a new level, a write refreshes, else a status line. */
export function deriveThen(mode: FnMode, returnsTable: boolean): ActionThen {
  if (returnsTable) { return 'open'; }
  return mode === 'read' ? 'status' : 'refresh';
}

/** A method, fn or arg name as a label: `mark_done` → "Mark done", `Task.archive` → "Archive", `owner_id` → "Owner ID". */
export function actionLabel(fn: string): string {
  const last = fn.split(/[/.]/).pop() ?? fn;
  return humanize(last) || fn;
}

