/**
 * The database system's shapes, zod first: its config and everything its fns hand the model. The query shapes (the
 * saved query's payload, a run, the authoring answer, the `types` answer) are the ones every query source shares
 * (`@fnloom/sdk/query`), so the hub's data query reads the same. The contract (`index.ts`) carries each as gin
 * (`ginAs`), and the server parses with these, so each shape has one source.
 */
import { FnNameValue, GinObjTypeDef, ResultTable, ShareRule } from '@fnloom/core';
import { ResultBlock } from '@fnloom/sdk';
import { DrillArgs, ParamValues, QueryAnswer, QueryRun, TypesAnswer, TypesArgs } from '@fnloom/sdk/query/shapes';
import { z } from 'zod';

// the query shapes every source shares (the hub's data query answers the same ones): `@fnloom/sdk/query`
export {
  ApprovalState, DrillArgs, GeneratedFrom, HUB_SOURCE, ParamValues, QueryAnswer, QueryAnswerFn, QueryCheck, QueryDraft, QueryHow, QueryPayload, QueryRun,
  SavedQueryRef, SortArg, SourceInfo, TableFnOpSchema, TypesAnswer, TypesArgs,
  type TableFnOpValue,
} from '@fnloom/sdk/query/shapes';

// ─── Config ──────────────────────────────────────────────────────────────────

/**
 * A connection with exactly the fields its kind needs: a new SQLite file in the instance's data folder, an existing
 * SQLite file, Postgres or SQL Server. The config form shows one kind at a time, labelled by its `kind` description,
 * with only that kind's fields; each secret (`url`, `password`) still has one path.
 */
export const Connection = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('sqlite-new').describe('New SQLite file'),
    path: z.string().min(1).regex(/^[^/\\:]+$/, 'A new SQLite file is a plain file name inside the data folder.').describe("A file name inside the instance's data folder (`shop.db`)."),
  }),
  z.object({
    kind: z.literal('sqlite-file').describe('Existing SQLite file'),
    path: z.string().min(1).describe("The SQLite file's full path."),
  }),
  z.object({
    kind: z.literal('postgres').describe('Postgres'),
    url: z.string().min(1).describe('The connection URL (`postgres://user:password@host:5432/db`). Kept as a secret.'),
  }),
  z.object({
    kind: z.literal('sqlserver').describe('SQL Server'),
    host: z.string().min(1).describe('The host name.'),
    port: z.number().int().min(1).max(65535).optional().describe('The port (1433 when empty).'),
    database: z.string().min(1).describe('The database name.'),
    user: z.string().min(1).describe('The user name.'),
    password: z.string().min(1).describe('The password. Kept as a secret.'),
    encrypt: z.boolean().optional().describe('Encrypt the connection (on when empty).'),
  }),
]);
export type Connection = z.infer<typeof Connection>;

/** The kinds of connection. */
export type ConnectionKind = Connection['kind'];

/** The dialects the system speaks, by connection kind. */
export const DIALECT_NAMES = ['sqlite', 'postgres', 'sqlserver'] as const;
export const DialectName = z.enum(DIALECT_NAMES);
export type DialectName = z.infer<typeof DialectName>;

/** The dialect a connection speaks. */
export function dialectOf(kind: ConnectionKind): DialectName {
  return kind === 'sqlite-new' || kind === 'sqlite-file' ? 'sqlite' : kind;
}

/** One instance's config: one database. */
export const DatabaseConfig = z.object({
  label: z.string().min(1).describe('What this database is, in a few words people and the model read ("Shop orders").'),
  connection: Connection,
  data: z.enum(['read-only', 'read-write']).describe('Whether queries may change rows: `read-only` only reads; `read-write` may also add, change and remove rows, each change only after the person approves it.'),
  schema: z.enum(['none', 'allowed']).describe('Whether the chat may make and change tables: `none` never; `allowed` may, each change only after approval.'),
  enrich: z.object({
    on: z.boolean().describe('Have a model read a few rows of each table and describe it better (its choices, formats, ranges and what it is for) whenever its columns change. Uses a model call per changed table.'),
    model: z.string().min(1).optional().describe('The model it uses (`openrouter/...`); the hub\'s default when empty.'),
  }).describe('Better table descriptions, written by a model.'),
  audience: ShareRule.describe('Who may use this database: everyone, chosen people and groups (`shared`, with them in `with`), or only admins (`private`).'),
});
export type DatabaseConfig = z.infer<typeof DatabaseConfig>;

/** The config's secret fields. */
export const CONFIG_SECRETS = ['connection.url', 'connection.password'] as const;

// ─── What the model reads ────────────────────────────────────────────────────

/** What a write did once approved. */
export const WriteResult = z.object({
  shown: z.string(),
  affected: z.number().int().min(0).describe('Rows inserted, changed or deleted.'),
  returned: ResultBlock.optional().describe('Rows the write returned (`returning`), when it asked for any.'),
});
export type WriteResult = z.infer<typeof WriteResult>;

/** The database a fn ran on. */
export const DatabaseInfo = z.object({ instance: z.string(), label: z.string(), dialect: DialectName });
export type DatabaseInfo = z.infer<typeof DatabaseInfo>;

/** One database as `databases` lists it. */
export const DatabaseSummary = z.object({
  instance: z.string(),
  label: z.string(),
  tables: z.array(z.string()).describe('Its tables, each with what it holds when known.'),
  writes: z.boolean().optional().describe('Whether rows can be written (added, changed, removed), each after approval.'),
  schemaChanges: z.boolean().optional().describe('Whether tables can be made and changed, each after approval; one can be allowed without the other.'),
});
export type DatabaseSummary = z.infer<typeof DatabaseSummary>;

/** `get_query`'s answer when the request could be for more than one database and doesn't say which. */
export const AskWhichDatabase = z.object({
  ask: z.string().min(1).describe('The question for the person: which database they mean, by label.'),
  databases: z.array(z.string().min(1)).min(2).describe('The database instances it could be.'),
});
export type AskWhichDatabase = z.infer<typeof AskWhichDatabase>;

/** `get_query`'s question back when the database is unclear: which one, and what the caller does now. */
export const AskDatabase = AskWhichDatabase.extend({
  next: z.string().describe('What to do now: ask the person with input/ask_choice and call get_query again with their pick (or, with nobody watching, say which databases could answer).'),
});
export type AskDatabase = z.infer<typeof AskDatabase>;

/** What `get_query` answers: the query it ran, or which database to use. */
export const QueryAgentAnswer = z.union([QueryAnswer, AskDatabase]);
export type QueryAgentAnswer = z.infer<typeof QueryAgentAnswer>;

/** A table made or changed from a type (`create_table`, `alter_table`, `apply_type_changes`). */
export const SchemaChanged = z.object({
  database: DatabaseInfo,
  shown: z.string(),
  steps: z.array(z.object({ sql: z.string(), irreversible: z.boolean() })),
  types: z.array(z.string()).describe('The table types now in the hub.'),
});
export type SchemaChanged = z.infer<typeof SchemaChanged>;

/** `create_table` / `alter_table` args: a table's name and its row type. */
export const TableArgs = z.object({
  table: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).describe('The table\'s name (`invoices`).'),
  type: GinObjTypeDef.describe('The row type: a gin `obj` type whose props are the columns. An `id` column (or `key`) is the primary key; an `optional` column may be empty.'),
  database: z.string().min(1).optional().describe('The database instance; the only one when empty.'),
});
export type TableArgs = z.infer<typeof TableArgs>;

/** `change_schema` args: `create_table` / `alter_table`'s, with what to do and on which instance. */
export const SchemaArgs = TableArgs.extend({ action: z.enum(['create', 'alter']), database: z.string().min(1) });
export type SchemaArgs = z.infer<typeof SchemaArgs>;

/** `apply_type_changes` args: the rescan whose changes an admin approves. */
export const ApplyArgs = z.object({ scan: z.string().min(1).describe('The rescan these changes came from.') });
export type ApplyArgs = z.infer<typeof ApplyArgs>;

/** `pick_database` args: the request, and the database it names (`source`, as `get_query` takes it), if any. */
export const PickArgs = z.object({
  detailedDescription: z.string().min(1).describe('The request, as get_query was given it.'),
  source: z.string().min(1).optional().describe('The database instance the request names (`main`), if any.'),
});
export type PickArgs = z.infer<typeof PickArgs>;

/** How a database was picked: named in the request, the only one, by the decision model, or by its tables' match. */
export const PickedBy = z.enum(['asked', 'only', 'decision', 'score']);
export type PickedBy = z.infer<typeof PickedBy>;

/** The database a request is for, and why. */
export const PickedDatabase = z.object({
  database: z.string().min(1).describe('The database instance to use.'),
  label: z.string(),
  by: PickedBy,
  why: z.string().describe('Why this database, in one sentence.'),
});
export type PickedDatabase = z.infer<typeof PickedDatabase>;

/** What `pick_database` answers: the database, or the question for the person when it stays unclear. */
export const DatabasePick = z.union([PickedDatabase, AskWhichDatabase]);
export type DatabasePick = z.infer<typeof DatabasePick>;

// ─── Generated table fns ─────────────────────────────────────────────────────

/** What a `table` arg tells the model: the table's plain name, with what else it takes. */
export const TABLE_ARG_DOCS = 'The table\'s name as database/databases and database/types list it (`projects`), with `database` when there are several databases. Its type, as a result gave it, is taken too.';

/** `table_fns_available` args. */
export const TableFnsArgs = z.object({
  table: z.string().min(1).describe(TABLE_ARG_DOCS),
  database: z.string().min(1).optional().describe('The database instance (`main`), as database/databases lists it; the only one when empty.'),
});
export type TableFnsArgs = z.infer<typeof TableFnsArgs>;

/** How a listed fn stands in the hub: not made yet, made for this schema, or made for an older one (regenerate it). */
export const TableFnState = z.enum(['new', 'current', 'stale']);
export type TableFnState = z.infer<typeof TableFnState>;

/** One fn a table could have. */
export const TableFnEntry = z.object({
  name: z.string().describe('Its name within the table (`selectPage`, `projectCount`): what `table_fns_generate` takes.'),
  /** The fn it is, or would be once generated (`database/main.projects_selectPage`); a fn name, so the model reads it as its tools spell it. */
  fn: FnNameValue,
  about: z.string(),
  signature: z.string(),
  mode: z.enum(['read', 'write', 'delete']).describe('Whether it reads, writes (after approval) or deletes rows. Fns that write rows are listed only where rows can be written.'),
  state: TableFnState,
  version: z.number().int().min(1).optional().describe('The saved version, when it exists.'),
});
export type TableFnEntry = z.infer<typeof TableFnEntry>;

/** A table's fns from one place: `crud`, `columns`, `table`, or the relation they come from. */
export const TableFnGroup = z.object({ group: z.string(), fns: z.array(TableFnEntry) });
export type TableFnGroup = z.infer<typeof TableFnGroup>;

/** What `table_fns_available` lists: the table's fns by group, the most useful first, and how many more there are. */
export const TableFnsList = z.object({
  database: DatabaseInfo,
  table: z.string(),
  type: z.string().describe('The table\'s type in the hub, for hub/fns_search\'s `types` filter; give `table` args the table\'s name instead.'),
  hash: z.string().describe('The schema hash of the table now.'),
  groups: z.array(TableFnGroup),
  more: z.number().int().min(0).describe('Fns left out past the cap.'),
});
export type TableFnsList = z.infer<typeof TableFnsList>;

/** `table_fns_generate` args. */
export const TableFnsGenerateArgs = TableFnsArgs.extend({
  names: z.array(z.string().min(1)).min(1).max(50).describe('The fns to make or bring up to date, by their names in `table_fns_available`.'),
  derived: z.array(z.string().min(1)).optional().describe('Derived fields `selectPage` also shows, sorts and filters on (`projectCount`).'),
});
export type TableFnsGenerateArgs = z.infer<typeof TableFnsGenerateArgs>;

/** One fn `table_fns_generate` made: its name, signature and version, and what happened to it. */
export const GeneratedTableFn = z.object({
  fn: FnNameValue,
  signature: z.string(),
  version: z.number().int().min(1),
  status: z.enum(['created', 'updated', 'unchanged']),
});
export type GeneratedTableFn = z.infer<typeof GeneratedTableFn>;

/** What `table_fns_generate` gives. */
export const TableFnsGenerated = z.object({ database: DatabaseInfo, table: z.string(), fns: z.array(GeneratedTableFn) });
export type TableFnsGenerated = z.infer<typeof TableFnsGenerated>;

/** What one instance is asked to read for a tool another instance answered (`read_at_instance`, declared read). */
export const ReadInstanceOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('types'), args: TypesArgs }),
  z.object({ op: z.literal('table-fns'), table: z.string().min(1) }),
  z.object({ op: z.literal('drill'), drill: DrillArgs }),
]);
export type ReadInstanceOp = z.infer<typeof ReadInstanceOp>;

/** What one instance is asked to do for a tool another instance answered (`at_instance`): the reads and the writes. */
export const InstanceOp = z.discriminatedUnion('op', [
  ...ReadInstanceOp.options,
  z.object({ op: z.literal('run'), fn: z.string().min(1), args: ParamValues.optional() }),
  z.object({ op: z.literal('table-fns-generate'), table: z.string().min(1), names: z.array(z.string().min(1)).min(1), derived: z.array(z.string().min(1)).optional() }),
]);
export type InstanceOp = z.infer<typeof InstanceOp>;

/** What an instance answers an `InstanceOp` with, by the same `op`. */
export const InstanceAnswer = z.discriminatedUnion('op', [
  z.object({ op: z.literal('types'), types: TypesAnswer }),
  z.object({ op: z.literal('run'), run: QueryRun }),
  z.object({ op: z.literal('table-fns'), list: TableFnsList }),
  z.object({ op: z.literal('table-fns-generate'), generated: TableFnsGenerated }),
  z.object({ op: z.literal('drill'), table: ResultTable }),
]);
export type InstanceAnswer = z.infer<typeof InstanceAnswer>;

/** `author_query`'s args: the request, and the saved query to change (`edit_query`). */
export const AuthorArgs = z.object({
  request: z.string().min(1).describe('What the query should do, as the caller described it.'),
  edit: z.string().min(1).optional().describe('The saved query fn to change (`database/main.orders_by_status`); absent to find or write one.'),
});
export type AuthorArgs = z.infer<typeof AuthorArgs>;
