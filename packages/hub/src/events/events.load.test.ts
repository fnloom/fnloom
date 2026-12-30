/**
 * Load: reading the event log a page at a time stays fast as it grows. `npm run test:load` fills 20,000 events (the unit
 * run, 1,000);
 * `FNLOOM_EVENTS_LOAD=1000000` fills a million (the size the plan measures), which takes minutes to write. Every read a
 * consumer or a person's page makes (after a cursor; one event's; a person's own) must come back in under 50 ms.
 */
import { performance } from 'node:perf_hooks';
import { ActorId, IDS, QualifiedName, SystemName, type EventRecord } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { openTestStore } from '../store/fixtures.ts';
import { loadSize } from '../testing.ts';

const COUNT = Number(process.env['FNLOOM_EVENTS_LOAD'] ?? String(loadSize(20_000, 1_000)));
const NAMES = ['notes/note.saved', 'notes/note.removed', 'tasks/task.done', 'hub/run.settled'].map((name) => QualifiedName.parse(name));
/** The name of the n-th event. */
const nameAt = (n: number): QualifiedName => NAMES[n % NAMES.length] ?? QualifiedName.parse('notes/note.saved');

describe('the event log under load', () => {
  it(`reads pages after any cursor, of one event and of one person, in under 50 ms with ${String(COUNT)} stored`, async () => {
    const store = await openTestStore();
    const table = store.table('events');
    const batch: EventRecord[] = [];
    for (let seq = 1; seq <= COUNT; seq += 1) {
      const owner = `act_${String(seq % 50)}`;
      batch.push({
        id: IDS.event.parse(`evt_${String(seq)}`), seq, name: nameAt(seq), system: SystemName.parse('notes'), at: 1_700_000_000_000 + seq,
        aud: [{ kind: 'person', person: owner }], audOwner: owner, actor: ActorId.parse(owner), typeHash: 'h', title: `Event ${String(seq)}`, depth: 0, sensitivity: 'normal', size: 40,
        payload: { n: seq },
      });
      if (batch.length === 5_000) { await table.putAll(batch.splice(0)); }
    }
    await table.putAll(batch);
    const timed = async (read: () => Promise<unknown>): Promise<number> => {
      await read();
      const start = performance.now();
      for (let i = 0; i < 5; i += 1) await read();
      return (performance.now() - start) / 5;
    };
    const middle = Math.floor(COUNT / 2);
    const afterCursor = await timed(() => table.find({ where: { seq: { gt: middle } }, order: [['seq', 'asc']], limit: 200 }));
    const oneEvent = await timed(() => table.find({ where: { name: nameAt(1), seq: { gt: middle } }, order: [['seq', 'asc']], limit: 200 }));
    const onePerson = await timed(() => table.find({ where: { audOwner: 'act_7', seq: { gt: middle } }, order: [['seq', 'asc']], limit: 200 }));
    const head = await timed(() => table.find({ order: [['seq', 'desc']], limit: 1 }));
    for (const ms of [afterCursor, oneEvent, onePerson, head]) expect(ms).toBeLessThan(50);
    await store.close();
  }, 1_800_000);
});
