/**
 * Query sources (the hub data query, Phil 2026-12-12: "the hub is the only query author"): a system makes its types
 * queryable by declaring each one's `@aeye/query` type with it (`TypeDecl.query`, a `QueryTypeDecl`) and serving two
 * link calls over a query the hub wrote and checked:
 *
 * - `queryValidate` (`QueryValidateRequest` → `QueryValidateAnswer`): the source's own checks, beyond the hub's
 *   (`@aeye/query` against the declared types): whether it can run it at all (a write on a read-only database, a
 *   function its dialect lacks), as the person asking may.
 * - `queryRun` (`QueryRunRequest` → `QueryRows`): run it, read only, with the params and paging the hub bound, within
 *   `timeout`, as the person (`as`), at most `maxRows` rows: the source compiles it its own way (a database:
 *   `@aeye/query`'s `toSQL` for its dialect over its own backings) and answers rows.
 *
 * The hub authors every query (the `types` fn, `get_query`'s authoring agent, saved fns, drill-down, limits, access,
 * results): a source only declares, checks and runs. A system serves the calls when its hello says so (`features`
 * holds `query`); an older one never gets them. One query reads one source for now; queries across sources are a
 * later step (the hub would split them and join in temp tables).
 */
import { z } from 'zod';
import { Json, RunId } from './primitives.ts';
import { UserInfo } from './run.ts';

/** The hello feature a system sends when it serves `queryValidate` and `queryRun`. */
export const QUERY_FEATURE = 'query';

/** Who sees a field of a query type (absent: people and models alike). `query`: only queries use it (an internal id). */
export const QueryFieldVisibility = z.enum(['user', 'llm', 'query']);
export type QueryFieldVisibility = z.infer<typeof QueryFieldVisibility>;

/**
 * A type's query surface, declared with it (`TypeDecl.query`): its `@aeye/query` `TypeDef` as JSON (fields with their
 * field types, relations by name, indexes, identity, row counts; the hub parses it with `@aeye/query` and checks every
 * query against it), who sees each field, what labels its records in pickers, and how a record reads as text.
 */
export const QueryTypeDecl = z.object({
  /** The `@aeye/query` `TypeDef` (its `name` is the type's name in queries: a table's, `orders`). */
  def: z.record(z.string(), Json),
  /** Who sees each field, by field name (absent: everyone). */
  visibility: z.record(z.string(), QueryFieldVisibility).optional(),
  /** The fields that label a record in search, pickers and mentions. */
  option: z.object({ label: z.string().min(1), description: z.string().min(1).optional() }).optional(),
  /** An `@aeye/query` expression that reads a record as text in the person's own words. */
  describe: Json.optional(),
});
export type QueryTypeDecl = z.infer<typeof QueryTypeDecl>;

/** Who a query runs for: the run's person (the source applies its own audience and row rules), and the run. */
export const QueryAs = z.object({ user: UserInfo, run: RunId.optional() });
export type QueryAs = z.infer<typeof QueryAs>;

/**
 * `queryValidate`: a query the hub wrote and checked against the declared types (`@aeye/query` `QueryDef` JSON).
 * `writes`: it changes rows (a generated create, update or remove the person will approve); a source that only reads
 * says so. An older hub never sends it (its queries only read).
 */
export const QueryValidateRequest = z.object({ query: Json, as: QueryAs, writes: z.boolean().optional() });
export type QueryValidateRequest = z.infer<typeof QueryValidateRequest>;

/** What a source finds wrong with a query, one line each (none: it can run it). */
export const QueryValidateAnswer = z.object({ problems: z.array(z.string()) });
export type QueryValidateAnswer = z.infer<typeof QueryValidateAnswer>;

/**
 * `queryRun`: a checked query (paged already: its `limit` / `offset` are params), the values of its params, whether to
 * count the whole result (`$total`, `@aeye/query`'s `includeTotal`), the most rows to answer, how long it may take
 * (ms) and who it is for.
 */
export const QueryRunRequest = z.object({
  query: Json,
  params: z.record(z.string(), Json),
  includeTotal: z.boolean(),
  maxRows: z.number().int().min(1),
  timeout: z.number().int().min(1),
  as: QueryAs,
  /** It changes rows: the person approved it, and the source runs it as a write (its rows are what it returns). */
  writes: z.boolean().optional(),
});
export type QueryRunRequest = z.infer<typeof QueryRunRequest>;

/**
 * Rows a source read: the column names once, then each row in column order (`$total` among them when counted). A
 * write says how many rows it changed (`affected`), with the rows it returned, if any.
 */
export const QueryRows = z.object({ columns: z.array(z.string()), rows: z.array(z.array(Json)), affected: z.number().int().min(0).optional() });
export type QueryRows = z.infer<typeof QueryRows>;
