/**
 * Event retention (the hourly `events.retention` job, idempotent for its firing key): each type's events older than
 * its retention (30 days by default, 1 to 400 as an admin sets it) are deleted, 5,000 at a time, with what the index
 * keeps of them (`removed`, the indexer's seam); emitters' dedupe keys older than a day go too, and the hourly counts
 * older than 400 days. The counts themselves stay the 400 days after their events are gone, so the admin page and the
 * usage numbers outlive the log.
 *
 * A durable consumer whose cursor hadn't reached events being removed is told how many it lost
 * (`hub/consumer.behind` with `lost`); its cursor needs no move, since it reads on from the oldest kept.
 */
import type { Logger } from '@ayepi/log';
import {
  EVENT_COUNTS_DAYS, EVENT_DEDUPE_WINDOW, EVENT_RETENTION_DAYS, matchesEventPattern,
  type EventConsumerRecord, type EventRecord, type EventTypeRecord,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';

const DAY = 86_400_000;
/** Rows deleted per statement. */
export const RETENTION_BATCH = 5_000;

/** What the sweep reads and does. */
export interface EventRetentionDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Pick<Logger, 'info' | 'warn'>;
  /** Remove what the index keeps of these events (text, index rows and vectors): the event index's (`search.ts`). */
  readonly removed?: (events: ReadonlyArray<Pick<EventRecord, 'id' | 'audOwner'>>) => Promise<void>;
  /** Tell a consumer it lost events it hadn't read. */
  readonly lost?: (consumer: EventConsumerRecord, lost: number) => Promise<void>;
}

/** What one sweep removed. */
export interface SweepReport {
  readonly events: number;
  readonly dedupes: number;
  readonly counts: number;
}

/** One sweep. Safe to run again: it deletes only what is past its time. */
export async function sweepEvents(deps: EventRetentionDeps, signal?: AbortSignal): Promise<SweepReport> {
  const { store, clock } = deps;
  const now = clock();
  const types = await allRows(store.table('eventTypes'));
  const consumers = await allRows(store.table('eventConsumers'));
  let events = 0;
  for (const type of types) {
    if (signal?.aborted === true) break;
    events += await sweepType(deps, type, now - (type.retentionDays ?? EVENT_RETENTION_DAYS) * DAY, consumers);
  }
  const dedupes = await removeAll(store, 'eventDedupes', { at: { lt: now - EVENT_DEDUPE_WINDOW } });
  const counts = await removeAll(store, 'eventCounts', { at: { lt: now - EVENT_COUNTS_DAYS * DAY } });
  if (events + dedupes + counts > 0) deps.log.info('events.retention.swept', { events, dedupes, counts });
  return { events, dedupes, counts };
}

/** Remove one type's events older than `before`, a batch at a time, telling consumers what they lose and the index what goes. */
async function sweepType(deps: EventRetentionDeps, type: EventTypeRecord, before: number, consumers: readonly EventConsumerRecord[]): Promise<number> {
  const { store } = deps;
  const table = store.table('events');
  const where = { name: type.name, at: { lt: before } } as const;
  const total = await table.count(where);
  if (total === 0) return 0;
  // consumers that hear this type and hadn't read some of what goes
  for (const consumer of consumers) {
    if (!consumer.filter.some((pattern) => matchesEventPattern(pattern, type.name, type.decl.family))) continue;
    const unread = await table.count({ ...where, seq: { gt: consumer.cursor } });
    if (unread > 0) await deps.lost?.(consumer, unread);
  }
  let removed = 0;
  for (;;) {
    const batch = (await table.find({ where, order: [['seq', 'asc']], limit: RETENTION_BATCH })).items;
    if (batch.length === 0) break;
    await deps.removed?.(batch.map((event) => ({ id: event.id, ...(event.audOwner === undefined ? {} : { audOwner: event.audOwner }) })));
    removed += await table.removeWhere({ ...where, seq: { lte: batch.at(-1)?.seq ?? 0 } }, { limit: RETENTION_BATCH });
    if (batch.length < RETENTION_BATCH) break;
  }
  return removed;
}

/** Remove every row a where matches, a batch at a time. */
async function removeAll(store: HubStore, name: 'eventDedupes' | 'eventCounts', where: { readonly at: { readonly lt: number } }): Promise<number> {
  let removed = 0;
  for (;;) {
    const gone = await store.table(name).removeWhere(where, { limit: RETENTION_BATCH });
    removed += gone;
    if (gone < RETENTION_BATCH) return removed;
  }
}
