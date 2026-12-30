/**
 * Retention for what model calls and chats leave in the database (the hourly `retention.sweep` job, handed to another
 * hub on hold like `events.retention`, and idempotent: it only removes what is past its time or no longer has a chat).
 *
 * - **Model call bodies.** Every chat model call keeps its whole request and response (`LlmInteraction`), so a long
 *   chat stores its history again with every step. After `FNLOOM_MODEL_CALLS_KEEP` days (90 by default; 0 keeps them
 *   for good) both are removed (`pruneModelCalls`): the row keeps its usage, cost, timing, model, status and what the
 *   contextor chose, with `prunedAt` saying when. The metering rows are never touched: `modelCalls`, the `ledger`, the
 *   runs' costs, tool cost shares and fn metrics, so spend, budgets and usage reports stay whole.
 * - **A deleted chat's leftovers** (`forgetChat`). Deleting a chat removes its messages at once (`SessionService.delete`)
 *   and then this: its model calls (request and response), compactions (summaries of its text), agent notices and
 *   context traces (what was searched for), its settled runs (their args and results) with their handler calls and
 *   approvals, the subagent chats those runs started, and its turns once no run of it is left. A run still settling
 *   then (one that can't be cancelled) keeps its rows until it settles; the sweep finds the chat's turns with no chat
 *   (`sweepDeletedChats`) and finishes, which also cleans up chats deleted before this existed. The chat's spend stays
 *   in the ledger and `modelCalls`, which hold no text of it.
 * - **What a branch still shows.** A branch (`chat/branch.ts`) keeps the run cards of the turns it copied, also after
 *   the chat it came from is deleted: a turn a branch holds a copy of (`Turn.copyOf`) keeps its row and its runs, with
 *   their handler calls, approvals, model calls and subagent chats, for as long as such a branch is there. Once the last
 *   one is deleted, the sweep finds that turn with no chat and finishes it.
 */
import type { Logger } from '@ayepi/log';
import { SETTLED_RUN_STATUSES, type LlmRequest, type RowOf, type SessionId, type TableName } from '@fnloom/core';
import type { ScheduledJob } from '../jobs/index.ts';
import { selectOf, type HubStore, type HubTable, type SubSelect, type Where } from '../store/index.ts';

const DAY = 86_400_000;
/** How often the sweep runs. */
export const RETENTION_SWEEP_EVERY = 3_600_000;
/** Rows deleted per statement. */
export const FORGET_BATCH = 2_000;
/** Model calls pruned per transaction (each row is read and written whole, as closing a call does). */
export const PRUNE_BATCH = 100;
/** Most deleted chats one sweep finishes. */
export const DELETED_CHATS_PER_SWEEP = 200;
/** What a pruned call's request is left as: no messages, no tools. */
export const PRUNED_REQUEST: LlmRequest = { messages: [] };
/** The fields a list of calls to prune leaves unread (the large ones). */
const LIGHT = { request: PRUNED_REQUEST, response: undefined, selection: undefined, prep: undefined } as const;

/** What the sweep reads and does. */
export interface RetentionDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Pick<Logger, 'info' | 'warn'>;
  /** Days a model call's request and response are kept (`FNLOOM_MODEL_CALLS_KEEP`); 0 keeps them for good. */
  readonly keepDays: () => number;
}

/** What a chat's leftovers came to, table by table (only the tables that had any). */
export type ForgetReport = Readonly<Record<string, number>>;

/** What one sweep did. */
export interface RetentionReport {
  /** Model calls whose request and response were removed. */
  readonly pruned: number;
  /** Deleted chats whose leftovers were removed. */
  readonly chats: number;
  /** Their rows, by table. */
  readonly removed: ForgetReport;
}

/** One sweep: prune old model calls, then finish deleted chats. Safe to run again at any time. */
export async function sweepRetention(deps: RetentionDeps, signal?: AbortSignal): Promise<RetentionReport> {
  const pruned = await pruneModelCalls(deps, signal);
  const { chats, removed } = await sweepDeletedChats(deps.store, signal);
  if (pruned + chats > 0) deps.log.info('retention.swept', { pruned, chats, removed });
  return { pruned, chats, removed };
}

/** The hourly job, once across the hubs on the data; a hub that holds hands it to another. */
export function retentionJob(deps: RetentionDeps): ScheduledJob {
  return { name: 'retention.sweep', every: RETENTION_SWEEP_EVERY, onHold: 'handoff', run: async (signal) => { await sweepRetention(deps, signal); } };
}

/**
 * Remove the request and response of every model call older than the keep time, oldest first, a batch per
 * transaction, until none is left or the signal stops it. Answers how many it pruned.
 */
export async function pruneModelCalls(deps: RetentionDeps, signal?: AbortSignal): Promise<number> {
  const days = deps.keepDays();
  if (days <= 0) return 0;
  const now = deps.clock();
  const where: Where<RowOf<'llmInteractions'>> = { prunedAt: { exists: false }, queuedAt: { lt: now - days * DAY } };
  let pruned = 0;
  while (signal?.aborted !== true) {
    // on the (prunedAt, queuedAt) index: the calls not pruned yet, oldest first, without their bodies
    const batch = (await deps.store.table('llmInteractions').find({ where, order: [['queuedAt', 'asc']], limit: PRUNE_BATCH, unread: LIGHT })).items;
    if (batch.length === 0) break;
    await deps.store.tx(async (tx) => {
      const calls = tx.table('llmInteractions');
      for (const call of batch) await calls.update(call.id, { request: PRUNED_REQUEST, response: undefined, prunedAt: now });
    });
    pruned += batch.length;
    if (batch.length < PRUNE_BATCH) break;
  }
  return pruned;
}

/** The turns a branch still holds a copy of (`Turn.copyOf` in a chat that is there): their runs stay for its cards. */
function branchHeld(): { inSelect: SubSelect } {
  return selectOf('turns', 'copyOf', { copyOf: { exists: true }, session: selectOf('sessions', 'id', { branchOf: { exists: true } }) });
}

/**
 * Remove what a deleted chat left (see the file's notes): call it once the chat's row is gone. What a run still
 * settling needs stays, for the sweep to finish later. Answers what went, by table.
 */
export async function forgetChat(store: HubStore, session: SessionId, signal?: AbortSignal): Promise<ForgetReport> {
  const report: Record<string, number> = {};
  const add = (table: string, count: number): void => { if (count > 0) report[table] = (report[table] ?? 0) + count; };
  // a run of a turn a branch holds a copy of stays, with what hangs off it (a run with no turn is never held)
  const held = branchHeld();
  const unheld: Where<RowOf<'runs'>> = { $or: [{ turn: { exists: false } }, { turn: { notInSelect: held.inSelect } }] };
  const settledRuns = selectOf('runs', 'id', { session, status: { in: [...SETTLED_RUN_STATUSES] }, ...unheld });
  // the subagent chats its settled runs started (their own chats, never listed): theirs go the same way
  const subagents = (await store.table('sessions').find({ where: { subagentOf: settledRuns }, limit: DELETED_CHATS_PER_SWEEP })).items;
  for (const sub of subagents) {
    if (signal?.aborted === true) return report;
    add('messages', await removeAll(store.table('messages'), { session: sub.id }));
    add('deliveries', await removeAll(store.table('deliveries'), { session: sub.id }));
    add('stateFields', await removeAll(store.table('stateFields'), { session: sub.id }));
    add('fileUses', await removeAll(store.table('fileUses'), { kind: 'chat', holder: sub.id }));
    await store.table('sessions').remove(sub.id);
    add('sessions', 1);
    for (const [table, count] of Object.entries(await forgetChat(store, sub.id, signal))) add(table, count);
  }
  // its model calls' bodies, then what holds its text besides; a run still settling keeps its calls (it closes them)
  add('llmInteractions', await removeAll(store.table('llmInteractions'), { session, run: settledRuns }));
  add('compactions', await removeAll(store.table('compactions'), { session }));
  add('agentNotices', await removeAll(store.table('agentNotices'), { session }));
  add('contextTraces', await removeAll(store.table('contextTraces'), { session }));
  // its settled runs, with what hangs off them
  add('handlerCalls', await removeAll(store.table('handlerCalls'), { run: settledRuns }));
  add('approvals', await removeAll(store.table('approvals'), { run: settledRuns }));
  add('runs', await removeAll(store.table('runs'), { session, status: { in: [...SETTLED_RUN_STATUSES] }, ...unheld }));
  // its turns last, and only once no run of it is left but those branches hold: the sweep finds a deleted chat by its
  // turns; the turns branches hold stay with their runs
  if (await store.table('runs').count({ session, ...unheld }) === 0) add('turns', await removeAll(store.table('turns'), { session, id: { notInSelect: held.inSelect } }));
  return report;
}

/**
 * Finish the chats whose rows are gone but whose turns are still there: a run that was settling when the chat was
 * deleted, a chat deleted before deletes cleaned up, an A/B fork that went with its chat. Answers how many chats it
 * finished and what went.
 */
export async function sweepDeletedChats(store: HubStore, signal?: AbortSignal): Promise<{ chats: number; removed: ForgetReport }> {
  // never a turn a branch holds (it stays, and would fill every sweep's page)
  const orphans = await store.table('turns').find({ where: { session: { notInSelect: selectOf('sessions', 'id').inSelect }, id: { notInSelect: branchHeld().inSelect } }, limit: DELETED_CHATS_PER_SWEEP });
  const sessions = [...new Set(orphans.items.flatMap((turn) => (turn.session === undefined ? [] : [turn.session])))];
  const removed: Record<string, number> = {};
  let chats = 0;
  for (const session of sessions) {
    if (signal?.aborted === true) break;
    for (const [table, count] of Object.entries(await forgetChat(store, session, signal))) removed[table] = (removed[table] ?? 0) + count;
    chats += 1;
  }
  return { chats, removed };
}

/** Remove every row a where matches, a bounded statement at a time. */
async function removeAll<K extends TableName>(table: HubTable<K>, where: Where<RowOf<K>>): Promise<number> {
  let removed = 0;
  for (;;) {
    const gone = await table.removeWhere(where, { limit: FORGET_BATCH });
    removed += gone;
    if (gone < FORGET_BATCH) return removed;
  }
}
