/**
 * Tasks and boards changed outside the system's fns (the Data page, `hub/records_save`, another system), as the hub
 * tells the type's own system (`onRecordChanged`), and the reconcile at start that catches changes made while the
 * system was away (the hub tells at most once):
 *
 * - the index row and board rows follow the record (`records.ts onRecordChanged`);
 * - a state change is a transition, by whoever made it;
 * - a task closed there gets what `tasks/complete` and `tasks/cancel` give: done adds its estimate history and moves
 *   an after-done repeat on; what it blocked and is now ready, or was unblocked by a cancel, has its assignee told;
 *   review tells the assignee; a new assignee is told.
 *
 * Notices go to the outbox, which the dispatcher delivers. The system's own saves are indexed by the fns that make
 * them; should the hub tell of one it made for the system (a ref cleared because a task the system removed was named),
 * it is indexed here when its row is behind.
 *
 * - a task whose hidden assignee refs no longer follow its assignee (the assignee changed there, or a removed player's
 *   ref was cleared) is saved again by the system with them in step (`putInStep`; a player that is gone leaves the task
 *   unassigned).
 *
 * Relations kept in the store before they were record refs are written into the records that hold them once, at
 * start (`moveRelationsToRecords`).
 */
import type { RecordChange as HubRecordChange } from '@fnloom/core';
import type { Data } from '@fnloom/sdk';
import { parseValue } from '@fnloom/sdk';
import { stored, tasks } from '../../shared/index.ts';
import { isClosed } from '../../shared/states.ts';
import { subStatusAfterMove, type TaskStyles } from '../../shared/styles.ts';
import type { TaskValue } from '../../shared/types.ts';
import { refreshGraph } from '../graph.ts';
import type { Relation } from '../../shared/graph.ts';
import { holderOf, withLink } from '../links.ts';
import { assigneeKey, indexTask, onRecordChanged, type RecordChange } from '../records.ts';
import { assigneeOf, withSubStatus } from '../service.ts';
import type { TaskStore } from '../store.ts';
import { assigneeRef, assigneeRefsInStep, saveTaskRecord, withAssigneeRefs } from '../typerefs.ts';
import { afterDone } from './series.ts';
import { assigned, boardChanged, clip, emit, stateChanged, type TaskEmitter } from '../events.ts';

const { Attachment, Board, Comment, Player, Task } = stored;

/** The hub's change as the index handler takes it. */
export function recordChangeOf(change: HubRecordChange): RecordChange {
  return {
    type: change.type, id: change.id, change: change.change === 'removed' ? 'removed' : 'saved', version: change.version,
    ...(change.after === undefined ? {} : { value: change.after }),
  };
}

/** A task's value from a change's JSON, or undefined. */
function taskOf(json: unknown): TaskValue | undefined {
  if (json === undefined || json === null) { return undefined; }
  try { return parseValue(Task, json); } catch { return undefined; }
}

/** Tell an assignee (a person or group) through the outbox. */
async function notice(store: TaskStore, task: TaskValue, id: string, title: string, body: string, now: number, except?: string): Promise<void> {
  const a = task.assignee;
  if (a === undefined || (a.kind !== 'person' && a.kind !== 'group') || a.id === except) { return; }
  await store.addNotice({ to_actor: a.id, task: id, title, body, at: now });
}

/** What may become ready when a task closes: what it blocks and their descendants, and its parent. */
async function followersOf(store: TaskStore, id: string): Promise<string[]> {
  const relations = await store.relationsTouching([id], ['blocks', 'parent']);
  const found = new Set<string>();
  let frontier = relations.filter((r) => r.kind === 'blocks' && r.from === id).map((r) => r.to);
  const parent = relations.find((r) => r.kind === 'parent' && r.to === id)?.from;
  while (frontier.length > 0) {
    for (const f of frontier) { found.add(f); }
    const down = (await store.relationsTouching(frontier, ['parent'])).filter((r) => frontier.includes(r.from)).map((r) => r.to).filter((to) => !found.has(to));
    frontier = [...new Set(down)];
  }
  if (parent !== undefined) { found.add(parent); }
  return [...found];
}

/** A change from outside the fns: the index, a transition, and what closing or handing it over sets off. */
export async function onTaskRecordChanged(change: HubRecordChange, deps: { readonly store: TaskStore; readonly data: Data; readonly now: () => number; readonly embed?: (texts: string[]) => Promise<number[][]>; readonly styles?: TaskStyles | undefined; readonly emitter?: TaskEmitter | undefined }): Promise<void> {
  const { store } = deps;
  if (change.bySystem === 'tasks') { await catchUp(change, deps); return; }
  if (deps.emitter !== undefined) { await tellOutside(change, deps.data, deps.emitter); }
  const before = change.type === Task.name ? await store.row(change.id) : undefined;
  const readyBefore = new Set<string>();
  const changedAfter = taskOf(change.after);
  const was = taskOf(change.before);
  const from = was?.state ?? before?.state;
  // a state change made elsewhere resets the sub-status too, and the assignee refs follow the assignee (the record is
  // saved again by the system)
  const reset = changedAfter === undefined ? undefined
    : await putInStep(deps, change.id, change.version, { state: from, subStatus: was?.subStatus ?? before?.sub_status ?? undefined }, changedAfter);
  const after = reset?.value ?? changedAfter;
  const closing = before !== undefined && after !== undefined && !isClosed(before.state) && isClosed(after.state);
  const followers = closing ? await followersOf(store, change.id) : [];
  if (closing) { for (const row of await store.rows(followers)) { if (row.ready) { readyBefore.add(row.id); } } }

  await onRecordChanged(reset === undefined ? recordChangeOf(change) : { ...recordChangeOf(change), value: reset.value, version: reset.version }, deps);
  if (change.type !== Task.name || after === undefined) { return; }
  const now = deps.now();
  const by = change.by ?? change.bySystem ?? 'someone';
  if (from !== after.state) {
    await store.addTransition({ task: change.id, from, to: after.state, fromSub: was?.subStatus ?? before?.sub_status ?? undefined, toSub: after.subStatus, by, run: change.run, note: 'Changed outside the tasks fns.', at: now });
    if (after.state !== 'active') { await store.dropLease(change.id); }
    if (deps.emitter !== undefined) { await stateChanged(deps.emitter, { task: change.id, value: after, from, to: after.state, by, note: 'Changed outside the tasks fns.' }); }
  }
  if (deps.emitter !== undefined && (change.change === 'created' || was !== undefined || before !== undefined)) {
    const fromAssignee = was?.assignee ?? (before === undefined ? undefined : assigneeOf(before.assignee));
    await assigned(deps.emitter, { task: change.id, value: after, from: fromAssignee, executorFrom: was?.executor ?? before?.executor ?? undefined, by });
  }
  if (assigneeKey(after.assignee) !== assigneeKey(was?.assignee) && after.assignee !== undefined && from !== undefined) {
    await notice(store, after, change.id, `Assigned to you: ${after.name}`, 'You were given this task.', now, change.by);
  }
  if (from !== after.state && after.state === 'review') {
    await notice(store, after, change.id, `Needs review: ${after.name}`, 'It is finished and waits for someone to accept it (or send it back).', now, change.by);
  }
  if (!closing) { return; }
  if (after.state === 'done') {
    const text = [after.name, after.details ?? ''].join('\n').trim();
    let embedding: number[] | undefined;
    try { embedding = deps.embed === undefined ? undefined : (await deps.embed([text]))[0]; } catch { embedding = undefined; }
    const measures = (amounts: TaskValue['actual'], extra = 0): Record<string, number> => {
      const out: Record<string, number> = {};
      if (amounts?.time !== undefined) { out['time'] = amounts.time; }
      if (amounts?.cost !== undefined || extra > 0) { out['cost'] = (amounts?.cost ?? 0) + extra; }
      for (const c of amounts?.custom ?? []) { out[c.measure] = c.amount; }
      return out;
    };
    await store.addHistory({ task: change.id, type: after.type, assignee: assigneeKey(after.assignee) ?? undefined, board: after.board, text, embedding, estimate: measures(after.estimate), actual: measures(after.actual, after.spent ?? 0), doneAt: after.doneAt?.getTime() ?? now });
    await afterDone(store, change.id, now);
  }
  await refreshGraph(store, now, true);
  for (const row of await store.rows(followers)) {
    if (!row.ready || readyBefore.has(row.id)) { continue; }
    const dependent = (await deps.data.get(Task, row.id))?.value;
    if (dependent === undefined) { continue; }
    const why = after.state === 'cancelled' ? `"${after.name}" was cancelled, so "${row.name}" no longer waits for it.` : 'Nothing it waits for is open any more: it can be started.';
    await notice(store, dependent, row.id, after.state === 'cancelled' ? `Unblocked: ${row.name}` : `Ready: ${row.name}`, why, now, change.by);
  }
}

/** Board, comment and attachment changes made outside the fns: a pause, people, a comment or an attachment added. */
async function tellOutside(change: HubRecordChange, data: Data, emitter: TaskEmitter): Promise<void> {
  const by = change.by ?? change.bySystem;
  try {
    if (change.type === Board.name && change.change !== 'removed' && change.after !== undefined) {
      const after = parseValue(Board, change.after);
      const before = change.before === undefined ? undefined : parseValue(Board, change.before);
      await boardChanged(emitter, change.id, before, after, by);
    }
    if (change.type === Comment.name && change.change === 'created' && change.after !== undefined) {
      const comment = parseValue(Comment, change.after);
      const task = (await data.get(Task, comment.task))?.value;
      if (task !== undefined) { await emit(emitter, tasks.events['task.commented'], { task: comment.task, name: task.name, comment: change.id, by: comment.by, text: clip(comment.body) ?? '' }); }
    }
    if (change.type === Attachment.name && change.change === 'created' && change.after !== undefined) {
      const attachment = parseValue(Attachment, change.after);
      const task = (await data.get(Task, attachment.task))?.value;
      if (task !== undefined) { await emit(emitter, tasks.events['task.attached'], { task: attachment.task, name: task.name, attachment: change.id, uri: attachment.uri, label: attachment.name, by: attachment.by }); }
    }
  } catch {
    // a value that doesn't read is the index's to deal with, not the events'
  }
}

/**
 * A change the system made itself: the fn that saved it indexed it, but a save the hub made for it (a ref cleared from a
 * task because a task it named was removed) has no fn behind it, so a row behind the record's version is indexed again
 * (the hub tells a system of its own changes only in this case, if at all).
 */
async function catchUp(change: HubRecordChange, deps: { readonly store: TaskStore }): Promise<void> {
  if (change.type !== Task.name || change.change === 'removed') { return; }
  const value = taskOf(change.after);
  const row = await deps.store.row(change.id);
  if (value === undefined || row === undefined || row.version >= change.version) { return; }
  await deps.store.serial(() => indexTask(deps.store, change.id, change.version, value, { created: row.created, updated: change.at }));
}

/**
 * Move the relations kept in the store's old `relations` table (before relations were record refs) into the records
 * that hold them (`links.ts`), once: each holder's record gets the ones it lacks (one save per task), is indexed again,
 * and its old rows are deleted. A relation naming a task that is gone is dropped; one a one-only field can't take (a
 * second parent, duplicate, repeat or find) is dropped too, the record's own kept. A record someone changed meanwhile
 * keeps its old rows for the next start. Run at start before `reconcile`; with no old rows left it does nothing.
 */
export async function moveRelationsToRecords(deps: { readonly store: TaskStore; readonly data: Data; readonly now: () => number }): Promise<{ moved: number; dropped: number; left: number }> {
  const { store, data } = deps;
  const legacy = await store.legacyRelations();
  if (legacy.length === 0) { return { moved: 0, dropped: 0, left: 0 }; }
  const byHolder = new Map<string, Relation[]>();
  for (const relation of legacy) {
    const { holder } = holderOf(relation);
    byHolder.set(holder, [...(byHolder.get(holder) ?? []), relation]);
  }
  const exists = new Map<string, boolean>();
  const there = async (id: string): Promise<boolean> => {
    const known = exists.get(id);
    if (known !== undefined) { return known; }
    const found = (await data.get(Task, id)) !== undefined;
    exists.set(id, found);
    return found;
  };
  let moved = 0;
  let dropped = 0;
  let left = 0;
  for (const [holder, relations] of byHolder) {
    const record = await data.get(Task, holder);
    if (record === undefined) { await store.dropLegacy(relations); dropped += relations.length; continue; }
    let value = record.value;
    for (const relation of relations) {
      const { other } = holderOf(relation);
      const next = await there(other) ? withLink(value, holder, relation) : undefined;
      if (next === undefined || 'problem' in next) { dropped += 1; continue; }
      if (next !== value) { moved += 1; }
      value = next;
    }
    try {
      if (value !== record.value) {
        const saved = await saveTaskRecord(data, value, { id: holder, expect: record.version });
        const row = await store.row(holder);
        await store.serial(() => indexTask(store, holder, saved.version, saved.value, { created: row?.created ?? saved.createdAt, updated: saved.updatedAt }));
      }
      await store.dropLegacy(relations);
    } catch {
      // changed meanwhile (or the hub refused it): its old rows stay for the next start
      left += relations.length;
    }
  }
  return { moved, dropped, left };
}

/**
 * A task changed outside the fns, put back in step: its sub-status as `subStatusAfterMove` says when its state changed,
 * and its hidden assignee refs following its assignee (an assignee player that is gone leaves it unassigned). Saved
 * again by the system when that differs (only over the version the change made, so a later change is never
 * overwritten): the record as saved, or undefined when it was left as it is.
 */
export async function putInStep(
  deps: { readonly data: Data; readonly styles?: TaskStyles | undefined },
  id: string, version: number | undefined,
  before: { readonly state: TaskValue['state'] | undefined; readonly subStatus: string | undefined },
  after: TaskValue,
): Promise<{ value: TaskValue; version: number; updatedAt: number } | undefined> {
  const moved = before.state !== undefined && before.state !== after.state;
  const sub = moved ? subStatusAfterMove(deps.styles, { state: before.state, subStatus: before.subStatus }, after) : after.subStatus;
  if (sub === after.subStatus && assigneeRefsInStep(after)) { return undefined; }
  let next = withSubStatus(after, sub);
  const want = assigneeRef(next);
  if (want?.field === 'assigneePlayer' && next.assigneePlayer !== want.id && await deps.data.get(Player, want.id).catch(() => undefined) === undefined) {
    next = { ...next };
    delete next.assignee;
  }
  next = withAssigneeRefs(next);
  try {
    const saved = await saveTaskRecord(deps.data, next, { id, ...(version === undefined ? {} : { expect: version }) });
    return { value: saved.value, version: saved.version, updatedAt: saved.updatedAt };
  } catch {
    // someone changed it again meanwhile: their change comes as its own event
    return undefined;
  }
}

/**
 * Catch up with changes made while the system was away: every task record whose version differs from its index row
 * is indexed again, index rows with no record are dropped, and boards are indexed again. Paged; at most `limit` tasks.
 */
export async function reconcile(deps: { readonly store: TaskStore; readonly data: Data; readonly now: () => number; readonly styles?: TaskStyles | undefined }, limit = 20_000): Promise<{ changed: number; dropped: number }> {
  const { store, data } = deps;
  let changed = 0;
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let n = 0; n < limit; n += 200) {
    const page = await data.find(Task, { query: { limit: 200, ...(cursor === undefined ? {} : { cursor }) } });
    for (const item of page.items) {
      seen.add(item.id);
      const row = await store.row(item.id);
      if (row !== undefined && row.version === item.version) { continue; }
      let current = { version: item.version, value: item.value, updatedAt: item.updatedAt };
      // moved while the system was away: the sub-status resets as on any state change; the assignee refs follow
      current = await putInStep(deps, item.id, item.version, { state: row?.state, subStatus: row?.sub_status ?? undefined }, item.value) ?? current;
      const at = current;
      await store.serial(() => indexTask(store, item.id, at.version, at.value, { created: row?.created ?? item.createdAt, updated: at.updatedAt }));
      changed += 1;
    }
    if (page.cursor === undefined) { break; }
    cursor = page.cursor;
  }
  let dropped = 0;
  if (cursor === undefined) {
    // the whole list was read: index rows with no record go
    const rows = await store.db.selectFrom('tasks').select('id').execute();
    for (const row of rows) {
      if (seen.has(row.id)) { continue; }
      await store.serial(() => store.dropTask(row.id));
      dropped += 1;
    }
  }
  // a page is at most 200 records (the hub's limit)
  let boardCursor: string | undefined;
  do {
    const boards = await data.find(Board, { query: { limit: 200, ...(boardCursor === undefined ? {} : { cursor: boardCursor }) } });
    for (const board of boards.items) {
      await onRecordChanged({ type: Board.name, id: board.id, change: 'saved', version: board.version, value: board.value }, deps);
    }
    boardCursor = boards.cursor;
  } while (boardCursor !== undefined);
  return { changed, dropped };
}
