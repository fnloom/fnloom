/**
 * A task's type, categories and assignee as record refs:
 *
 * - **Types and categories** (`SetupLookup`): a task's `type` and `categories` hold `tasks/TaskType` and
 *   `tasks/Category` record ids. People and agents still name them by key; a key is resolved against the task's board
 *   (the board's own type or category first, then the one every board shares), since keys repeat across boards. Filters
 *   take keys or ids: a key there means every type or category with that key the person may use.
 * - **The assignee** (`withAssigneeRefs`): `assignee` stays as it is (a kind, an id and a name), and one hidden ref
 *   field per kind that names a person or a record follows it: `assigneePerson` (a person), `assigneeGroup` (a group),
 *   `assigneePlayer` (a `tasks/Player`). Agents, chats and Claude Code sessions are no records, so they have none. Every
 *   save of a task goes through `saveTaskRecord`, and a task saved elsewhere is put back in step by the record-changed
 *   handler and the reconcile at start (`exec/changes.ts`).
 * - **The move** (`moveTypesToRecords`): tasks kept from before hold type and category keys; once, at start, each
 *   record's keys become ids (a key that names nothing is left out) and its assignee refs are written, the estimate
 *   history's type keys become ids, and the store notes the move as done (`moves`), so it never runs again.
 */
import type { Data, StoredRecord, StoredType } from '@fnloom/sdk';
import { stored } from '../shared/index.ts';
import { isKey, type CategoryValue, type TaskTypeValue, type TaskValue } from '../shared/types.ts';
import type { TaskStore } from './store.ts';

const { Category, Task, TaskType } = stored;

/** A type or a category as the lookup keeps it. */
export interface Entry<V> {
  readonly id: string;
  readonly value: V;
}

/** The most records one page of `data.find` gives. */
const PAGE = 200;
/** The most pages of types or categories read (10 000 of each). */
const PAGES = 50;

/** Every record of a type, a page at a time. */
async function allOf<V>(data: Data, type: StoredType<V>): Promise<Array<Entry<V>>> {
  const out: Array<Entry<V>> = [];
  let cursor: string | undefined;
  for (let page = 0; page < PAGES; page++) {
    const found = await data.find(type, { query: { limit: PAGE, ...(cursor === undefined ? {} : { cursor }) } });
    for (const item of found.items) { out.push({ id: item.id, value: item.value }); }
    if (found.cursor === undefined) { break; }
    cursor = found.cursor;
  }
  return out;
}

/** Whether a type or category may be used on a board: its own, or shared (no board). */
const fits = (owner: string | undefined, board: string | undefined): boolean => owner === undefined || owner === board;

/**
 * The task types and categories, read once (a run's, or the move's), resolving what people and agents name: a key for
 * a board, or an id.
 */
export class SetupLookup {
  readonly types: ReadonlyArray<Entry<TaskTypeValue>>;
  readonly categories: ReadonlyArray<Entry<CategoryValue>>;
  readonly #types: ReadonlyMap<string, Entry<TaskTypeValue>>;
  readonly #categories: ReadonlyMap<string, Entry<CategoryValue>>;

  constructor(types: ReadonlyArray<Entry<TaskTypeValue>>, categories: ReadonlyArray<Entry<CategoryValue>>) {
    this.types = types;
    this.categories = categories;
    this.#types = new Map(types.map((entry) => [entry.id, entry]));
    this.#categories = new Map(categories.map((entry) => [entry.id, entry]));
  }

  /** Every type and category the data gives. */
  static async load(data: Data): Promise<SetupLookup> {
    const [types, categories] = await Promise.all([allOf(data, TaskType), allOf(data, Category)]);
    return new SetupLookup(types, categories);
  }

  /**
   * A type a task on `board` may have, by key (the board's own first, then the shared one) or by id (one the board may
   * use); undefined when there is none.
   */
  type(ref: string, board: string | undefined): Entry<TaskTypeValue> | undefined {
    return pick(this.types, this.#types, ref, board);
  }

  /** A type by id, whatever board it is for (what a task's record names). */
  typeById(id: string): Entry<TaskTypeValue> | undefined {
    return this.#types.get(id);
  }

  /** A category a task on `board` may have, by key or id, as `type` finds a type. */
  category(ref: string, board: string | undefined): Entry<CategoryValue> | undefined {
    return pick(this.categories, this.#categories, ref, board);
  }

  /** A category by id. */
  categoryById(id: string): Entry<CategoryValue> | undefined {
    return this.#categories.get(id);
  }

  /** The type ids a filter means: an id as it is, a key as every type with that key. */
  typeIds(refs: readonly string[]): string[] {
    return idsFor(this.types, refs);
  }

  /** The category ids a filter means, as `typeIds`. */
  categoryIds(refs: readonly string[]): string[] {
    return idsFor(this.categories, refs);
  }

  /**
   * A task's type and categories as ids: keys (kept from before they were refs, or given by a caller) resolved for its
   * board, and the ones that name nothing left out. The value itself when nothing changes.
   */
  withIds(value: TaskValue): TaskValue {
    const type = value.type === undefined ? undefined : isKey(value.type) ? this.type(value.type, value.board)?.id : value.type;
    const categories = [...new Set(value.categories.flatMap((ref) => {
      if (!isKey(ref)) { return [ref]; }
      const found = this.category(ref, value.board);
      return found === undefined ? [] : [found.id];
    }))];
    const sameCategories = categories.length === value.categories.length && categories.every((id, i) => id === value.categories[i]);
    if (type === value.type && sameCategories) { return value; }
    const next: TaskValue = { ...value, categories };
    if (type === undefined) { delete next.type; } else { next.type = type; }
    return next;
  }
}

/** One type or category by key for a board (its own, else shared) or by id (one the board may use). */
function pick<V extends { readonly key: string; readonly board?: string | undefined }>(all: ReadonlyArray<Entry<V>>, byId: ReadonlyMap<string, Entry<V>>, ref: string, board: string | undefined): Entry<V> | undefined {
  if (!isKey(ref)) {
    const found = byId.get(ref);
    return found !== undefined && fits(found.value.board, board) ? found : undefined;
  }
  const same = all.filter((entry) => entry.value.key === ref && fits(entry.value.board, board));
  return same.find((entry) => entry.value.board !== undefined && entry.value.board === board) ?? same.find((entry) => entry.value.board === undefined);
}

/** The ids some filter refs mean: an id as it is, a key as every record with that key. */
function idsFor<V extends { readonly key: string }>(all: ReadonlyArray<Entry<V>>, refs: readonly string[]): string[] {
  return [...new Set(refs.flatMap((ref) => (isKey(ref) ? all.filter((entry) => entry.value.key === ref).map((entry) => entry.id) : [ref])))];
}

// ── The assignee as refs ────────────────────────────────────────────────────

/** The hidden ref field each assignee kind that names a person or a record has. */
export const ASSIGNEE_REF_FIELDS = { person: 'assigneePerson', group: 'assigneeGroup', player: 'assigneePlayer' } as const;
export type AssigneeRefField = (typeof ASSIGNEE_REF_FIELDS)[keyof typeof ASSIGNEE_REF_FIELDS];
const REF_FIELDS: readonly AssigneeRefField[] = Object.values(ASSIGNEE_REF_FIELDS);

/** The hidden ref field the assignee fills, and the id it holds; undefined when its kind has none. */
export function assigneeRef(value: Pick<TaskValue, 'assignee'>): { readonly field: AssigneeRefField; readonly id: string } | undefined {
  const a = value.assignee;
  if (a === undefined) { return undefined; }
  switch (a.kind) {
    case 'person': return { field: ASSIGNEE_REF_FIELDS.person, id: a.id };
    case 'group': return { field: ASSIGNEE_REF_FIELDS.group, id: a.id };
    case 'player': return { field: ASSIGNEE_REF_FIELDS.player, id: a.id };
    // agents, chats and Claude Code sessions are no records
    case 'agent': case 'chat': case 'claude': return undefined;
  }
}

/** Whether a task's hidden assignee refs follow its assignee. */
export function assigneeRefsInStep(value: TaskValue): boolean {
  const want = assigneeRef(value);
  return REF_FIELDS.every((field) => value[field] === (want?.field === field ? want.id : undefined));
}

/** A task's value with its hidden assignee refs following its assignee; the value itself when they already do. */
export function withAssigneeRefs(value: TaskValue): TaskValue {
  if (assigneeRefsInStep(value)) { return value; }
  const next: TaskValue = { ...value };
  delete next.assigneePerson;
  delete next.assigneeGroup;
  delete next.assigneePlayer;
  const want = assigneeRef(value);
  if (want !== undefined) { next[want.field] = want.id; }
  return next;
}

/** Save a task record with its hidden assignee refs in step: every save of a task goes through here. */
export async function saveTaskRecord(data: Data, value: TaskValue, options: { readonly id?: string; readonly expect?: number } = {}): Promise<StoredRecord<TaskValue>> {
  return data.save(Task, withAssigneeRefs(value), { ...(options.id === undefined ? {} : { id: options.id }), ...(options.expect === undefined ? {} : { expect: options.expect }) });
}

// ── The move, once at start ─────────────────────────────────────────────────

/** The `moves` row that says the type, category and assignee refs were written. */
export const TYPE_REFS_MOVE = 'type-refs';

/**
 * Write the refs into the tasks kept from before they were refs, once: each task record's type and category keys become
 * ids for its board (a key that names nothing is left out) and its hidden assignee refs are written, one save per task
 * that changes (indexed again); the estimate history's type keys become ids for their board. A record someone changed
 * meanwhile, or one the hub refuses, is left for the next start. Once nothing is left the store notes it, and the move
 * does nothing again. Run at start, after the relations move and before `reconcile`.
 */
export async function moveTypesToRecords(deps: { readonly store: TaskStore; readonly data: Data; readonly reindex: (record: StoredRecord<TaskValue>) => Promise<void> }): Promise<{ moved: number; dropped: number; left: number; history: number } | undefined> {
  const { store, data } = deps;
  if (await store.moveDone(TYPE_REFS_MOVE)) { return undefined; }
  const lookup = await SetupLookup.load(data);
  let moved = 0;
  let dropped = 0;
  let left = 0;
  let cursor: string | undefined;
  let whole = false;
  for (let page = 0; page < 1_000; page++) {
    const found = await data.find(Task, { query: { limit: PAGE, ...(cursor === undefined ? {} : { cursor }) } });
    for (const record of found.items) {
      const withIds = lookup.withIds(record.value);
      const next = withAssigneeRefs(withIds);
      if (next === record.value) { continue; }
      dropped += (record.value.type !== undefined && withIds.type === undefined ? 1 : 0) + (record.value.categories.length - withIds.categories.length);
      try {
        const saved = await saveTaskRecord(data, next, { id: record.id, expect: record.version });
        await deps.reindex(saved);
        moved += 1;
      } catch {
        // changed meanwhile, or the hub refused it: the next start tries again
        left += 1;
      }
    }
    if (found.cursor === undefined) { whole = true; break; }
    cursor = found.cursor;
  }
  const history = await store.historyTypesToIds((key, board) => lookup.type(key, board)?.id);
  if (whole && left === 0) { await store.markMove(TYPE_REFS_MOVE, Date.now()); }
  return { moved, dropped, left, history };
}
