/**
 * The shapes every query source shares (`@fnloom/sdk/query`), zod first: the hub's own data (`hub/records_*`, "Hub data
 * query") and the database system answer the same fns with the same args and results, so a model that learned one
 * knows the other. A source is where data lives: `hub` (the hub's stored records) or a database instance (`main`).
 *
 * - **The saved query** (`QueryPayload`): an `@aeye/query` query over the source's types, kept as a fn. Payloads
 *   saved before sources were named carry `instance` instead of `source`; they read the same (`QueryPayload` takes
 *   either and gives `source`).
 * - **What the model reads**: the run of a saved query (`QueryRun`), the authoring answer (`QueryAnswer`), and the
 *   types of a source under a character budget (`TypesArgs` → `TypesAnswer`, see `types-fn.ts`).
 */
import { a } from '@aeye/schema';
import { FnNameValue, Json } from '@fnloom/core';
import { z } from 'zod';
import { ResultBlock, ResultFn } from '../results.ts';

/** The source name of the hub's own data. */
export const HUB_SOURCE = 'hub';

// ─── The saved query ─────────────────────────────────────────────────────────

/** How a generated fn's query is built (`@aeye/query`'s `TableFnOp`, which `toTableFnOp` turns it back into): JSON, so it is stored and rebuilt. */
export const TableFnOpSchema = z.object({
  kind: z.enum([
    'create', 'update', 'updateWhere', 'remove', 'removeWhere', 'selectOne', 'selectPage',
    'countBy', 'stats', 'buckets', 'exists', 'findOrCreate', 'childrenOf', 'countPerParent', 'derived',
  ]),
  table: z.string().min(1),
  column: z.string().min(1).optional(),
  child: z.string().min(1).optional(),
  bucket: z.enum(['day', 'week', 'month']).optional(),
  derived: z.array(z.string().min(1)).optional(),
});
export type TableFnOpValue = z.infer<typeof TableFnOpSchema>;

/** What a generated query fn was made from: its op, and the hash of its table's schema then. */
export const GeneratedFrom = z.object({
  op: TableFnOpSchema,
  hash: z.string().min(1).describe('The table schema hash (`tableSchemaHash`) it was generated for.'),
});
export type GeneratedFrom = z.infer<typeof GeneratedFrom>;

/** The saved query's fields, as stored now. */
const PayloadFields = z.object({
  /** Where the data lives: `hub` (the hub's stored records) or a database instance (`main`). */
  source: z.string().min(1),
  /** What it answers, in words: what the model matches later requests against. */
  description: z.string().min(1),
  /** The query, as `@aeye/query` JSON (`{ kind: 'select', … }`). */
  query: Json,
  /** Output columns a caller may sort by (`sort` arg); empty for none. */
  sorters: z.array(z.string().min(1)),
  /** Whether it returns a list of rows that pages with `limit` / `offset`. */
  list: z.boolean(),
  /** Params a caller may leave out, bound as NULL (no filter, no change); every other param is required. */
  optional: z.array(z.string().min(1)).optional(),
  /** Set when a source's generated fns made it: what it was generated from, so it is rebuilt when the table changes. */
  generated: GeneratedFrom.optional(),
  /**
   * The schema hash of each type it reads, when it was saved (hub data: `typeHash`), so a query whose types changed is
   * known as stale; absent on a query saved before (the database system rebuilds generated ones by `generated.hash`).
   */
  types: z.record(z.string(), z.string()).optional(),
});

/**
 * A saved query: an `@aeye/query` query over a source's types, and how callers may page and sort it. A payload saved
 * before sources were named says `instance` (the database instance): it is read as `source`.
 */
export const QueryPayload = z.preprocess((value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || 'source' in value || !('instance' in value)) { return value; }
  // the same fields, `instance` named `source`
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key === 'instance' ? 'source' : key, field]));
}, PayloadFields);
export type QueryPayload = z.infer<typeof PayloadFields>;

/**
 * A saved query as a fn kind declares its payload (what the hub checks a saved fn's payload against): `source`, or
 * `instance` on a query saved before sources were named, so both stay valid; read it with `QueryPayload`.
 */
export const QueryPayloadStored = PayloadFields.extend({
  source: PayloadFields.shape.source.optional(),
  /** The database instance, on a query saved before sources were named (read as `source`). */
  instance: z.string().min(1).optional(),
});

/** A sort a caller asks for. */
export const SortArg = z.array(z.object({ column: z.string().min(1), dir: z.enum(['asc', 'desc']) }));
export type SortArg = z.infer<typeof SortArg>;

/** A query's param values, by param name (`{ "status": "paid" }`). */
export const ParamValues = z.record(z.string(), Json);
export type ParamValues = z.infer<typeof ParamValues>;

// ─── What the model reads ────────────────────────────────────────────────────

/** The source a fn ran on: its name (`hub`, `main`), its label for people, and the SQL dialect it speaks. */
export const SourceInfo = z.object({
  source: z.string(),
  label: z.string(),
  // the SQL dialect when the hub runs the query itself (its own records); a query source system compiles its own
  dialect: z.enum(['sqlite', 'postgres', 'sqlserver']).optional(),
});
export type SourceInfo = z.infer<typeof SourceInfo>;

/** How a query was come by. */
export const QueryHow = z.enum(['reused', 'created', 'edited']);
export type QueryHow = z.infer<typeof QueryHow>;

/** Where a write stands with its approval. */
export const ApprovalState = z.object({
  run: z.string().describe('The run waiting for approval.'),
  state: z.enum(['waiting', 'approved', 'declined']),
  says: z.string().describe('What happens now, in words.'),
});
export type ApprovalState = z.infer<typeof ApprovalState>;

/** What `run_query` gives: the source, the fn, the query as it ran, and its result or where its approval is. */
export const QueryRun = z.object({
  source: SourceInfo,
  fn: ResultFn,
  query: z.object({
    sql: z.string().describe('The SQL it runs, readable.'),
    structured: Json.describe('The `@aeye/query` JSON, to change it with edit_query.'),
    params: ParamValues.describe('The values it ran with.'),
    writes: z.boolean(),
  }),
  result: ResultBlock.optional(),
  approval: ApprovalState.optional(),
  /** Things to know about how it ran (a join on a field with no declared ref, so no index helps it). */
  notes: z.array(z.string()).optional(),
});
export type QueryRun = z.infer<typeof QueryRun>;

/**
 * A query the agent wrote, before it is checked and saved, as the model writes it (the authoring agent's draft extends
 * it with `query` typed by the loaded types and this request's `args`).
 */
export const QueryDraft = a.object({
  name: a.string().pattern(/^[a-z][a-z0-9_]{0,47}$/).describe('A snake_case name (`overdue_invoices`); it is saved as a fn of its source (`database/main.overdue_invoices`, `hub/data.overdue_invoices`).'),
  title: a.string().min(1).describe('A short title (`Overdue invoices`).'),
  description: a.string().min(1).describe('One sentence: what it returns (or changes) and what its params are for, in the exact type and field names it uses. Later requests are matched against it.'),
  query: a.json().describe('The query as `@aeye/query` JSON (`{ "kind": "select", … }`).'),
  sorters: a.array(a.string().min(1)).optional().describe('Output columns a caller may sort by.'),
});
export type QueryDraft = a.infer<typeof QueryDraft>;

/** What the draft check says about a draft: whether it runs here, its SQL and signature, or what to fix. */
export const QueryCheck = z.object({
  ok: z.boolean(),
  problems: z.array(z.string()).describe('Each problem, with what to change; empty when `ok`.'),
  sql: z.string().optional().describe('The SQL it would run.'),
  signature: z.string().optional().describe('The fn it would be, as one line: its args and what it returns.'),
  writes: z.boolean().optional(),
  /** What runs but is worth knowing (a join on an unindexed field). */
  notes: z.array(z.string()).optional(),
});
export type QueryCheck = z.infer<typeof QueryCheck>;

/** A query the authoring agent kept as a fn. */
export const SavedQueryRef = z.object({
  /** The saved fn (`database/main.overdue_invoices`); a fn name, so the model reads it as its tools spell it. */
  fn: FnNameValue,
  signature: z.string(),
  version: z.number().int().min(1).describe('1 for a new query; more when an edit replaced an earlier version (kept in its history).'),
  created: z.boolean(),
});
export type SavedQueryRef = z.infer<typeof SavedQueryRef>;

/**
 * The query fn an authoring fn answered with (`get_query`, `edit_query`): the SDK's authored-fn answer (its version,
 * what it does, how to call it again) with its name and signature as a result names them, and how it was come by.
 */
export const QueryAnswerFn = ResultFn.extend({
  version: z.number().int().min(1).describe('1 for a new query; more after edits (the old versions are kept).'),
  about: z.string().describe('What it returns or changes, in one sentence.'),
  call: z.string().describe('How to call it again directly, with the args of this request.'),
  how: QueryHow,
  why: z.string().min(1).describe('Why this query: the saved one that fit, or what was written or changed.'),
});
export type QueryAnswerFn = z.infer<typeof QueryAnswerFn>;

/**
 * What `get_query` and `edit_query` answer with: the saved query's run (the source, the query as it ran, and its
 * result or where its approval is) and its fn with how and why. Never the authoring agent's working context.
 */
export const QueryAnswer = QueryRun.extend({ fn: QueryAnswerFn });
export type QueryAnswer = z.infer<typeof QueryAnswer>;

/**
 * `drill_down`'s args: a saved grouped read, the args it ran with, and the group clicked (each group key column's
 * value), with the page of the rows behind it. A result table of a query that can be drilled into says so
 * (`ResultTable.drill`), with these args but the group and the page.
 */
export const DrillArgs = z.object({
  fn: z.string().min(1).describe('The saved query fn whose result was clicked (`database/main.orders_by_status`, `hub/data.tasks_per_state`).'),
  args: z.record(z.string(), Json).optional().describe('The args it ran with: its params (no paging or sort).'),
  group: z.record(z.string(), Json).describe('The clicked group: the value of each group key column, by column name.'),
  limit: z.number().int().min(1).optional().describe('How many rows (the page size when empty).'),
  offset: z.number().int().min(0).optional().describe('How many rows to skip, for the next page.'),
});
export type DrillArgs = z.infer<typeof DrillArgs>;

// ─── The types fn ────────────────────────────────────────────────────────────

/** The most characters a `types` answer may take when the hub's admin setting says nothing. */
export const TYPES_BUDGET_DEFAULT = 50_000;
/** The fewest characters a `types` call may ask for. */
export const TYPES_BUDGET_MIN = 1_000;

/** `types`'s args: where (none: everywhere the person may look), which types and fields, and how many characters. */
export const TypesArgs = z.object({
  source: z.string().min(1).optional().describe('Where to look: `hub` for the hub\'s data, or a database instance (`main`). Leave it out to see where all the data lives: the hub\'s data and every database you may use, grouped by where it lives.'),
  types: z.array(z.string().min(1)).max(50).optional().describe('Only these types, by the names a `types` answer gave (`tasks.Task`, `orders`): their fields with every detail.'),
  fields: z.array(z.string().min(1)).max(200).optional().describe('Only these fields, as `<type>.<field>` (`tasks.Task.due`), or field names alone with one type in `types`.'),
  budget: z.number().int().min(TYPES_BUDGET_MIN).optional().describe('The most characters the answer may take (50,000 when empty; capped by the hub\'s admin setting).'),
});
export type TypesArgs = z.infer<typeof TypesArgs>;

/** How much a `types` answer shows: 1 every detail, 2 fields with their kinds, 3 field names, 4 types only. */
export const TypesLevel = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
export type TypesLevel = z.infer<typeof TypesLevel>;

/** A call of `types` that would show more, and what it would give. */
export const TypesMore = z.object({
  args: TypesArgs.omit({ budget: true }),
  gives: z.string(),
});
export type TypesMore = z.infer<typeof TypesMore>;

/** One place data lives, as a `types` answer lists it: the hub's data or a database, and what may change there. */
export const TypesPlace = z.object({
  source: z.string().describe('What `source` args take for it: `hub`, or the database instance (`main`).'),
  label: z.string(),
  kind: z.enum(['hub', 'database']),
  types: z.number().int().min(0).describe('How many types it has that you may see.'),
  writes: z.boolean().optional().describe('Whether queries may change rows there (each after approval); unsaid when this answer can\'t tell (a database listed by the hub: its own types answer says). The hub\'s data is only read by queries; its records change through hub/record_save.'),
  schemaChanges: z.boolean().optional().describe('A database: whether tables can be made and changed (create_table, alter_table), each after approval.'),
});
export type TypesPlace = z.infer<typeof TypesPlace>;

/** What `types` answers: the types (and where they live) as text, how much it shows, and what it left out. */
export const TypesAnswer = z.object({
  places: z.array(TypesPlace).describe('Where the types shown live, in the order they are listed.'),
  level: TypesLevel.describe('How much is shown: 1 every field with every detail, 2 fields with their kinds and refs, 3 field names only, 4 the types only.'),
  text: z.string().describe('The types, grouped by where they live, at that level.'),
  shown: z.object({ types: z.number().int().min(0), fields: z.number().int().min(0) }),
  omitted: z.object({
    types: z.number().int().min(0).describe('Types not listed at all (past the budget).'),
    fields: z.number().int().min(0).describe('Fields not listed (shown types\' fields left out).'),
    details: z.number().int().min(0).describe('Fields listed without all their details.'),
    chars: z.number().int().min(0).describe('About how many more characters showing everything would take.'),
  }).optional().describe('Present when not everything fits: what was left out.'),
  more: z.array(TypesMore).optional().describe('Calls of `types` that show what was left out, the biggest first, each sized to fit the budget.'),
  budget: z.number().int().min(0).describe('The budget it was written for, in characters.'),
  unknown: z.array(z.string()).optional().describe('Types or fields asked for that aren\'t there (or that you may not see).'),
});
export type TypesAnswer = z.infer<typeof TypesAnswer>;

// ─── Generated fns ───────────────────────────────────────────────────────────

/**
 * The ops a type's generated fns are made from (`@aeye/query`'s `tableFns`, the ones the hub offers): reads of one
 * record or a page, counts by a field, number stats, date buckets, a parent's children and counts per parent, derived
 * values (aggregates of related records, parent fields, rank and share), and writes (create, update, remove; a
 * relation's setter is an update). The hub's records change through the record save and remove checks, never a query.
 */
export const GENERATED_FN_KINDS = ['selectOne', 'selectPage', 'countBy', 'stats', 'buckets', 'childrenOf', 'countPerParent', 'derived', 'create', 'update', 'remove'] as const;

/** The most generated fns one type offers (and makes at once). */
export const GENERATED_FNS_CAP = 40;

/** `fns_available`'s args: the type, and where it lives. */
export const GeneratedFnsArgs = z.object({
  type: z.string().min(1).describe('The type, as the Data page or hub/records_types names it: `tasks/Task` or `tasks.Task` for the hub\'s data; a source system\'s type by its name in `types` (`orders`).'),
  source: z.string().min(1).optional().describe('Where the type lives, as hub/records_types named it (`hub`, `database/main`); found from the type when empty.'),
});
export type GeneratedFnsArgs = z.infer<typeof GeneratedFnsArgs>;

/** How a generated fn stands in the hub: not made yet, made for the type as it is, or made for an older shape of it. */
export const GeneratedFnState = z.enum(['new', 'current', 'stale']);
export type GeneratedFnState = z.infer<typeof GeneratedFnState>;

/** One fn a type could have. */
export const GeneratedFnEntry = z.object({
  name: z.string().describe('Its name within the type (`selectPage`, `countByState`): what `names` takes.'),
  fn: FnNameValue.describe('The fn it is (or would be) saved as (`hub/data.tasks.Task_countByState`).'),
  about: z.string(),
  signature: z.string(),
  mode: z.enum(['read', 'write', 'delete']),
  state: GeneratedFnState,
  version: z.number().int().min(1).optional(),
});
export type GeneratedFnEntry = z.infer<typeof GeneratedFnEntry>;

/** A group of a type's fns: `crud`, `columns`, `table`, or the relation they come from. */
export const GeneratedFnGroup = z.object({ group: z.string(), fns: z.array(GeneratedFnEntry) });
export type GeneratedFnGroup = z.infer<typeof GeneratedFnGroup>;

/** A saved query (written in words, not generated) that reads the type and no longer fits it: change it with edit_query. */
export const StaleSavedQuery = z.object({ fn: FnNameValue, why: z.string() });
export type StaleSavedQuery = z.infer<typeof StaleSavedQuery>;

/** What `fns_available` answers: the type's fns by group, the most useful first, capped, each marked as it stands. */
export const GeneratedFnsList = z.object({
  source: z.string(),
  type: z.string().describe('The type\'s name in queries (`tasks.Task`).'),
  hash: z.string().describe('The type\'s shape now: a generated fn made for another is stale (it is rebuilt when it runs).'),
  groups: z.array(GeneratedFnGroup),
  more: z.number().int().min(0).describe('How many more fns the type could have past the cap.'),
  stale: z.array(StaleSavedQuery).describe('Saved queries over this type written before it changed: each must be changed with hub/records_edit_query before it runs again.'),
});
export type GeneratedFnsList = z.infer<typeof GeneratedFnsList>;

/** `fns_generate`'s args: the type, which fns (all it offers when empty), and derived fields to add to `selectPage`. */
export const GeneratedFnsGenerateArgs = GeneratedFnsArgs.extend({
  names: z.array(z.string().min(1)).max(GENERATED_FNS_CAP).optional().describe('The fns to make, by the names fns_available lists (`selectPage`, `countByState`, `create`); every fn it lists when empty.'),
  derived: z.array(z.string().min(1)).max(20).optional().describe('Derived fields (names of fns_available\'s derived fns, such as `tasksTaskCount`) to add to selectPage, to show, sort and filter on.'),
});
export type GeneratedFnsGenerateArgs = z.infer<typeof GeneratedFnsGenerateArgs>;

/** One generated fn made: its name, signature, version, and whether it is new, changed, or as it was. */
export const GeneratedFnMade = z.object({
  fn: FnNameValue,
  signature: z.string(),
  version: z.number().int().min(1),
  status: z.enum(['created', 'updated', 'unchanged']),
});
export type GeneratedFnMade = z.infer<typeof GeneratedFnMade>;

/** What `fns_generate` answers. */
export const GeneratedFnsMade = z.object({
  source: z.string(),
  type: z.string(),
  fns: z.array(GeneratedFnMade),
  /** Fns asked for that weren't made, each with why. */
  skipped: z.array(z.object({ name: z.string(), why: z.string() })).optional(),
});
export type GeneratedFnsMade = z.infer<typeof GeneratedFnsMade>;

/** What a generated fn that writes answers: in words, how many records or rows it changed, and their ids. */
export const GeneratedWrite = z.object({
  shown: z.string(),
  affected: z.number().int().min(0),
  ids: z.array(z.string()).optional().describe('The ids of the records it added, changed or removed (the hub\'s data).'),
  rows: ResultBlock.optional().describe('The rows a source answered the write with.'),
});
export type GeneratedWrite = z.infer<typeof GeneratedWrite>;
