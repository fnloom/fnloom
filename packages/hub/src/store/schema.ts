/**
 * The store's tables, derived from core's `HUB_TABLES`, the single source of truth for what the hub stores. Every
 * top-level field of a row schema becomes a column: scalars (strings, numbers, booleans, enums, literals) are plain
 * columns that can be filtered, ordered and indexed; everything else (objects, arrays, unions of mixed shapes, JSON)
 * is one JSON text column. A row whose schema is a union of objects (an `Actor`) gets the union of their fields.
 *
 * The same derivation runs at the type level (`ScalarKey`), so a filter, an order or an index on a field that isn't
 * a scalar column of the row doesn't compile, and renaming a field in core breaks every index declared on it.
 */
import { HUB_TABLES, type KeyOf, type RowOf, type TableName } from '@fnloom/core';
import { z } from 'zod';
import type { RowDef } from './codec.ts';
import { StoreError } from './errors.ts';

/** How a column is stored. `bool` is an integer 0/1; `json` is JSON text. */
export const ColumnKind = z.enum(['text', 'integer', 'real', 'bool', 'json']);
export type ColumnKind = z.infer<typeof ColumnKind>;

/** The column that holds a row's stored key (`TableDef.rowKey`). Never a row field. */
export const KEY_COLUMN = '_key';

/**
 * Whether a field's present values (`undefined` is an absent field) go in one scalar column, mirroring
 * `columnKind`: all strings, all numbers or all booleans. `null` and mixed unions (`string | number`) are stored as
 * JSON, so they aren't scalar.
 */
type IsScalar<T> = [T] extends [never] ? false : [T] extends [string] ? true : [T] extends [number] ? true : [T] extends [boolean] ? true : false;

/** The fields of a row stored as scalar columns: the ones that can be filtered, ordered and indexed. */
export type ScalarKey<Row> = {
  [K in keyof Row]-?: IsScalar<Exclude<Row[K], undefined>> extends true ? K : never;
}[keyof Row] &
  string;

/**
 * Every table's definition, by name, typed by its row and key: `TABLE_DEFS[name]` is a `RowDef<RowOf<K>, KeyOf<K>>` even when `name`
 * is a generic `K`, which indexing `HUB_TABLES` itself can't give.
 */
export type TableDefs = { readonly [K in TableName]: RowDef<RowOf<K>, KeyOf<K>> };
export const TABLE_DEFS: TableDefs = HUB_TABLES;

/** Whether a string names a table. */
export const isTableName = (name: string): name is TableName => Object.hasOwn(HUB_TABLES, name);

/** Every table name, in declaration order. */
export const TABLE_NAMES: readonly TableName[] = Object.keys(HUB_TABLES).filter(isTableName);

/** The scalar fields of any of a row's shapes (a union's options each count: an actor's `email` is a person's). */
type AnyScalarKey<Row> = Row extends unknown ? ScalarKey<Row> : never;

/** The indexes of one table: each is an ordered list of its scalar fields. */
export type IndexSpec<K extends TableName> = ReadonlyArray<readonly [AnyScalarKey<RowOf<K>>, ...Array<AnyScalarKey<RowOf<K>>>]>;

/**
 * The secondary indexes, chosen for the reads the hub's modules make (a session's messages in order, a turn's runs,
 * a user's notifications). Keys are primary keys already.
 */
export const TABLE_INDEXES: { readonly [K in TableName]?: IndexSpec<K> } = {
  memberships: [['user'], ['group']],
  // people by email (sign-in, SSO), the people and groups lists by name, the seat count
  actors: [['kind', 'email'], ['kind', 'name'], ['kind', 'disabled']],
  credentials: [['user']],
  // a person's sign-ins, and the expired ones the sweep removes
  authSessions: [['user'], ['lastSeenAt']],
  actorSettings: [['actor']],
  policies: [['priority']],
  approvals: [['run'], ['status', 'createdAt']],
  pairings: [['name'], ['status', 'createdAt']],
  pairingTokens: [['expiresAt']],
  types: [['system'], ['name']],
  kinds: [['system']],
  fns: [['system'], ['name']],
  access: [['scoped']],
  // the background job's and Review's selections (`store/derived.ts`)
  context: [['system'], ['updatedAt'], ['wantsMetadata', 'updatedAt'], ['wantsCheck', 'updatedAt'], ['inReview'], ['group'], ['owner']],
  // a person's chats by recent use; an import's check for conversations it made before (`Session.imported`)
  sessions: [['owner', 'updatedAt'], ['updatedAt'], ['forkOf'], ['owner', 'imported']],
  sessionShares: [['user']],
  messages: [['session', 'createdAt'], ['turn']],
  // and a turn's subagents' turns (`Turn.parentTurn`: the ledger counts their calls and tokens against the calling turn)
  // and a turn's copies in branches (`Turn.copyOf`: a branch reads the copied turn's runs, `throughBranches`)
  turns: [['session', 'createdAt'], ['status'], ['parentTurn'], ['copyOf']],
  compactions: [['session', 'createdAt']],
  // and the runs list newest first, all or a person's own
  runs: [['createdAt'], ['actor', 'createdAt'], ['turn', 'createdAt'], ['parent'], ['root'], ['session', 'createdAt'], ['status'], ['fn', 'createdAt']],
  handlerCalls: [['run'], ['status']],
  stateFields: [['session', 'system']],
  deliveries: [['session', 'createdAt'], ['status']],
  // and the calls retention hasn't pruned yet, oldest first (`execution/retention.ts`)
  llmInteractions: [['queuedAt'], ['turn'], ['run'], ['session', 'queuedAt'], ['status'], ['prunedAt', 'queuedAt']],
  // and the resources list newest first
  resources: [['system'], ['seenAt']],
  // what uses a file, and the files something uses (`fileVisible`)
  fileUses: [['uri'], ['kind', 'holder']],
  sections: [['uri', 'version']],
  index: [['kind'], ['system'], ['embedder'], ['embedder', 'kind', 'parent']],
  notifications: [['user', 'createdAt'], ['user', 'read'], ['user', 'key', 'read']],
  pushSubscriptions: [['user']],
  agentNotices: [['session', 'createdAt'], ['user', 'createdAt']],
  reservations: [['createdAt']],
  fnExamples: [['fn', 'order']],
  fnFacts: [['system'], ['kind'], ['mode']],
  fnTypes: [['type', 'use'], ['fn']],
  fnUses: [['uses'], ['fn']],
  fnVersions: [['fn', 'number']],
  // budgets add up a fn's or a model's spend in a window (`execution/spend.ts`)
  ledger: [['at'], ['actor', 'at'], ['session', 'at'], ['run'], ['system', 'at'], ['fn', 'at'], ['model', 'at']],
  // the model-calls list newest first (all, a system's, a session's), a run's calls (fn metrics), a turn's cache check
  modelCalls: [['startedAt'], ['run'], ['session', 'startedAt'], ['system', 'startedAt'], ['turn'], ['run', 'iteration']],
  // an item's links and the links to a target (`contextor/graph.ts`, the graph)
  contextLinks: [['from'], ['toKey']],
  // a person's connections
  connections: [['owner']],
  // an MCP's session secrets, listed by MCP and a bearer looked up by its digest
  mcpSecrets: [['mcp'], ['digest']],
  itemSwitches: [['system'], ['section']],
  refusals: [['system', 'at'], ['at'], ['rule', 'at']],
  // build 8
  fnSignatureTypes: [['type'], ['fn'], ['system']],
  fnLinks: [['to', 'link'], ['fn']],
  itemVersions: [['system', 'section', 'name', 'number']],
  records: [['type', 'updatedAt'], ['owner']],
  recordVersions: [['record', 'number']],
  // SSO
  externalIdentities: [['user']],
  // the one fn name: a prompt's bare names are looked up by fn, a system's by system
  modelFnNames: [['fn'], ['system']],
  // injected context
  injectionSettings: [['context']],
  // the vault: an entry's values, its audit newest first, and a person's own values
  vaultValues: [['entry'], ['scope']],
  vaultUses: [['entry', 'at'], ['run'], ['at']],
  vaultEntries: [['owner']],
  // context owners: a group's sub-groups, the open proposals of a group, an item's history and a run's changes
  contextGroups: [['parent']],
  // the group tree: a group's steps, the groups under one, and the steps a visibility query must check (`context-tree.ts`)
  contextGroupTree: [['group', 'depth'], ['ancestor'], ['open', 'ancestor']],
  contextGroupGrants: [['who', 'rule', 'group'], ['group']],
  // and Activity's and Contributors' proposals by when made or decided, and who made each item (its create or import)
  contextProposals: [['status', 'createdAt'], ['group', 'status'], ['createdAt'], ['decidedAt']],
  // and Activity's changes in a scope's groups, newest first
  contextChanges: [['name', 'number'], ['run'], ['at'], ['action', 'name'], ['group', 'at']],
  // context sources: a group's sources and the due ones, a source's ledger by decision, import state and content, its syncs and audit
  contextSources: [['group'], ['nextSync']],
  sourceFiles: [['source', 'decision'], ['source', 'import'], ['source', 'hash'], ['import']],
  sourceSyncs: [['source', 'number'], ['source', 'startedAt']],
  sourceAudit: [['source', 'at']],
  // an outside action's status templates by its fn (each version), and an MCP server's actions
  actionTemplates: [['fn'], ['system', 'instance']],
  // an extension's collection by time, and by entry id (the audit log's number order)
  extensionRows: [['extension', 'collection', 'at'], ['extension', 'collection', 'id']],
  updates: [['startedAt']],
  updateCommands: [['update', 'at'], ['key']],
  updateAsks: [['update'], ['status']],
  updateActions: [['version'], ['status']],
  // context costs: shares by group, source, owner, item and person over time, a line's shares, a receipt's; the rollup by day
  modelCallShares: [['at'], ['group', 'at'], ['source', 'at'], ['owner', 'at'], ['item', 'at'], ['actor', 'at'], ['ledger'], ['call'], ['receipt']],
  contextSpendDaily: [['day'], ['group', 'day'], ['source', 'day'], ['owner', 'day']],
  contextReceipts: [['group', 'startedAt'], ['source', 'startedAt'], ['startedAt']],
  // context insight: traces by time, person, run, turn and chat, and their pruning; usage by day; feedback by turn and time; tests by group
  contextTraces: [['at'], ['by', 'at'], ['run'], ['turn'], ['session', 'at'], ['group', 'at'], ['until']],
  contextUsageDaily: [['day'], ['item', 'day']],
  contextFeedback: [['turn'], ['at'], ['vote', 'at']],
  // a scope's votes, through the items each used (the key is the vote's)
  contextFeedbackItems: [['item']],
  contextTests: [['group']],
  // a plan's items, an item's plans; the notes of a plan's items
  planLinks: [['plan', 'role'], ['item']],
  contextNotes: [['plan']],
  // a chat's and a period's spend by fn, a run's own share, the largest results
  toolCostShares: [['at'], ['session', 'fn'], ['run', 'toolCall'], ['fn', 'at'], ['modelCall'], ['part', 'estimate']],
  // hub events: the log in seq order (all, one event's, a subject's, a person's own), a run's, by time for retention, and
  // what an event caused (its chain down)
  events: [['seq'], ['name', 'seq'], ['subjectKind', 'subjectId', 'seq'], ['audOwner', 'seq'], ['run'], ['at'], ['name', 'at'], ['cause']],
  eventTypes: [['system'], ['origin']],
  eventConsumers: [['kind']],
  eventCounts: [['at'], ['name', 'at']],
  eventDedupes: [['at']],
  // a call's endpoint by its token's hash, a person's own endpoints
  webhookEndpoints: [['tokenHash'], ['owner']],
};

/** The JSON fields of any of a row's shapes: the ones stored as one JSON text column. */
type AnyJsonKey<Row> = Row extends unknown ? Exclude<keyof Row & string, ScalarKey<Row>> : never;

/** A JSON path an index (and a list's field) reads: `$` then dotted plain names, so a path stays a path. */
export const JSON_PATH = /^\$(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/;

/**
 * An index on a value inside a JSON column (`column` at `path`), after some scalar columns (`before`) and before others
 * (`then`): the driver makes it on exactly the SQL its `StoreSql.jsonValue` writes for that path
 * (`StoreSql.jsonIndexValue`), so a list's filter on that field (`is`, `in`, a bound) finds its rows through it. Only
 * the rows that hold a value there are in it (a partial index, `where … is not null`), so a field few rows have costs
 * little, and a read of the rows that have one at all (`notEmpty`) reads just them. A field read with an `absent` value
 * (`coalesce`) or by `contains` can't use it.
 */
export interface JsonIndex<Column extends string = string, Scalar extends string = string> {
  readonly column: Column;
  readonly path: `$.${string}`;
  /** Scalar columns ahead of the value: a read that always filters on them by equality (`system = hub`). */
  readonly before?: readonly Scalar[];
  /** Scalar columns after the value: a read's order within one value. */
  readonly then?: readonly Scalar[];
}

/**
 * The indexes on values inside JSON columns (`JsonIndex`), chosen for the lists that filter on them: the context the
 * hub made (`resources/made.ts`: the hub's own items by origin type, those made from some resources, the `/commands`)
 * and the items that inject (`catalog/injections.ts`). A driver without `StoreSql.jsonIndexValue` makes none (the
 * lists still work, reading every row).
 */
export const TABLE_JSON_INDEXES: { readonly [K in TableName]?: ReadonlyArray<JsonIndex<AnyJsonKey<RowOf<K>>, AnyScalarKey<RowOf<K>>>> } = {
  context: [
    // the made reads always ask for the hub's own items (`system` first): a filter on the origin's uri, its type, or a
    // `/command` then finds just those rows, whichever is fewer
    { column: 'origin', path: '$.uri', before: ['system'] },
    { column: 'origin', path: '$.type', before: ['system'] },
    { column: 'decl', path: '$.command', before: ['system'] },
    // the planner's injected items, of every system
    { column: 'decl', path: '$.inject' },
  ],
  // the kept files that hold some content (`resources/ownership.ts`)
  resources: [{ column: 'raw', path: '$.hash' }],
};

/** The columns of one table: field name → how it is stored. */
export type Layout = ReadonlyMap<string, ColumnKind>;

/** zod's number formats that only hold whole numbers (`z.number().int()` is `safeint`). */
const INTEGER_FORMATS: ReadonlySet<string> = new Set(['safeint', 'int32', 'uint32']);

/** The kind of column a field schema is stored in. */
export function columnKind(schema: z.core.$ZodType): ColumnKind {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault || schema instanceof z.ZodReadonly) {
    return columnKind(schema.unwrap());
  }
  // null must survive a round trip, and a scalar column's NULL means "absent"
  if (schema instanceof z.ZodNullable) return 'json';
  if (schema instanceof z.ZodNumber) return schema.format !== null && INTEGER_FORMATS.has(schema.format) ? 'integer' : 'real';
  if (schema instanceof z.ZodBoolean) return 'bool';
  if (schema instanceof z.ZodTemplateLiteral) return 'text';
  if (schema instanceof z.ZodEnum) return kindOfValues(schema.options);
  if (schema instanceof z.ZodLiteral) return kindOfValues([...schema.values]);
  if (schema instanceof z.ZodUnion) return sameKind(schema.options.map((option) => columnKind(option)));
  // every string format (`z.url()`, `z.email()`, …) has def type `string`, whatever its class
  if (schema._zod.def.type === 'string') return 'text';
  return 'json';
}

function kindOfValues(values: readonly unknown[]): ColumnKind {
  return sameKind(values.map((value): ColumnKind => {
    if (typeof value === 'string') return 'text';
    if (typeof value === 'boolean') return 'bool';
    if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'real';
    return 'json';
  }));
}

function sameKind(kinds: readonly ColumnKind[]): ColumnKind {
  const [first, ...rest] = kinds;
  if (first === undefined) return 'json';
  if (rest.every((kind) => kind === first)) return first;
  // whole numbers and reals mix into reals
  if (kinds.every((kind) => kind === 'integer' || kind === 'real')) return 'real';
  return 'json';
}

/** The fields of a row schema with their kinds: an object's fields, or the union of a union's options' fields. */
export function layoutOf(table: string, row: z.core.$ZodType): Layout {
  const fields = new Map<string, ColumnKind[]>();
  for (const shape of objectShapes(table, row)) {
    for (const [field, schema] of Object.entries(shape)) {
      if (field === KEY_COLUMN) throw new StoreError('migration', `table ${table}: field ${KEY_COLUMN} is reserved for the key`);
      fields.set(field, [...(fields.get(field) ?? []), columnKind(schema)]);
    }
  }
  return new Map([...fields].map(([field, kinds]) => [field, sameKind(kinds)]));
}

function objectShapes(table: string, row: z.core.$ZodType): Array<Readonly<Record<string, z.core.$ZodType>>> {
  if (row instanceof z.ZodObject) return [row.shape];
  if (row instanceof z.ZodUnion) return row.options.flatMap((option) => objectShapes(table, option));
  throw new StoreError('migration', `table ${table}: a row schema must be an object or a union of objects`);
}

/** Every table's layout, derived once. */
const LAYOUTS = new Map<TableName, Layout>(TABLE_NAMES.map((name) => [name, layoutOf(name, HUB_TABLES[name].row)]));

/** The layout of a table. */
export function tableLayout(name: TableName): Layout {
  const layout = LAYOUTS.get(name);
  if (layout === undefined) throw new StoreError('migration', `unknown table ${name}`);
  return layout;
}

/** Whether a column kind can be filtered and ordered. */
export const isScalarKind = (kind: ColumnKind): boolean => kind !== 'json';

/** The declared indexes of a table, as plain column lists. */
export function tableIndexes(name: TableName): ReadonlyArray<readonly string[]> {
  return TABLE_INDEXES[name] ?? [];
}

/** The declared indexes on values inside a table's JSON columns. */
export function tableJsonIndexes(name: TableName): readonly JsonIndex[] {
  return TABLE_JSON_INDEXES[name] ?? [];
}

/** The name of a secondary index: deterministic, so a migration can tell which ones it made. */
export const indexName = (table: string, columns: readonly string[]): string => `ix_${table}__${columns.join('__')}`;
