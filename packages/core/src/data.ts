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

/** A top-level field of a stored type's value, as refs and indexes name it: letters, digits and `_` (a plain JSON path). */
export const RecordFieldName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a top-level field name: letters, digits and _');
export type RecordFieldName = z.infer<typeof RecordFieldName>;

/**
 * The things of the hub's own a ref may name besides records: a person (`person`, a user's actor id), a group (`group`),
 * either (`actor`), or a resource the hub knows (`resource`, its uri: a file, a page).
 */
export const RECORD_REF_HUB_TARGETS = ['person', 'group', 'actor', 'resource'] as const;
export const RecordRefHubTarget = z.enum(RECORD_REF_HUB_TARGETS);
export type RecordRefHubTarget = z.infer<typeof RecordRefHubTarget>;

/** What a ref names: the records of a stored type (its qualified name, any system's), or a thing of the hub's own. */
export const RecordRefTarget = z.union([RecordRefHubTarget, QualifiedName]);
export type RecordRefTarget = z.infer<typeof RecordRefTarget>;

/** Whether a ref target is a stored type (not a person, group or resource). */
export function isRecordTarget(to: RecordRefTarget): to is QualifiedName {
  return !RecordRefHubTarget.safeParse(to).success;
}

/**
 * What happens to the records that name a removed record: `keep` them as they are (the ref then names nothing and shows
 * as missing), `clear` the ref (a single ref's field is left out, a list ref loses that id; each record a new version),
 * or `refuse` the removal while any record names it.
 */
export const RecordRefRemoval = z.enum(['keep', 'clear', 'refuse']);
export type RecordRefRemoval = z.infer<typeof RecordRefRemoval>;

/**
 * A declared ref (a foreign key): a top-level field of a stored type that holds the id of something else (`many`: a list
 * of them). The hub refuses a save that names an id `to` has none of, applies `onRemove` (default `keep`) when a record
 * it names is removed, indexes the field, links its cells to the record named on the Data page, and lets queries join
 * across it. `inverse` names the has-many side on the target (`tasks` on a board, for a task's `board`), for queries.
 */
export const RecordRef = z.object({
  to: RecordRefTarget,
  /** The field holds a list of ids (`g.list(g.text())`), not one. */
  many: z.boolean().optional(),
  /** The has-many side's name on the target type, for queries (`board.tasks`); only for a stored type target. */
  inverse: RecordFieldName.optional(),
  /** What a removal of a record it names does (a stored type target only; default `keep`). */
  onRemove: RecordRefRemoval.optional(),
});
export type RecordRef = z.infer<typeof RecordRef>;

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
   * Fields written by someone other than the person (a mail's text and subject, a shared file's name): a top-level
   * field (a text, or a list or object whose every text is meant), or a dotted path into a list's items or an object
   * (`to.name`). Wherever the hub puts a record in front of a model (`hub/records_find`, `hub/record_get`, a record
   * table's cells) they are fenced as untrusted (`untrusted.ts`, `fenceRecordValue`), so nothing in them reads as an
   * instruction.
   */
  untrusted: z.array(z.string().min(1)).optional(),
  search: z.object({
    /** Top-level text fields matched by text search, in order of weight. */
    text: z.array(z.string().min(1)),
    /** Whether records are embedded for semantic search (by the hub's embedder, as a model call). */
    embed: z.boolean(),
  }),
  /** Declared refs (foreign keys), by the field that holds the ids (`RecordRef`). */
  refs: z.record(RecordFieldName, RecordRef).optional(),
  /** Top-level fields the hub indexes besides the refs (the ones lists filter or sort on most: `state`, `due`). */
  indexes: z.array(RecordFieldName).optional(),
  /**
   * `false`: the hub's record events for this type (`<system>/<Type>.created|updated|removed`) start off, because the
   * system's own events say what its changes mean (absent: on, unless the type is synced from a service).
   */
  events: z.literal(false).optional(),
}).superRefine((storage, issues) => {
  for (const problem of refsProblems(storage)) issues.addIssue({ code: 'custom', message: problem.message, path: problem.path });
});
export type RecordStorage = z.infer<typeof RecordStorage>;

/** A problem with a stored type's refs or indexes, at a path under `records`. */
export interface RecordStorageProblem {
  readonly path: Array<string | number>;
  readonly message: string;
}

/**
 * What is wrong with a stored type's refs and indexes on their own (`RecordStorage` refuses it): an `inverse` or an
 * `onRemove` other than `keep` on a ref to a person, group or resource (only records are removed and queried back), an
 * inverse named twice, a field indexed twice. What needs the type's fields is `refFieldProblems`.
 */
export function refsProblems(storage: Pick<RecordStorage, 'refs' | 'indexes'>): RecordStorageProblem[] {
  const problems: RecordStorageProblem[] = [];
  const inverses = new Map<string, string>();
  for (const [field, ref] of Object.entries(storage.refs ?? {})) {
    if (!isRecordTarget(ref.to)) {
      if (ref.inverse !== undefined) problems.push({ path: ['refs', field, 'inverse'], message: `${field} names a ${ref.to}, which has no inverse: only a ref to a stored type has one` });
      if (ref.onRemove !== undefined && ref.onRemove !== 'keep') {
        problems.push({ path: ['refs', field, 'onRemove'], message: `${field} names a ${ref.to}: only a ref to a stored type clears or refuses on removal` });
      }
      continue;
    }
    if (ref.inverse === undefined) continue;
    const key = `${ref.to}.${ref.inverse}`;
    const other = inverses.get(key);
    if (other !== undefined) problems.push({ path: ['refs', field, 'inverse'], message: `${field} and ${other} both name ${key}` });
    inverses.set(key, field);
  }
  const indexed = new Set<string>();
  for (const [at, field] of (storage.indexes ?? []).entries()) {
    if (indexed.has(field)) problems.push({ path: ['indexes', at], message: `${field} is indexed twice` });
    indexed.add(field);
  }
  return problems;
}

/** A gin type's field shape for a ref: one id, a list of ids, or neither. */
function refShape(def: GinTypeDef): 'one' | 'many' | undefined {
  const inner = unwrapped(def);
  if (TEXT_ITEMS.has(inner.name) || inner.name.includes('/')) return 'one';
  if (isTextList(inner)) return 'many';
  const item = inner.name === 'list' ? inner.generic?.['V'] : undefined;
  return item !== undefined && unwrapped(item).name.includes('/') ? 'many' : undefined;
}

/**
 * What is wrong with a stored type's refs and indexes against its definition: each names one of its top-level fields;
 * a ref's field holds text (an id; a named type is taken on trust), or a list of them for `many`; a single ref that
 * clears on removal may be absent (an optional field), since clearing leaves it out.
 */
export function refFieldProblems(def: GinTypeDef, storage: Pick<RecordStorage, 'refs' | 'indexes'>): RecordStorageProblem[] {
  const props = def.name === 'obj' && typeof def.props === 'object' ? def.props : undefined;
  const problems: RecordStorageProblem[] = [];
  const propOf = (field: string): GinTypeDef | undefined => (props !== undefined && Object.hasOwn(props, field) ? props[field]?.type : undefined);
  for (const [field, ref] of Object.entries(storage.refs ?? {})) {
    const type = propOf(field);
    if (type === undefined) { problems.push({ path: ['refs', field], message: `${field} is not a top-level field of the type` }); continue; }
    const shape = refShape(type);
    const many = ref.many === true;
    if (shape === undefined || (shape === 'many') !== many) {
      problems.push({ path: ['refs', field], message: many ? `${field} is a list ref: the field must be a list of texts` : `${field} is a ref: the field must be text (an id)` });
      continue;
    }
    if (!many && ref.onRemove === 'clear' && type.name !== 'optional' && type.name !== 'nullable') {
      problems.push({ path: ['refs', field, 'onRemove'], message: `${field} clears on removal, so it must be optional` });
    }
  }
  for (const [at, field] of (storage.indexes ?? []).entries()) {
    if (propOf(field) === undefined) problems.push({ path: ['indexes', at], message: `${field} is not a top-level field of the type` });
  }
  return problems;
}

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
 * The code of a save refused because the record moved on past the version it `expect`ed (409): the hub's and the SDK's
 * test hub's alike, so a system's conflict branch runs the same under test (`isRecordMoved` in the SDK reads it).
 */
export const RECORD_MOVED_ON = 'RECORD_MOVED_ON';

/**
 * Add a record (no `id`) or replace one; for a `value` type there is one record and `id` is left out. `expect` makes the
 * save fail when the record moved on past that version (two people editing at once): `RECORD_MOVED_ON`.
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

/** The most records one batch read, save or removal takes (`recordsGet`, `recordsSave`, `recordsRemove`). */
export const RECORD_BATCH_MAX = 500;

/** Several records of one type by id, in one call; the ones gone or not the asker's to see are left out of the answer. */
export const RecordsGet = z.object({ type: QualifiedName, ids: z.array(RecordId).min(1).max(RECORD_BATCH_MAX), run: RunId.optional() });
export type RecordsGet = z.infer<typeof RecordsGet>;

/** One save of a batch: as `RecordSave`, without the type and run the batch names once. */
export const RecordsSaveItem = RecordSave.omit({ type: true, run: true });
export type RecordsSaveItem = z.infer<typeof RecordsSaveItem>;

/** Several saves of records of one type, in one call. Each is its own save: one refused leaves the others done. */
export const RecordsSave = z.object({ type: QualifiedName, items: z.array(RecordsSaveItem).min(1).max(RECORD_BATCH_MAX), run: RunId.optional() });
export type RecordsSave = z.infer<typeof RecordsSave>;

/** Why one save of a batch was refused: the code and words a single save would have thrown with, and its HTTP status. */
export const RecordSaveRefusal = z.object({ code: z.string(), message: z.string(), status: z.number().int().optional() });
export type RecordSaveRefusal = z.infer<typeof RecordSaveRefusal>;

/** Each save's outcome, in the order of the items: the saved record, or why it was refused. */
export const RecordsSaved = z.object({
  results: z.array(z.union([z.object({ record: DataRecord }), z.object({ refused: RecordSaveRefusal })])),
});
export type RecordsSaved = z.infer<typeof RecordsSaved>;

/** Remove several records of one type, in one call; the answer names the ones that were there. */
export const RecordsRemove = z.object({ type: QualifiedName, ids: z.array(RecordId).min(1).max(RECORD_BATCH_MAX), run: RunId.optional() });
export type RecordsRemove = z.infer<typeof RecordsRemove>;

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
