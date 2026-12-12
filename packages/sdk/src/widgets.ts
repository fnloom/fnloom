/**
 * Visuals and result tables for system authors: the pure pieces every side shares, so a fit or a row action means the
 * same thing in a system, the hub and the web app. (Widgets themselves, saved views with chips and presets, are the
 * bundled widgets system's, with their checks and authoring schema: `systems/widgets/shared`.)
 *
 * - **Visuals:** `visual(...)` declares a contribution to `HUB_VISUALS` with its shape, `channel(...)` one of its
 *   inputs. `resultFacts` is core's `columnFacts` with the gin facts of each column's type (`ginTypeFacts`);
 *   `rankedVisuals` is core's coverage-first `rankVisuals` over registry contributions.
 * - **Args:** `argsOf` a fn's args in order; `pagingOf` and `rangeOf` the paging and range args a view can drive.
 * - **Row actions and drill:** `rowActionOptions` the menu a row offers (with the derived `then`), `boundArgs` the args
 *   a click takes from a row, `returnsTable` whether a fn's declared return is a table.
 */
import {
  BUILT_IN_VISUALS, BUILT_IN_VISUAL_NAMES, ContributionDecl, HUB_VISUALS, Json, LocalName, ResultTable, actionLabel, columnFacts, confirmOf, deriveThen, rankVisuals,
  type GinTypeDef, type ColumnFacts, type ColumnKind, type FnMode, type PagingArgs, type QualifiedName, type RangeArgs, type ResultColumn, type ResultFacts,
  type RowAction, type RowActionOption, type VisualChannel, type VisualRank, type VisualShape, type VisualShapeInput,
} from '@fnloom/core';
import type { TypeScope } from '@aeye/gin';
import { z } from 'zod';
import { g, type GinType } from './gin.ts';
import { ginAs } from './zod-gin.ts';

export { HUB_VISUALS } from '@fnloom/core';

// ─── Visuals ──────────────────────────────────────────────────────────────────

/** What `channel()` takes besides the name, label and kinds: all optional (required and single by default). */
export interface ChannelOptions {
  readonly required?: boolean;
  readonly many?: boolean;
  /** The fewest columns a `many` channel needs. */
  readonly min?: number;
  /** The role its columns must have: a category wants a `group` key, a value a `measure`. */
  readonly role?: 'group' | 'measure';
  /** The column names an optional channel binds by default (case and separators ignored); none: any column it takes. */
  readonly names?: readonly string[];
  /** It holds keys matched up and never shown (ids), so an unreadable column (a uuid, a reference) may be bound. */
  readonly ref?: boolean;
}

/** One input of a visual: `channel('y', 'Value', ['integer', 'number'], { role: 'measure' })`; required and single unless said. */
export function channel(name: string, label: string, accepts: readonly ColumnKind[], options: ChannelOptions = {}): VisualChannel {
  return {
    name: LocalName.parse(name), label, accepts: [...accepts], required: options.required ?? true, many: options.many ?? false,
    ...(options.min === undefined ? {} : { min: options.min }), ...(options.role === undefined ? {} : { role: options.role }),
    ...(options.names === undefined ? {} : { names: [...options.names] }), ...(options.ref === undefined ? {} : { ref: options.ref }),
  };
}

/** What `visual()` takes: the visual's name, its switcher label and icon, and the data it draws. */
export interface VisualInput {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly icon?: string;
  readonly shape: VisualShapeInput;
}

/**
 * A visual this system adds to the hub's visual registry, for `system(name, { contributes: [visual(...)] })`. Its
 * component (and an optional veto) go in `client({ visuals: { [HUB_VISUALS]: { <name>: { component } } } })`.
 *
 * ```ts
 * visual({ name: 'waffle', label: 'Waffle', shape: { channels: [channel('itemName', 'Square', ['text'], { role: 'group' }), channel('value', 'Size', ['integer'], { role: 'measure' })], rows: { min: 1, max: 10 }, whole: true } })
 * ```
 */
export function visual(input: VisualInput): ContributionDecl {
  return ContributionDecl.parse({
    registry: HUB_VISUALS,
    name: input.name,
    label: input.label,
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.icon === undefined ? {} : { icon: input.icon }),
    shape: input.shape,
  });
}

/**
 * The visuals every result has (`BUILT_IN_VISUALS`: the table and the value cards) as the hub contributes them to
 * `HUB_VISUALS`, in registry order. The web app draws them. Every chart is a system's: the bundled widgets system
 * contributes the chart families (and bundles ECharts); other systems add theirs after.
 */
export const BUILT_IN_CONTRIBUTIONS: readonly ContributionDecl[] = BUILT_IN_VISUAL_NAMES.map((name) => {
  const builtIn = BUILT_IN_VISUALS[name];
  return ContributionDecl.parse({ registry: HUB_VISUALS, name, label: builtIn.label, description: builtIn.description, icon: builtIn.icon, shape: builtIn.shape });
});

const EnumOptions = z.object({ values: z.record(z.string(), Json) });
const BoundOptions = z.object({ min: z.number(), max: z.number() });

/** A type without its `optional` or `nullable` wrapper. */
function bare(type: GinTypeDef): GinTypeDef {
  const inner = type.name === 'optional' || type.name === 'nullable' ? type.generic?.['T'] : undefined;
  return inner === undefined ? type : bare(inner);
}

/** An enum type's values by label, or `undefined` when the type is not an enum. */
function enumValues(type: GinTypeDef): Record<string, Json> | undefined {
  const bareType = bare(type);
  if (bareType.name !== 'enum') { return undefined; }
  const parsed = EnumOptions.safeParse(bareType.options);
  return parsed.success ? parsed.data.values : undefined;
}

/**
 * What a column's gin type says that core can't read (core runs no gin): an enum's members and a number's declared
 * range. Pass it to `columnFacts` as `typeFacts`, or use `resultFacts`.
 */
export function ginTypeFacts(column: ResultColumn): Pick<ColumnFacts, 'members' | 'bound'> {
  if (column.type === undefined) { return {}; }
  const values = enumValues(column.type);
  if (values !== undefined) { return { members: Object.values(values).map((value) => (typeof value === 'string' ? value : JSON.stringify(value))) }; }
  const type = bare(column.type);
  const bound = type.name === 'num' ? BoundOptions.safeParse(type.options) : undefined;
  return bound?.success === true ? { bound: bound.data } : {};
}

/** A table's column facts with its columns' gin facts: what the widgets system attaches and the web recomputes. */
export function resultFacts(table: Pick<ResultTable, 'columns' | 'rows' | 'offset' | 'truncated'>): ResultFacts {
  return columnFacts(table, ginTypeFacts);
}

/** A visual a registry offers, as `rankedVisuals` reads it (`ContributionDecl`, `ContributionView`). */
export interface VisualContribution {
  readonly registry: string;
  readonly name: string;
  readonly label: string;
  /** What it draws, in a line (an authoring agent reads it beside the label). */
  readonly description?: string | undefined;
  readonly shape?: VisualShape | undefined;
}

/** A contribution that can draw a result, with its rank. */
export interface RankedVisual<E extends VisualContribution> {
  readonly entry: E;
  readonly rank: VisualRank;
}

/**
 * Every `HUB_VISUALS` contribution among `entries` that can draw a result, best first (core's `rankVisuals`: coverage,
 * then priority, then the entries' order). Contributions to other registries and ones without a shape are left out.
 */
export function rankedVisuals<E extends VisualContribution>(entries: readonly E[], facts: ResultFacts, table?: Pick<ResultTable, 'rows' | 'columns'>): RankedVisual<E>[] {
  const shaped = entries.flatMap((entry) => (entry.registry === HUB_VISUALS && entry.shape !== undefined ? [{ entry, shape: entry.shape }] : []));
  const byName = new Map(shaped.map((item) => [item.entry.name, item.entry]));
  return rankVisuals(shaped.map((item) => ({ name: item.entry.name, shape: item.shape })), facts, table).flatMap((rank) => {
    const entry = byName.get(rank.visual);
    return entry === undefined ? [] : [{ entry, rank }];
  });
}

// ─── Args and controls ────────────────────────────────────────────────────────

/** One argument of a fn's args type: its type (without an optional wrapper) and whether it must be given. */
export interface ArgInfo {
  readonly name: string;
  readonly type: GinTypeDef;
  /** Neither optional nor defaulted. */
  readonly required: boolean;
  /** It declares a default, so leaving it out still gives it a value. */
  readonly defaulted: boolean;
}

/** The args of a fn's args type, in order. A type that is not an object has none. */
export function argsOf(args: GinTypeDef): ArgInfo[] {
  return Object.entries(args.props ?? {}).map(([name, prop]) => {
    const optional = prop.type.name === 'optional';
    const inner = optional ? prop.type.generic?.['T'] ?? prop.type : prop.type;
    const defaulted = prop.default !== undefined;
    return { name, type: inner, required: !optional && !defaulted, defaulted };
  });
}

/** The args a buffered pager drives, when a source has both (`limit` and `offset`, as the database's query fns name them). */
export const WINDOW_ARGS: PagingArgs = { offset: 'offset', limit: 'limit' };

/** The source's paging args (`WINDOW_ARGS`, both whole-number args), or `undefined` when it doesn't page. */
export function pagingOf(args: GinTypeDef): PagingArgs | undefined {
  const found = new Map(argsOf(args).map((arg) => [arg.name, arg]));
  const numeric = (name: string): boolean => found.get(name)?.type.name === 'num';
  return numeric(WINDOW_ARGS.offset) && numeric(WINDOW_ARGS.limit) ? WINDOW_ARGS : undefined;
}

/** The pairs of arg names read as a range, first match wins: `from`/`to`, `start`/`end`, `after`/`before`, with any prefix. */
const RANGE_PAIRS: readonly (readonly [string, string])[] = [['from', 'to'], ['start', 'end'], ['after', 'before'], ['since', 'until']];

/**
 * The source's range args, which a range-claiming visual (time, calendar, timeline, finance) drives: the first pair of
 * date or timestamp args named `from`/`to`, `start`/`end`, `after`/`before` or `since`/`until`, alone or after a
 * shared prefix (`due_from`/`due_to`). `undefined` when there is none.
 */
export function rangeOf(args: GinTypeDef): RangeArgs | undefined {
  const dates = argsOf(args).filter((arg) => arg.type.name === 'date' || arg.type.name === 'timestamp').map((arg) => arg.name);
  const names = new Set(dates);
  for (const [from, to] of RANGE_PAIRS) {
    for (const name of dates) {
      const prefix = name === from ? '' : name.endsWith(`_${from}`) ? name.slice(0, -from.length) : undefined;
      if (prefix !== undefined && names.has(`${prefix}${to}`)) { return { from: name, to: `${prefix}${to}` }; }
    }
  }
  return undefined;
}

// ─── Actions and drill ────────────────────────────────────────────────────────

/** A fn a row could run: a method of the row's type or any fn a widget binds, with its mode, args and declared return. */
export interface RowFn {
  readonly fn: QualifiedName;
  readonly mode: FnMode;
  readonly args: GinTypeDef;
  /** Its declared return is a table (`returnsTable`), so its rows open as a new level. */
  readonly returnsTable: boolean;
}

/**
 * The actions a row offers: every row fn when the widget lists none, else the listed ones in their order, each
 * labelled (`actionLabel` unless relabelled), confirming when `confirmOf` says so, with its bound args, a form for the
 * args left (the form comes first; the confirm follows for anything above a read), and what follows: the widget's
 * `then`, else derived (`deriveThen`: rows returned open, a write refreshes, else a status line). A method's value
 * (`self`) is bound by the row's ref, so it never shows in the form. A listed action whose fn isn't among `rowFns`
 * is left out.
 */
export function rowActionOptions(rowFns: readonly RowFn[], actions: readonly RowAction[] | undefined): RowActionOption[] {
  const byFn = new Map(rowFns.map((rowFn) => [rowFn.fn, rowFn]));
  const chosen: Array<{ rowFn: RowFn; action: RowAction | undefined }> = actions === undefined
    ? rowFns.map((rowFn) => ({ rowFn, action: undefined }))
    : actions.flatMap((action) => { const rowFn = byFn.get(action.fn); return rowFn === undefined ? [] : [{ rowFn, action }]; });
  return chosen.map(({ rowFn, action }) => {
    const bind = action?.bind ?? {};
    const left = Object.fromEntries(Object.entries(rowFn.args.props ?? {}).filter(([name]) => name !== 'self' && !(name in bind)));
    return {
      fn: rowFn.fn,
      label: action?.label ?? actionLabel(rowFn.fn),
      mode: rowFn.mode,
      confirm: confirmOf(rowFn.mode, action?.confirm),
      bind: { ...bind },
      ...(Object.keys(left).length === 0 ? {} : { form: { ...rowFn.args, props: left } }),
      then: action?.then ?? deriveThen(rowFn.mode, rowFn.returnsTable),
    };
  });
}

/**
 * The args a click takes from a row (an action's or the drill's `bind`: arg → column), by column name. A column the
 * table lacks, or a row past its end, throws: the widget's check already refused such a binding.
 */
export function boundArgs(bind: Readonly<Record<string, string>>, table: Pick<ResultTable, 'columns' | 'rows'>, rowIndex: number): Record<string, Json> {
  const row = table.rows[rowIndex];
  if (row === undefined) { throw new Error(`Row ${String(rowIndex)} is not in the table (it has ${String(table.rows.length)}).`); }
  return Object.fromEntries(Object.entries(bind).map(([arg, column]) => {
    const index = table.columns.findIndex((c) => c.name === column);
    if (index < 0) { throw new Error(`Arg ${arg} binds column ${column}, which the table lacks.`); }
    return [arg, row[index] ?? null];
  }));
}

/** A gin type from its definition, in `scope` (the hub's or loaded types) or `g`. Throws a gin error when it doesn't parse. */
export function ginTypeOf(def: GinTypeDef, scope?: TypeScope): GinType {
  return (scope ?? g).parse(def);
}

let tableType: GinType | undefined;

/**
 * Whether a fn's declared return is a table: every value of it is a `ResultTable` (gin `compatible`), so the chat routes
 * it to the result view (`RESULT_TABLE_ROUTING`) and a widget may draw from it. A return that names a type `scope`
 * doesn't know is not a table.
 */
export function returnsTable(returns: GinTypeDef, scope?: TypeScope): boolean {
  tableType ??= ginAs(ResultTable);
  try {
    return tableType.compatible(ginTypeOf(returns, scope), undefined, scope);
  } catch {
    return false;
  }
}
