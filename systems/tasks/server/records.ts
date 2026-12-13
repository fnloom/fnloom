/**
 * Task records and the store's index kept in step: a task's index row and the relations its refs hold from its record
 * (`indexOf`, `indexTask`), the assignee as one text key (`assigneeKey`), and the handler for records changed outside
 * this system's fns (the Data page, `hub/record_save`), which rebuilds the task's index row and relations, or a board's
 * access rows.
 *
 * **Dependency on the hub (record-changed events).** The hub is gaining an event that tells a stored type's own
 * system when one of its records is saved or removed. Until its shape lands in `@fnloom/core`'s `SystemEvent`, this
 * module takes `RecordChange` (below), and `impl.ts` wires `onRecordChanged` into `events` once the event type exists;
 * the integration step maps the hub's event onto `RecordChange`. Without it, an edit made on the Data page reaches the
 * index the next time a fn of this system saves that task.
 */
import { parseValue, type Data } from '@fnloom/sdk';
import { stored } from '../shared/index.ts';
import { isClosed } from '../shared/states.ts';
import { subStatusKey } from '../shared/styles.ts';
import type { Assignee, BoardValue, TaskValue } from '../shared/types.ts';
import { linksOf } from './links.ts';
import type { Db, IndexInput, TaskStore } from './store.ts';

/** The stored types, as `ctx.data` takes them. */
const { Board, Task } = stored;

/** A record saved or removed outside this system's fns, as the hub tells the type's system. */
export interface RecordChange {
  /** The stored type's qualified name (`tasks/Task`). */
  readonly type: string;
  readonly id: string;
  readonly change: 'saved' | 'removed';
  readonly version?: number | undefined;
  /** The record's value as saved (JSON), when the event carries it; read with `data.get` otherwise. */
  readonly value?: unknown;
}

/** An assignee as one key, for the index: `person:act_1`, `agent:code/builder`. */
export function assigneeKey(assignee: Pick<Assignee, 'kind' | 'id'> | undefined): string | null {
  return assignee === undefined ? null : `${assignee.kind}:${assignee.id}`;
}

/** A timestamp field as ms, or null. */
const ms = (value: Date | undefined): number | null => (value === undefined ? null : value.getTime());

/** A task's index row from its record. */
export function indexOf(id: string, version: number, task: TaskValue, times: { created: number; updated: number }): IndexInput {
  return {
    id,
    board: task.board,
    name: task.name,
    state: task.state,
    sub_status: task.subStatus ?? null,
    sub_key: subStatusKey(task.subStatus) === '' ? null : subStatusKey(task.subStatus),
    type: task.type ?? null,
    assignee: assigneeKey(task.assignee),
    executor: task.executor ?? null,
    priority: task.priority,
    due: ms(task.due),
    start_at: ms(task.start),
    scheduled: ms(task.scheduled),
    est_time: task.estimate?.time ?? null,
    created: times.created,
    updated: times.updated,
    done_at: ms(task.doneAt) ?? (isClosed(task.state) ? times.updated : null),
    version,
  };
}

/**
 * Index a task from its record: its row and categories (`putTask`), and the relations its refs hold (`putLinks`), so
 * the records stay the relations' source and the store their index.
 */
export async function indexTask(store: TaskStore, id: string, version: number, value: TaskValue, times: { created: number; updated: number }, db?: Db): Promise<void> {
  await store.putTask(indexOf(id, version, value, times), value.categories, db);
  await store.putLinks(id, linksOf(id, value), times.updated, db);
}

/** A board's access rows from its record. */
export function boardRows(id: string, board: BoardValue): { row: { id: string; owner: string; name: string; paused: boolean; due_soon: number | null }; members: Array<{ actor: string; role: BoardValue['members'][number]['role'] }> } {
  return { row: { id, owner: board.owner, name: board.name, paused: board.paused === true, due_soon: board.dueSoon ?? null }, members: board.members.map((member) => ({ actor: member.actor, role: member.role })) };
}

/**
 * A task or board record changed outside the system: rebuild its index rows. A removed task's relations go with it
 * (and the graph is worked out again); a board's access rows follow its record. Other types need no index.
 */
export async function onRecordChanged(change: RecordChange, deps: { readonly store: TaskStore; readonly data: Data; readonly now: () => number }): Promise<void> {
  if (change.type === Task.name) {
    if (change.change === 'removed') { await deps.store.serial(() => deps.store.dropTask(change.id)); return; }
    const record = change.value === undefined ? await deps.data.get(Task, change.id) : undefined;
    const value = record?.value ?? (change.value === undefined ? undefined : parseValue(Task, change.value));
    if (value === undefined) { await deps.store.serial(() => deps.store.dropTask(change.id)); return; }
    const had = await deps.store.row(change.id);
    const now = deps.now();
    const version = change.version ?? record?.version ?? (had?.version ?? 0) + 1;
    await deps.store.serial(() => indexTask(deps.store, change.id, version, value, { created: had?.created ?? record?.createdAt ?? now, updated: record?.updatedAt ?? now }));
    return;
  }
  if (change.type === Board.name) {
    if (change.change === 'removed') { await deps.store.dropBoard(change.id); return; }
    const value = change.value === undefined ? (await deps.data.get(Board, change.id))?.value : parseValue(Board, change.value);
    if (value === undefined) { await deps.store.dropBoard(change.id); return; }
    const rows = boardRows(change.id, value);
    await deps.store.putBoard(rows.row, rows.members);
  }
}
