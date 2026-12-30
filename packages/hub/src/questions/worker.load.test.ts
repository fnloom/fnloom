/**
 * The background job and the Review queue on a large context table (clean-install run 3: the hub stopped answering
 * for 19 s once plans had filled context, and shed sign-ins as "the hub is busy"). better-sqlite3 is synchronous, so
 * whatever a pass reads holds the event loop: a pass must read its batch with an indexed query, never the whole table,
 * and the table's derived columns must come back right after a restart (the store migration fills old rows a page at
 * a time, yielding between pages).
 */
import { QualifiedName, SystemName, type ContextRecord } from '@fnloom/core';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { ALICE, resourcesRig } from '../resources/testing.ts';
import { fillContextWork } from '../store/derived.ts';
import { openTestStore, tempDir, testDriver } from '../store/fixtures.ts';
import { loadSize } from '../testing.ts';
import type { Where } from '../store/index.ts';
import { metadataHash } from './pending.ts';
import { metadataAnswer, RuleDecider } from './testing.ts';

/** Items in the table, all settled (checked, no metadata to fill): what a pass must not read (`npm run test:load`; the unit run, 500). */
const SETTLED = loadSize(10_000, 500);
/** The longest the event loop may be held at once by a pass or a Review read (ms); reading every item held it ~250 ms. */
const MAX_HOLD = 80;

const q = (name: string) => QualifiedName.parse(name);
const signal = (): AbortSignal => new AbortController().signal;

/** A context row put straight in the store. */
function item(name: string, extra: Partial<ContextRecord> = {}, content = `About ${name}, with a sentence or two of text to read.`): ContextRecord {
  const slash = name.indexOf('/');
  const record: ContextRecord = {
    name: q(name), system: SystemName.parse(name.slice(0, slash)), status: 'active', stale: false, updatedAt: 1, lastModified: 1, mentions: { context: [], fns: [] },
    decl: { name: name.slice(slash + 1), description: `About ${name}`, content, imports: [], fns: [], suggestFns: [], suggest: 'both', visible: 'both', tags: [] }, ...extra,
  };
  return record;
}

/** A system's item already checked against its text: nothing for the job to do. */
function settled(index: number): ContextRecord {
  const record = item(`fs/guide.part${String(index).padStart(5, '0')}`, { updatedAt: index });
  return { ...record, checked: { contentHash: metadataHash(record), at: 1 } };
}

/**
 * The longest the event loop was held while `run` ran, in ms: the longest gap between ticks of a 1 ms timer (a
 * synchronous slice delays the next tick by its length). `monitorEventLoopDelay` misses holds on Windows, so it isn't
 * used; the timer's own granularity there is about 16 ms.
 */
async function longestHold(run: () => Promise<unknown>): Promise<number> {
  let longest = 0;
  let last = performance.now();
  const tick = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  try {
    await run();
    // one more tick, so a hold at the very end is counted
    await new Promise((resolve) => setTimeout(resolve, 5));
  } finally {
    clearInterval(tick);
  }
  return longest;
}

/** The least of a few `longestHold`s of the same read, so a garbage collection under a busy test run isn't counted. */
async function leastHold(run: () => Promise<unknown>, tries = 3): Promise<number> {
  let least = Number.POSITIVE_INFINITY;
  for (let i = 0; i < tries; i++) least = Math.min(least, await longestHold(run));
  return least;
}

async function bigRig() {
  const r = await resourcesRig();
  r.metadataModel.model = { model: 'meta-model', provider: 'test' };
  r.decisions.decider = new RuleDecider(() => 0);
  await r.store.table('context').putAll(Array.from({ length: SETTLED }, (_, index) => settled(index)));
  return r;
}

describe('the background job on a large context table', () => {
  it('finds its few items without holding the event loop, however many items are settled', async () => {
    const r = await bigRig();
    await r.store.table('context').put(item('hub/memory.reports', { system: SystemName.parse('hub'), updatedAt: SETTLED + 1 }, 'Reports go out on Fridays.'));
    await r.store.table('context').put(item('fs/guide.new', { updatedAt: SETTLED + 2 }, 'Paths are relative to a root.'));
    r.chat.answer(metadataAnswer([{ question: 'Which day do reports go out?' }]));
    const outcome = await r.questions.worker.pass(signal());
    expect(outcome.extracted).toEqual([q('hub/memory.reports')]);
    expect(outcome.checked).toEqual(expect.arrayContaining([q('hub/memory.reports'), q('fs/guide.new')]));
    expect(outcome.more).toBe(false);
    // every pass looks for work first (the interval's, and each one a change starts): that look must be cheap
    expect(await leastHold(() => r.questions.worker.pass(signal()))).toBeLessThan(MAX_HOLD);
  }, 60_000);

  it('reads the Review queue by its column, not by reading every item', async () => {
    const r = await bigRig();
    await r.store.table('context').put(item('fs/guide.old', { updatedAt: SETTLED + 1, duplicate: { of: q('fs/guide.part00001'), reason: 'same', at: 5 } }));
    await r.store.table('context').put(item('fs/guide.waiting', { updatedAt: SETTLED + 2, status: 'pending_approval' }));
    const page = await r.questions.review.review({}, { actor: ALICE, admin: true });
    expect(page.counts).toEqual({ duplicate: 1, contradiction: 0, pending_approval: 1, pending_removal: 0 });
    expect(await leastHold(() => r.questions.review.review({}, { actor: ALICE, admin: true }))).toBeLessThan(MAX_HOLD);
  }, 60_000);

  it('keeps the columns on every write, and never returns them on a read', async () => {
    const r = await resourcesRig();
    const name = q('hub/memory.office');
    await r.store.table('context').put(item('hub/memory.office', { system: SystemName.parse('hub') }, 'The office closes at six.'));
    const count = (where: Where<ContextRecord>) => r.store.table('context').count(where);
    expect(await count({ wantsMetadata: true })).toBe(1);
    expect(await count({ wantsCheck: true })).toBe(1);
    expect(await count({ inReview: true })).toBe(0);
    const record = await r.store.table('context').get(name);
    if (record === undefined) throw new Error('missing');
    // a read never carries them, so nobody writes a stale one back
    expect(record).not.toHaveProperty('wantsMetadata');
    await r.store.table('context').put({ ...record, wantsCheck: true, checked: { contentHash: metadataHash(record), at: 2 } });
    expect(await count({ wantsCheck: true })).toBe(0);
    await r.store.table('context').update(name, { status: 'pending_approval' });
    expect(await count({ inReview: true })).toBe(1);
  });
});

describe('the derived columns after an upgrade', () => {
  // it makes an old store by editing SQLite's file by hand
  it.runIf(testDriver().name === 'sqlite')('are filled on rows stored before them, a page at a time, without holding the event loop', async () => {
    const temp = tempDir();
    try {
      const file = temp.file('hub.sqlite');
      const store = await openTestStore({ file });
      await store.table('context').putAll(Array.from({ length: SETTLED }, (_, index) => settled(index)));
      await store.table('context').put(item('hub/memory.office', { system: SystemName.parse('hub'), updatedAt: SETTLED + 1 }, 'The office closes at six.'));
      await store.close();
      // as a store from before the columns: every row's are NULL
      const raw = new Database(file);
      raw.prepare('update context set wantsMetadata = null, wantsCheck = null, inReview = null').run();
      raw.close();
      const reopened = await openTestStore({ file });
      expect(await reopened.table('context').count({ wantsMetadata: true })).toBe(0);
      let filled = 0;
      const held = await longestHold(async () => { filled = await fillContextWork(reopened); });
      expect(filled).toBe(SETTLED + 1);
      expect(await reopened.table('context').count({ wantsMetadata: true })).toBe(1);
      expect(await reopened.table('context').count({ wantsCheck: true })).toBe(1);
      // a page's write holds the loop for its page only
      expect(held).toBeLessThan(MAX_HOLD * 4);
      expect(await fillContextWork(reopened)).toBe(0);
      await reopened.close();
    } finally {
      temp.dispose();
    }
  }, 120_000);
});
