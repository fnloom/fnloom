/**
 * Visuals (widget pass, after product's query-visuals design): the built-in families every result can be drawn with,
 * the column facts a fit is judged on, and product's coverage-first ranking. All of it is declared data and pure
 * functions, so the hub, the widgets system's authoring agent and the browser judge a fit and rank visuals the same way
 * without running a system's code.
 *
 * - **Facts:** `columnFacts` works out, once per result held, what each column is (numeric, temporal, categorical, an
 *   opaque key that is never drawn), its role (a source's declared `ResultColumn.role` wins, else derived), its
 *   distinct count, nulls and range. A source may add role and key; gin facts (enum members, bounds) come from the
 *   caller's `typeFacts`, since core does not run gin.
 * - **Ranking:** `rankVisuals` binds each visual's channels to columns, checks its rules, and orders the fits by
 *   coverage (distinct columns bound to a channel; a tooltip does not count), then priority (band plus terms), then
 *   registry order. Visuals that can't draw the data are left out (hidden, not greyed).
 * - **Built-in visuals:** `BUILT_IN_VISUALS` is only what every result needs, widgets or not: the table and the value
 *   cards, which the web app draws. Every chart belongs to the widgets system (`systems/widgets/shared/charts.ts`),
 *   which contributes them with the same `VisualShape` and bundles ECharts; any other system may add its own.
 *
 * Browser maths over rows (a histogram's bins, a boxplot's quartiles, a pie's "Other") runs only when the result is
 * whole (`ResultFacts.whole`); otherwise the visual is not offered and the agent writes an aggregate query.
 */
import { z } from 'zod';
import { LocalName, type Json } from './primitives.ts';
import {
  COLUMN_KINDS, ColumnKind, ColumnRole, VisualShape, type PriorityBand, type PriorityTerm, type ResultColumn, type ResultTable, type VisualChannel,
  type VisualRule, type VisualStyle,
} from './registries.ts';

/** The hub's visual registry: every visual any system draws a `ResultTable` with. */
export const HUB_VISUALS = 'hub/visuals';

// ─── Column facts ─────────────────────────────────────────────────────────────

/** What one column is, worked out over the rows held (`columnFacts`). */
export const ColumnFacts = z.object({
  name: z.string().min(1),
  kind: ColumnKind,
  /** The source's declared role, else derived: a number is a measure, text or a date a group key, the rest attributes. */
  role: ColumnRole,
  numeric: z.boolean(),
  temporal: z.boolean(),
  /** A calendar day (drawn in UTC on a time axis), not an instant. */
  day: z.boolean(),
  categorical: z.boolean(),
  /** The row's declared key (`ResultColumn.key`). */
  key: z.boolean(),
  /**
   * Nothing a person reads (uuid values, a key the platform minted, a reference to another row): never drawn, bound or
   * counted. It stays in the rows, so a drill or an action can still say which row was clicked.
   */
  opaque: z.boolean(),
  /** Distinct values among the rows held (evidence about what is in hand, not a claim about the whole result). */
  distinct: z.number().int().min(0),
  /** The share of the rows held whose value is null, 0 to 1. */
  nulls: z.number().min(0).max(1),
  /** Every value held is a number at or above 0. */
  nonNegative: z.boolean(),
  min: z.union([z.number(), z.string()]).optional(),
  max: z.union([z.number(), z.string()]).optional(),
  /** The range its type declares (a percentage's 0 to 100), from the caller's gin facts. */
  bound: z.object({ min: z.number(), max: z.number() }).optional(),
  /** The members its type declares (an enum's), from the caller's gin facts. */
  members: z.array(z.string()).optional(),
});
export type ColumnFacts = z.infer<typeof ColumnFacts>;

/** Every column's facts, how many rows are held, and whether they are the whole result (no page before or after). */
export const ResultFacts = z.object({ columns: z.array(ColumnFacts), rows: z.number().int().min(0), whole: z.boolean() });
export type ResultFacts = z.infer<typeof ResultFacts>;

/** What a column's gin type says that core can't read itself (it runs no gin): an enum's members, a declared range. */
export type TypeFacts = (column: ResultColumn) => Pick<ColumnFacts, 'members' | 'bound'>;

const NUMERIC_KINDS: ReadonlySet<ColumnKind> = new Set(['integer', 'number']);
const TEMPORAL_KINDS: ReadonlySet<ColumnKind> = new Set(['date', 'datetime']);
const CATEGORICAL_KINDS: ReadonlySet<ColumnKind> = new Set(['text', 'boolean']);
/** An anchored canonical uuid: a value that only contains one (a url, a path) is not one. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The role a column takes when its source declares none. */
function derivedRole(kind: ColumnKind): ColumnRole {
  if (NUMERIC_KINDS.has(kind)) { return 'measure'; }
  return TEMPORAL_KINDS.has(kind) || CATEGORICAL_KINDS.has(kind) ? 'group' : 'attribute';
}

/** The smaller or larger of two comparable values (numbers, or ISO dates and text). */
function extreme(a: number | string | undefined, b: number | string, pick: 'min' | 'max'): number | string {
  if (a === undefined) { return b; }
  if (typeof a !== typeof b) { return a; }
  return (pick === 'min' ? b < a : b > a) ? b : a;
}

/**
 * Each column's facts over the rows held, in one pass. Facts are evidence about what is in hand: a buffered pager
 * works them out again over the widest buffer it holds, so the columns offered don't change between windows.
 */
export function columnFacts(table: Pick<ResultTable, 'columns' | 'rows' | 'offset' | 'truncated'> & Partial<Pick<ResultTable, 'records' | 'titles'>>, typeFacts?: TypeFacts): ResultFacts {
  // a stored type's declared ref (not the row's own id) in a table of records, or one that names what refs name: its
  // cells read as the names of what they point at, so the table shows it
  const declaredRef = (column: ResultColumn): boolean => column.ref !== undefined && column.key !== true && (table.records !== undefined || table.titles !== undefined);
  const columns = table.columns.map((column, index): ColumnFacts => {
    const seen = new Set<string>();
    let nulls = 0; let uuids = 0; let values = 0; let nonNegative = true;
    let min: number | string | undefined; let max: number | string | undefined;
    for (const row of table.rows) {
      const value: Json | undefined = row[index];
      if (value === null || value === undefined) { nulls += 1; continue; }
      values += 1;
      seen.add(typeof value === 'object' ? JSON.stringify(value) : String(value));
      if (typeof value === 'string' && UUID_PATTERN.test(value)) { uuids += 1; }
      if (typeof value === 'number' || typeof value === 'string') { min = extreme(min, value, 'min'); max = extreme(max, value, 'max'); }
      if (typeof value !== 'number' || value < 0) { nonNegative = false; }
    }
    const kind = column.kind;
    const key = column.key === true;
    const opaque = kind === 'uuid' || (values > 0 && uuids === values) || (column.ref !== undefined && !declaredRef(column)) || kind === 'binary';
    return {
      name: column.name, kind, role: column.role ?? derivedRole(kind),
      numeric: NUMERIC_KINDS.has(kind), temporal: TEMPORAL_KINDS.has(kind), day: kind === 'date', categorical: CATEGORICAL_KINDS.has(kind),
      key, opaque, distinct: seen.size, nulls: table.rows.length === 0 ? 0 : nulls / table.rows.length, nonNegative: nonNegative && values > 0,
      ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }),
      ...(typeFacts?.(column) ?? {}),
    };
  });
  return { columns, rows: table.rows.length, whole: table.offset === 0 && !table.truncated };
}

// ─── Ranking ──────────────────────────────────────────────────────────────────

/** Channel name → the columns bound to it, in order. */
export const VisualBinding = z.record(LocalName, z.array(z.string().min(1)).min(1));
export type VisualBinding = z.infer<typeof VisualBinding>;

/** A visual that can draw a result: its default binding, its coverage and priority, the styles that fit, and why. */
export const VisualRank = z.object({
  visual: LocalName,
  coverage: z.number().int().min(0),
  priority: z.number(),
  bind: VisualBinding,
  /** The styles of the visual that fit, the default first. */
  styles: z.array(LocalName).min(1),
  /** One phrase per rule that counted, for the switcher's tooltip and tests. */
  because: z.array(z.string()),
});
export type VisualRank = z.infer<typeof VisualRank>;

/** A visual as ranking sees it: its registry name and declared shape (registry order is the array order). */
export interface RankedEntry {
  readonly name: string;
  readonly shape: VisualShape;
}

/** Each priority band's base (product's bands). */
export const PRIORITY_BAND_BASE: Readonly<Record<PriorityBand, number>> = { floor: 0, structural: 10, encoded: 20, 'time-encoded': 30 };

/** Each priority term's weight, and why it is there. */
export const PRIORITY_TERM_WEIGHT: Readonly<Record<PriorityTerm, number>> = {
  /** A date key reads as a time series before it reads as a pie. */
  'temporal-key': 15,
  /** Few categories (at most `LOW_CARDINALITY_MAX`) fit a phone-width axis. */
  'low-cardinality': 10,
  /** A key with declared members is a real category, not free text. */
  'enum-key': 8,
  /** More than half of a bound column is empty. */
  'high-null': -10,
  /** More slices than `PART_TO_WHOLE_COMFORT` stop comparing well as angles. */
  'many-categories': -10,
};

/** The most categories that still fit a phone-width axis. */
export const LOW_CARDINALITY_MAX = 8;
/** The slice count a pie still compares well at; above it the pie takes `many-categories`. */
export const PART_TO_WHOLE_COMFORT = 5;
/** The share of nulls above which a bound column counts as `high-null`. */
export const HIGH_NULL_SHARE = 0.5;

/** The columns a result's visuals may bind: every column a person reads, or every column when none is readable. */
function informative(facts: ResultFacts): ColumnFacts[] {
  return facts.columns.filter((column) => !column.opaque);
}

/** Whether a column can be bound to a channel. */
function takes(channel: VisualChannel, column: ColumnFacts): boolean {
  return channel.accepts.includes(column.kind) && (channel.role === undefined || channel.role === column.role);
}

/**
 * Whether a column would split nothing as an optional grouping (a series or lane): one value per row, as free text
 * (a note's body) has, makes a group per row, a legend of every value and bars pushed off their labels.
 */
function splitsNothing(channel: VisualChannel, column: ColumnFacts, rows: number): boolean {
  return !channel.required && channel.role === 'group' && rows > 1 && column.distinct >= rows;
}

/** A column or channel name as `names` compare it: lower case, without `_`, `-` or spaces. */
function nameKey(name: string): string {
  return name.toLowerCase().replace(/[\s_-]/g, '');
}

/** Whether a channel with default `names` may take a column by default (any column when it has none). */
function named(channel: VisualChannel, column: ColumnFacts): boolean {
  return channel.names === undefined || channel.names.some((name) => nameKey(name) === nameKey(column.name));
}

/**
 * The default binding of a shape's channels over the readable columns (and, for a `ref` channel, every column), or
 * why it has none. A channel with `names` takes only a column so named.
 */
function defaultBinding(shape: VisualShape, readable: readonly ColumnFacts[], rows: number, all: readonly ColumnFacts[] = readable): VisualBinding | string {
  const bind: VisualBinding = {};
  const used = new Set<string>();
  for (const channel of shape.channels) {
    const columns = channel.ref === true ? all : readable;
    const free = columns.filter((column) => !used.has(column.name) && takes(channel, column) && named(channel, column) && !splitsNothing(channel, column, rows)).map((column) => column.name);
    const picked = channel.many ? free : free.slice(0, 1);
    if (picked.length < (channel.many ? channel.min ?? 1 : 1)) {
      if (channel.required) { return `No column fits ${channel.label} (${channel.accepts.join(', ')}).`; }
      continue;
    }
    const [first, ...rest] = picked;
    if (first === undefined) { continue; }
    bind[channel.name] = [first, ...rest];
    for (const name of picked) { used.add(name); }
  }
  return bind;
}

/** The facts of the columns bound to a channel. */
function bound(bind: VisualBinding, channel: string, facts: ResultFacts): ColumnFacts[] {
  return (bind[channel] ?? []).flatMap((name) => facts.columns.filter((column) => column.name === name));
}

/** Why a rule fails for a binding, or `undefined` when it holds. */
function ruleProblem(rule: VisualRule, bind: VisualBinding, facts: ResultFacts, rows: readonly (readonly Json[])[] | undefined, columns: readonly ResultColumn[] | undefined): string | undefined {
  switch (rule.rule) {
    case 'distinct': {
      const columns = bound(bind, rule.channel, facts);
      if (columns.some((column) => column.distinct > rule.max)) { return `${rule.channel} has more than ${String(rule.max)} values.`; }
      return rule.min !== undefined && columns.some((column) => column.distinct < (rule.min ?? 0)) ? `${rule.channel} has fewer than ${String(rule.min)} values.` : undefined;
    }
    case 'non-negative':
      return bound(bind, rule.channel, facts).every((column) => column.nonNegative) ? undefined : `${rule.channel} has values below 0.`;
    case 'bounded':
      return bound(bind, rule.channel, facts).every((column) => column.bound !== undefined) || bind['max'] !== undefined ? undefined : `${rule.channel} has no known range.`;
    case 'distinct-columns': {
      const names = rule.channels.flatMap((channel) => bind[channel] ?? []);
      return new Set(names).size === names.length ? undefined : `${rule.channels.join(' and ')} need different columns.`;
    }
    case 'links': {
      if (rows === undefined || columns === undefined) { return undefined; }
      const at = (channel: string): number => columns.findIndex((column) => column.name === bind[channel]?.[0]);
      const from = at(rule.from); const to = at(rule.to);
      if (from < 0 || to < 0) { return `${rule.to} must name values of ${rule.from}.`; }
      const keys = new Set(rows.map((row) => JSON.stringify(row[from] ?? null)));
      return rows.every((row) => row[to] === null || keys.has(JSON.stringify(row[to] ?? null))) ? undefined : `${rule.to} names values that are not ${rule.from} values.`;
    }
  }
}

/** The priority terms that apply to a binding, and the score they add to the shape's band. */
function priorityOf(shape: VisualShape, bind: VisualBinding, facts: ResultFacts): { priority: number; because: string[] } {
  const columns = Object.values(bind).flat().flatMap((name) => facts.columns.filter((column) => column.name === name));
  const groups = columns.filter((column) => column.role === 'group');
  const applies: Readonly<Record<PriorityTerm, boolean>> = {
    'temporal-key': groups.some((column) => column.temporal),
    'low-cardinality': groups.length > 0 && groups.every((column) => column.distinct <= LOW_CARDINALITY_MAX),
    'enum-key': groups.some((column) => column.members !== undefined),
    'high-null': columns.some((column) => column.nulls > HIGH_NULL_SHARE),
    'many-categories': groups.some((column) => column.distinct > PART_TO_WHOLE_COMFORT),
  };
  const terms = shape.priority.terms.filter((term) => applies[term]);
  return {
    priority: PRIORITY_BAND_BASE[shape.priority.band] + terms.reduce((sum, term) => sum + PRIORITY_TERM_WEIGHT[term], 0),
    because: terms.map((term) => `${term} (${String(PRIORITY_TERM_WEIGHT[term])})`),
  };
}

/**
 * Why one style can't draw a binding, or `[]` when it can: a `whole` style over one page, a channel it `needs` left
 * unbound, a channel binding fewer or more columns than its `columns` allow, or one of its own `rules` failing. The
 * widgets system's checks and ranking use this one judgement, so a style picker never offers one that can't draw.
 */
export function styleProblems(style: VisualStyle, bind: VisualBinding, facts: ResultFacts, table?: Pick<ResultTable, 'rows' | 'columns'>): string[] {
  const problems: string[] = [];
  if (style.whole === true && !facts.whole) { problems.push(`style ${style.name} only draws a whole result.`); }
  for (const channel of style.needs ?? []) {
    if (bind[channel] === undefined) { problems.push(`style ${style.name} needs ${channel} bound.`); }
  }
  for (const [channel, count] of Object.entries(style.columns ?? {})) {
    const bound = bind[channel]?.length ?? 0;
    if (count.min !== undefined && bound < count.min) { problems.push(`style ${style.name} needs at least ${String(count.min)} ${channel} columns.`); }
    if (count.max !== undefined && bound > count.max) { problems.push(count.max === 0 ? `style ${style.name} draws no ${channel}.` : `style ${style.name} draws at most ${String(count.max)} ${channel} columns.`); }
  }
  for (const rule of style.rules ?? []) {
    const problem = ruleProblem(rule, bind, facts, table?.rows, table?.columns);
    if (problem !== undefined) { problems.push(`style ${style.name}: ${problem}`); }
  }
  return problems;
}

/** The styles of a shape that fit a binding and a result, the default first. */
function fittingStyles(shape: VisualShape, bind: VisualBinding, facts: ResultFacts, table?: Pick<ResultTable, 'rows' | 'columns'>): string[] {
  return shape.styles.filter((style) => styleProblems(style, bind, facts, table).length === 0).map((style) => style.name);
}

/**
 * Whether a shape can draw a result with a binding, and why not: every required channel bound to columns of kinds it
 * takes, the row count in range, a whole result for a `whole` visual, and every rule holding. `rows`/`columns` let
 * the `links` rule look at values (browser maths over a held result); without them it is not judged.
 */
export function bindingProblems(shape: VisualShape, bind: VisualBinding, facts: ResultFacts, table?: Pick<ResultTable, 'rows' | 'columns'>): string[] {
  const problems: string[] = [];
  for (const channel of shape.channels) {
    const names = bind[channel.name] ?? [];
    if (names.length === 0) { if (channel.required) { problems.push(`${channel.label} is not bound.`); } continue; }
    if (!channel.many && names.length > 1) { problems.push(`${channel.label} takes one column.`); }
    if (channel.many && names.length < (channel.min ?? 1)) { problems.push(`${channel.label} needs at least ${String(channel.min ?? 1)} columns.`); }
    for (const name of names) {
      const column = facts.columns.find((c) => c.name === name);
      if (column === undefined) { problems.push(`${channel.label}: there is no column ${name}.`); continue; }
      if (column.opaque && channel.ref !== true) { problems.push(`${channel.label}: ${name} holds nothing a person reads.`); }
      if (!channel.accepts.includes(column.kind)) { problems.push(`${channel.label}: ${name} is ${column.kind}, not ${channel.accepts.join(' or ')}.`); }
    }
  }
  if (facts.rows < shape.rows.min) { problems.push(`Needs at least ${String(shape.rows.min)} rows.`); }
  if (shape.rows.max !== undefined && facts.rows > shape.rows.max && shape.size === undefined) { problems.push(`Draws at most ${String(shape.rows.max)} rows.`); }
  if (shape.whole && !facts.whole) { problems.push('Only draws a whole result, and this is one page of it.'); }
  for (const rule of shape.rules) {
    const problem = ruleProblem(rule, bind, facts, table?.rows, table?.columns);
    if (problem !== undefined) { problems.push(problem); }
  }
  return problems;
}

/**
 * Every visual that can draw a result, best first (product's order): coverage (distinct readable columns bound), then
 * priority, then registry order, so the order is total and stable. A visual that can't draw the data is left out; a
 * client's veto removes one afterwards, never reorders. The table binds every readable column, so a chart beats it
 * only by drawing as much of the result.
 */
export function rankVisuals(entries: readonly RankedEntry[], facts: ResultFacts, table?: Pick<ResultTable, 'rows' | 'columns'>): VisualRank[] {
  const readable = informative(facts);
  const ranked = entries.flatMap((entry, index) => {
    const bind = defaultBinding(entry.shape, readable.length > 0 ? readable : facts.columns, facts.rows, facts.columns);
    if (typeof bind === 'string' || bindingProblems(entry.shape, bind, facts, table).length > 0) { return []; }
    const styles = fittingStyles(entry.shape, bind, facts, table);
    const [first, ...rest] = styles;
    if (first === undefined) { return []; }
    const { priority, because } = priorityOf(entry.shape, bind, facts);
    const coverage = new Set(Object.values(bind).flat().filter((name) => readable.some((column) => column.name === name))).size;
    return [{ rank: { visual: entry.name, coverage, priority, bind, styles: [first, ...rest], because: [`covers ${String(coverage)}`, ...because] }, index }];
  });
  return ranked.sort((a, b) => b.rank.coverage - a.rank.coverage || b.rank.priority - a.rank.priority || a.index - b.index).map((entry) => entry.rank);
}

// ─── The built-in visuals ─────────────────────────────────────────────────────

const NUM: ColumnKind[] = ['integer', 'number'];

/** One channel, required and single unless said. */
function ch(name: string, label: string, accepts: readonly ColumnKind[], options: Partial<Pick<VisualChannel, 'required' | 'many' | 'min' | 'role'>> = {}): VisualChannel {
  return { name, label, accepts: [...accepts], required: options.required ?? true, many: options.many ?? false, ...(options.min === undefined ? {} : { min: options.min }), ...(options.role === undefined ? {} : { role: options.role }) };
}

/**
 * The visuals every result has, widgets or not: the table and the value cards, in registry order. Every chart is the
 * widgets system's (`systems/widgets/shared/charts.ts`), contributed to `HUB_VISUALS` while it is connected.
 */
export const BUILT_IN_VISUAL_NAMES = ['table', 'value'] as const;
export const BuiltInVisualName = z.enum(BUILT_IN_VISUAL_NAMES);
export type BuiltInVisualName = z.infer<typeof BuiltInVisualName>;

/** A built-in visual: its switcher label and icon, one line about it, and its declared shape. */
export interface BuiltInVisual {
  readonly label: string;
  readonly icon: string;
  readonly description: string;
  readonly shape: VisualShape;
}

/** The app's own visuals: the hub contributes them to `HUB_VISUALS`, and the web app draws them (DOM, not ECharts). */
export const BUILT_IN_VISUALS: Readonly<Record<BuiltInVisualName, BuiltInVisual>> = {
  table: {
    label: 'Table', icon: 'table', description: 'Every readable column and row, sortable and paged; cards on a phone.',
    shape: VisualShape.parse({
      channels: [ch('columns', 'Columns', COLUMN_KINDS, { required: false, many: true })], rows: { min: 0 }, whole: false, size: 'window', pageSize: 10,
      styles: [{ name: 'table', label: 'Table' }, { name: 'compact', label: 'Compact' }, { name: 'cards', label: 'Cards' }], priority: { band: 'floor', terms: [] },
    }),
  },
  value: {
    label: 'Value', icon: 'hash', description: 'One to four rows of numbers as cards, each titled by a text column or named by its column.',
    shape: VisualShape.parse({
      // numbers are the headline (product's kpi): text is never a card's value, only its title
      channels: [ch('value', 'Values', NUM, { many: true, role: 'measure' }), ch('title', 'Title', ['text'], { required: false })], rows: { min: 1, max: 4 }, whole: true,
      styles: [{ name: 'cards', label: 'Cards' }, { name: 'single', label: 'Single' }], priority: { band: 'encoded', terms: [] },
    }),
  },
};

/** The built-in visuals as ranking takes them, in registry order. */
export const BUILT_IN_ENTRIES: readonly RankedEntry[] = BUILT_IN_VISUAL_NAMES.map((name) => ({ name, shape: BUILT_IN_VISUALS[name].shape }));

/** How many colours the categorical chart palette has (`--chart-1` … `--chart-8` in the web app's tokens). */
export const CHART_PALETTE_SIZE = 8;
