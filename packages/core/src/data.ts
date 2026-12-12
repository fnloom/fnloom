/**
 * The data system (build 8): records of stored types, kept and searched by the hub. A type becomes stored when its
 * declaration has `records` (`TypeDecl.records`), in a contract or added while running, so a stored type has the same
 * origin, visibility and version history as any type. Its records live in the hub's `records` table (the value as
 * JSON, checked against the type), with a version per change in `recordVersions`, and are found by the hub database:
 * filters and sorts on the type's fields (`ListQuery`), text search over the fields `records.search.text` names, and
 * semantic search when `records.search.embed` is set. No system keeps its own store of shared data and nothing loads a
 * whole set: every read is a query with a page.
 *
 * Two shapes, after product's data pieces: `table` (many records, the usual) and `value` (one record, such as a
 * system's shared settings or a list it keeps). Secrets stay in the hub's sealed secrets, never in records.
 *
 * Who sees a record: everyone who can see its type (`TypeDecl.audience`, else its system's), or, for a type with
 * `owner: 'person'`, only the person who owns it (and admins). Systems read and write as the run's person through the
 * hub link; the web app's Data page (`/data/:type`) and the hub fns `hub/records_*` do the same.
 */
import { z } from 'zod';
import type { GinTypeDef } from './gin.ts';
import { ListQuery } from './query.ts';
import { ActorId, IDS, Json, PageRequest, QualifiedName, RunId, SystemName, Timestamp, page } from './primitives.ts';

/** A record's id. */
export const RecordId = IDS.record;
export type RecordId = z.infer<typeof RecordId>;

/** How a stored type keeps its records (`TypeDecl.records`). */
export const RecordStorage = z.object({
  /** Many records, or exactly one. */
  shape: z.enum(['table', 'value']),
  /** Whether each record belongs to one person (only they and admins see it) or to everyone who sees the type. */
  owner: z.enum(['shared', 'person']),
  /**
   * Who may change its records besides the type's own system: anyone who sees the type (absent), or only admins
   * (`admins`: records whose fields grant something, such as where requests may go).
   */
  writers: z.literal('admins').optional(),
  /**
   * Top-level text fields written by someone other than the person (a mail's text and subject, a shared file's name):
   * wherever the hub puts a record in front of a model (`hub/records_find`, `hub/record_get`, a record table's cells)
   * they are fenced as untrusted (`untrusted.ts`), so nothing in them reads as an instruction.
   */
  untrusted: z.array(z.string().min(1)).optional(),
  search: z.object({
    /** Top-level text fields matched by text search, in order of weight. */
    text: z.array(z.string().min(1)),
    /** Whether records are embedded for semantic search (by the hub's embedder, as a model call). */
    embed: z.boolean(),
  }),
});
export type RecordStorage = z.infer<typeof RecordStorage>;

/** One record (the `records` table). */
export const DataRecord = z.object({
  id: RecordId,
  /** The stored type's qualified name. */
  type: QualifiedName,
  value: Json,
  /** Its owner, for a type with `owner: 'person'`. */
  owner: ActorId.optional(),
  /** Its title, from the type's `display.title` field, for lists and mentions. */
  title: z.string(),
  /** Counts up from 1 with every change; a save may name the version it changes (`expect`). */
  version: z.number().int().min(1),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** Who made the last change: a person, and the system and run when one made it. */
  updatedBy: ActorId.optional(),
  updatedBySystem: SystemName.optional(),
  run: RunId.optional(),
});
export type DataRecord = z.infer<typeof DataRecord>;

/** One earlier or current version of a record (the `recordVersions` table). */
export const RecordVersion = z.object({
  /** `<record>#<number>`. */
  id: z.string().min(1),
  record: RecordId,
  type: QualifiedName,
  number: z.number().int().min(1),
  change: z.enum(['created', 'updated', 'removed']),
  value: Json,
  by: ActorId.optional(),
  bySystem: SystemName.optional(),
  run: RunId.optional(),
  at: Timestamp,
});
export type RecordVersion = z.infer<typeof RecordVersion>;

/** The id of one record version. */
export function recordVersionId(record: RecordId, number: number): string {
  return `${record}#${String(number)}`;
}

/**
 * Records of one stored type: `query` filters and sorts on the type's top-level fields (the hub refuses an unknown
 * field), `search` ranks by text and meaning; `mine` keeps a person-owned type to the asker's own (admins see all).
 */
export const RecordQuery = z.object({
  type: QualifiedName,
  query: ListQuery.optional(),
  search: z.string().min(1).optional(),
  run: RunId.optional(),
});
export type RecordQuery = z.infer<typeof RecordQuery>;

export const RecordPage = page(DataRecord);
export type RecordPage = z.infer<typeof RecordPage>;

/**
 * The same records as a `ResultTable` (`hub/records_table`), which widgets and the result view draw: one column per
 * top-level field of the type, then `id` with `ref` set to the type, so actions find each row's record.
 */
export const RecordTableQuery = RecordQuery.extend({
  query: ListQuery.omit({ cursor: true, limit: true }).optional(),
  /** Offset paging, which a widget's pager drives (`PagingArgs`). */
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type RecordTableQuery = z.infer<typeof RecordTableQuery>;

/** Get one record. */
export const RecordGet = z.object({ type: QualifiedName, id: RecordId, run: RunId.optional() });
export type RecordGet = z.infer<typeof RecordGet>;

/**
 * Add a record (no `id`) or replace one; for a `value` type there is one record and `id` is left out. `expect` makes the
 * save fail when the record moved on past that version (two people editing at once).
 */
export const RecordSave = z.object({
  type: QualifiedName,
  id: RecordId.optional(),
  value: Json,
  expect: z.number().int().min(1).optional(),
  run: RunId.optional(),
  /**
   * The person a new record of a person-owned type belongs to, when the type's own system saves it outside a run (a
   * timer's record of something that never became a run). Refused from anyone else; an existing record keeps its owner.
   */
  owner: ActorId.optional(),
});
export type RecordSave = z.infer<typeof RecordSave>;

/**
 * Widget pass: change some top-level fields of one record in place (the Data grid's inline edit), the rest kept. The
 * merged value is checked against the type; `expect` refuses the change when the record moved on past that version.
 */
export const RecordUpdate = z.object({
  type: QualifiedName,
  id: RecordId,
  set: z.record(z.string().min(1), Json).refine((set) => Object.keys(set).length > 0, 'set at least one field'),
  expect: z.number().int().min(1).optional(),
  run: RunId.optional(),
});
export type RecordUpdate = z.infer<typeof RecordUpdate>;

/** Remove a record; its versions stay. */
export const RecordRemove = z.object({ type: QualifiedName, id: RecordId, run: RunId.optional() });
export type RecordRemove = z.infer<typeof RecordRemove>;

/** A record's history, newest first. */
export const RecordVersionsQuery = PageRequest.extend({ type: QualifiedName, id: RecordId });
export type RecordVersionsQuery = z.infer<typeof RecordVersionsQuery>;

export const RecordVersionsPage = page(RecordVersion);
export type RecordVersionsPage = z.infer<typeof RecordVersionsPage>;

/**
 * A record of a stored type changed (`Manifest.recordChanges`, the system link's `recordChanged`): sent to the system
 * that owns the type when the change came from anywhere but that system itself (the Data page, `hub/records_save`,
 * another system's `ctx.data`), so a system that derives something from its records (an index, relations, counts)
 * keeps it right. `version` is the record's version after the change (the removal's own, for `removed`); `before` is
 * the value it had (absent for `created`), `after` the value it has now (absent for `removed`); `by` who made the
 * change, `bySystem` the system that made it for them, and `run` the run it was part of.
 */
export const RecordChange = z.object({
  type: QualifiedName,
  id: RecordId,
  change: z.enum(['created', 'updated', 'removed']),
  version: z.number().int().min(1),
  before: Json.optional(),
  after: Json.optional(),
  /** The person who owns it (a person-owned type's record). */
  owner: ActorId.optional(),
  by: ActorId.optional(),
  bySystem: SystemName.optional(),
  run: RunId.optional(),
  at: Timestamp,
});
export type RecordChange = z.infer<typeof RecordChange>;

/** A stored type as the Data page lists it: the type, its storage and how many records the asker sees. */
export const DataSetView = z.object({
  type: QualifiedName,
  system: SystemName,
  description: z.string(),
  storage: RecordStorage,
  records: z.number().int().min(0),
  updatedAt: Timestamp.optional(),
});
export type DataSetView = z.infer<typeof DataSetView>;

/** The stored types the asker sees, by text and system. */
export const DataSetQuery = PageRequest.extend({ text: z.string().optional(), system: SystemName.optional() });
export type DataSetQuery = z.infer<typeof DataSetQuery>;

export const DataSetPage = page(DataSetView);
export type DataSetPage = z.infer<typeof DataSetPage>;

// ─── List fields ──────────────────────────────────────────────────────────────

/** The gin types whose values are text, as a list field's items (`isTextList`). */
const TEXT_ITEMS: ReadonlySet<string> = new Set(['text', 'string', 'email', 'url', 'uuid']);

/** A gin type with its `optional` / `nullable` wrappers taken off. */
function unwrapped(def: GinTypeDef): GinTypeDef {
  const inner = (def.name === 'optional' || def.name === 'nullable') ? def.generic?.['T'] : undefined;
  return inner === undefined ? def : unwrapped(inner);
}

/**
 * Whether a stored type's field (its gin type) is a list of texts: `list<text>`, or a list of a text enum (`categories:
 * text[]`, `labels: ('bug' | 'idea')[]`), optional or not. Such a field is filtered by its values on the Data page,
 * `hub/records_find` and `ctx.data.find`: `has`, `hasAny`, `hasAll`, `hasNone` (`LIST_OPS`), `contains` (any value
 * holds the text), `empty`; it is never sorted.
 */
export function isTextList(def: GinTypeDef): boolean {
  const list = unwrapped(def);
  const item = list.name === 'list' ? list.generic?.['V'] : undefined;
  if (item === undefined) { return false; }
  const inner = unwrapped(item);
  const value = inner.name === 'enum' ? inner.generic?.['V'] : inner;
  return value !== undefined && TEXT_ITEMS.has(value.name);
}
