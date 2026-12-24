/**
 * Declared refs on stored types (`RecordStorage.refs`), as the data service enforces them:
 *
 * - **On save** (`refProblems`): every id a ref field holds must name something there now: a record of the target
 *   type (any owner's: the check is the hub's, not the asker's view), a person or group (`actors`), or a resource the
 *   hub knows (`resources`). A ref to a type the hub doesn't have (its system isn't installed) isn't checked.
 * - **On removal** (`applyRemovalRules`): the refs other types declare onto the removed record's type are applied, in
 *   the removal's own transaction: `refuse` stops it while any record names it, `clear` takes the id out of every
 *   record that names it (each a new version, told and indexed like any change), `keep` leaves them (the ref then names
 *   nothing and shows as missing). Clearing is bounded (`FNLOOM_RECORD_CLEAR_MAX`): more than that refuses the removal.
 *   Clearing changes values only, so it never removes anything further.
 *
 * Every read here is a query on the record queries' indexed paths (`record-indexes.ts`), never a scan in code.
 */
import { reject } from '@ayepi/core';
import {
  ActorId, isRecordTarget, RecordId, refsTo, ResourceUri,
  type DataRecord, type Filter, type GinTypeDef, type Json, type QualifiedName, type RecordRef, type RecordRefTarget, type RecordStorage, type RefsOfType,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';

/** A stored type as the ref rules read the catalog: its name, definition and storage. */
export interface RefType extends RefsOfType {
  readonly def: GinTypeDef;
  readonly records?: RecordStorage | undefined;
}

/** The ids a ref field holds in a value: one, a list, or none (absent, null, or not text). */
export function idsIn(value: unknown, field: string): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const held: unknown = Object.entries(value).find(([key]) => key === field)?.[1];
  if (typeof held === 'string') return held === '' ? [] : [held];
  return Array.isArray(held) ? held.filter((id): id is string => typeof id === 'string' && id !== '') : [];
}

/** The ids among `ids` that name nothing of a ref's target (`store` reads as the hub). */
async function missingOf(store: HubStore, to: RecordRefTarget, ids: readonly string[], known: (type: QualifiedName) => boolean, mayName: (uri: string) => Promise<boolean>): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  if (isRecordTarget(to)) {
    if (!known(to)) return [];
    const ids = unique.flatMap((id) => { const parsed = RecordId.safeParse(id); return parsed.success ? [parsed.data] : []; });
    const found = await store.recordQueries.find({ type: to, ids, filters: [], sort: [], offset: 0, limit: unique.length });
    const there = new Set<string>(found.items.map((record) => record.id));
    return unique.filter((id) => !there.has(id));
  }
  const missing: string[] = [];
  for (const id of unique) {
    if (to === 'resource') {
      const uri = ResourceUri.safeParse(id);
      if (!uri.success || await store.table('resources').get(uri.data) === undefined || !(await mayName(uri.data))) missing.push(id);
      continue;
    }
    const actorId = ActorId.safeParse(id);
    const actor = actorId.success ? await store.table('actors').get(actorId.data) : undefined;
    const kinds = to === 'person' ? ['user'] : to === 'group' ? ['group'] : ['user', 'group'];
    if (actor === undefined || !kinds.includes(actor.kind)) missing.push(id);
  }
  return missing;
}

/** What a target is called in a problem: a type's name, or "person", "group", … */
const targetWords = (to: RecordRefTarget): string => (to === 'actor' ? 'person or group' : to);

/**
 * Why a value's refs are refused, one line per field: the ids it names that aren't there. `known` says whether the hub
 * has a stored type (a ref to one it doesn't have isn't checked).
 */
export async function refProblems(store: HubStore, storage: RecordStorage, value: unknown, known: (type: QualifiedName) => boolean, mayName: (uri: string) => Promise<boolean>): Promise<Array<{ readonly field: string; readonly message: string }>> {
  const problems: Array<{ field: string; message: string }> = [];
  for (const [field, ref] of Object.entries(storage.refs ?? {})) {
    const missing = await missingOf(store, ref.to, idsIn(value, field), known, mayName);
    if (missing.length > 0) problems.push({ field, message: `no ${targetWords(ref.to)} ${missing.join(', ')}` });
  }
  return problems;
}

/** The filter that finds the records whose `field` names `id`: equal to it, or holding it in a list. */
function naming(field: string, id: string, many: boolean): { filters: Filter[]; lists: string[] } {
  return many ? { filters: [{ field, op: 'has', value: id }], lists: [field] } : { filters: [{ field, op: 'is', value: id }], lists: [] };
}

/** A record's value with a ref to `id` cleared: a single ref's field left out, a list ref without the id. */
export function clearedValue(value: Json, field: string, id: string, many: boolean): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  if (!many) {
    const { [field]: _gone, ...rest } = value;
    return rest;
  }
  const held = value[field];
  return { ...value, [field]: Array.isArray(held) ? held.filter((one) => one !== id) : held ?? null };
}

/** One ref that names a removed record, with how many records it held. */
export interface RefUse {
  readonly type: QualifiedName;
  readonly field: string;
  readonly records: number;
}

/** What the removal rules did: the records cleared (to version, index and tell once committed), and the refs applied. */
export interface RemovalOutcome {
  readonly cleared: ReadonlyArray<{ readonly before: DataRecord; readonly after: DataRecord }>;
  readonly uses: readonly RefUse[];
}

/**
 * Apply the refs that name `removed`'s type, inside the removal's transaction (`tx`): refused (409) while a `refuse`
 * ref holds it, or a `clear` ref holds it in more than `clearMax` records; else every `clear` ref's records lose it,
 * each saved by `write` as a new version.
 */
export async function applyRemovalRules(
  tx: HubStore, removed: DataRecord, types: Iterable<RefType>, clearMax: number,
  write: (before: DataRecord, value: Json) => Promise<DataRecord>,
): Promise<RemovalOutcome> {
  const rules = refsTo(removed.type, types).filter(({ ref }) => (ref.onRemove ?? 'keep') !== 'keep');
  const uses: RefUse[] = [];
  const holders = async (from: QualifiedName, field: string, ref: RecordRef, limit: number) => {
    const { filters, lists } = naming(field, removed.id, ref.many === true);
    const found = await tx.recordQueries.find({ type: from, filters, lists, sort: [], offset: 0, limit });
    // counted to the page's end (`limit`): "more than" past it
    const total = found.total - found.items.filter((record) => record.id === removed.id).length;
    return { items: found.items.filter((record) => record.id !== removed.id), total, many: `${found.capped === true ? 'more than ' : ''}${String(total)}` };
  };
  // refusals first, so a refused removal changes nothing
  for (const { from, field, ref } of rules.filter(({ ref }) => ref.onRemove === 'refuse')) {
    const found = await holders(from, field, ref, 2);
    if (found.total > 0) {
      throw reject(409, 'RECORD_REFERENCED', `${removed.id} is named by ${found.many} ${from} record${found.many === '1' ? '' : 's'} (${field}), which refuse its removal: change or remove them first`);
    }
  }
  const clears: Array<{ from: QualifiedName; field: string; ref: RecordRef; items: DataRecord[] }> = [];
  for (const { from, field, ref } of rules.filter(({ ref }) => ref.onRemove === 'clear')) {
    const found = await holders(from, field, ref, clearMax + 1);
    if (found.total > clearMax) {
      throw reject(409, 'RECORD_REFERENCED', `${removed.id} is named by ${found.many} ${from} records (${field}), more than the ${String(clearMax)} a removal clears: change some of them first`);
    }
    if (found.items.length > 0) clears.push({ from, field, ref, items: found.items });
  }
  const cleared: Array<{ before: DataRecord; after: DataRecord }> = [];
  // a record named by two clearing refs is cleared of both, one version each
  const latest = new Map<string, DataRecord>();
  for (const clear of clears) {
    for (const item of clear.items) {
      const before = latest.get(item.id) ?? item;
      const after = await write(before, clearedValue(before.value, clear.field, removed.id, clear.ref.many === true));
      latest.set(item.id, after);
      cleared.push({ before, after });
    }
    uses.push({ type: clear.from, field: clear.field, records: clear.items.length });
  }
  return { cleared, uses };
}
