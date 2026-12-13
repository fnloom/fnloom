/**
 * A re-index of a big index never holds the hub's event loop for long. The dev stack indexes a whole repository
 * (tens of thousands of `section` rows under the fs system), and every system that connects re-indexes its contract:
 * the reads that find a system's stale rows, and the hash checks of its items, must go a bounded page at a time with
 * the loop let run between them, or every system misses its heartbeat while the hub reads.
 */
import { performance } from 'node:perf_hooks';
import { QualifiedName, SystemName, type IndexEntry } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FixtureCatalog } from '../chat/testing.ts';
import type { ResourceRouter } from '../link/index.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import type { SqliteStore } from '../store/sqlite.ts';
import { EmbedBatcher } from './batch.ts';
import { StoreIndexer } from './indexer.ts';
import { Sectioning } from './sectioning.ts';
import { NO_EMBEDDERS, TEST_DOCUMENT } from './testing.ts';

/** Section rows of the fs system: a repository's files, cut. */
const SECTIONS = 20_000;
/** Fns and context items of the fs system's contract (what a re-index looks at). */
const FNS = 300;
const CONTEXTS = 60;
/** The longest the loop may be held at once while re-indexing (the target is ~50 ms; slack for a busy test machine). */
const MOST_HOLD = 150;

const NO_RESOURCES: ResourceRouter = {
  roots: () => [], route: () => undefined, refresh: () => Promise.resolve(), stat: () => Promise.resolve(undefined), list: () => Promise.resolve({ items: [] }), changed: () => undefined,
  read: (uri) => Promise.reject(new Error(`no resource ${uri}`)), text: (uri) => Promise.reject(new Error(`no resource ${uri}`)),
  sections: (_sectioner, uri) => Promise.reject(new Error(`no resource ${uri}`)),
};

/** Measures the longest stretch the event loop ran nothing else, while `work` runs. */
async function longestHold(work: () => Promise<void>): Promise<{ hold: number; ms: number }> {
  let last = performance.now();
  let hold = 0;
  let running = true;
  const tick = (): void => {
    const now = performance.now();
    hold = Math.max(hold, now - last);
    last = now;
    if (running) { setImmediate(tick); }
  };
  setImmediate(tick);
  const started = performance.now();
  try { await work(); } finally { running = false; }
  return { hold: Math.round(hold), ms: Math.round(performance.now() - started) };
}

/** Text of about this many characters, different per row (so nothing compresses or repeats). */
function filler(seed: number, length: number): string {
  let out = '';
  let n = seed * 2_654_435_761;
  while (out.length < length) { n = (n * 1_103_515_245 + 12_345) % 2_147_483_648; out += `word${n.toString(36)} `; }
  return out.slice(0, length);
}

describe('re-indexing a big index', () => {
  let store: SqliteStore;
  let indexer: StoreIndexer;
  let batcher: EmbedBatcher;
  const fs = SystemName.parse('fs');

  beforeEach(async () => {
    store = await testStore();
    const { log } = memoryLog();
    const catalog = new FixtureCatalog();
    for (let i = 0; i < FNS; i++) { catalog.addFn('fs', { name: `fn${i}`, description: filler(i, 200) }); }
    for (let i = 0; i < CONTEXTS; i++) { await store.table('context').put(catalog.addContext('fs', { name: `ctx${i}`, description: 'A note', content: `# Part\n${filler(i, 2_000)}\n# More\n${filler(i + 1, 1_000)}` })); }
    batcher = new EmbedBatcher({ embedders: NO_EMBEDDERS, log, size: 8, wait: 1, poll: 2, concurrency: { chat: 1, 'chat-work': 1, background: 1 } });
    indexer = new StoreIndexer({
      store, bus: new RecordingBus(), log, clock: () => 1, catalog, embedders: NO_EMBEDDERS, batcher, router: NO_RESOURCES,
      sectioning: new Sectioning({ store, catalog, router: NO_RESOURCES }), document: TEST_DOCUMENT, maxText: 4_000, maxCrawl: 10, chunk: 8, retry: { first: 20, most: 80 },
    });
    const rows: IndexEntry[] = [];
    for (let i = 0; i < SECTIONS; i++) {
      rows.push({ kind: 'section', key: `file:///repo/f${Math.floor(i / 4)}.md#s${i % 4}`, system: fs, text: filler(i, 1_500), hash: `h${i}`, vectorHash: `h${i}`, embedder: TEST_DOCUMENT, updatedAt: 1 });
    }
    await store.table('index').putAll(rows);
    // the contract indexed once already: what a reconnect finds
    await indexer.reindexSystem(fs);
  }, 120_000);

  afterEach(async () => {
    await batcher.stop();
    await store.close();
  });

  it('a re-index with nothing changed lets the loop run every few milliseconds', async () => {
    const { hold, ms } = await longestHold(() => indexer.reindexSystem(fs));
    console.info(`reindexSystem(fs), nothing changed, ${SECTIONS} sections: longest hold ${hold} ms, took ${ms} ms`);
    expect(hold).toBeLessThan(MOST_HOLD);
  }, 120_000);

  it('a re-index of the hub (no rows of its own) is quick too', async () => {
    const { hold, ms } = await longestHold(() => indexer.reindexKnown());
    console.info(`reindexKnown, ${SECTIONS} sections: longest hold ${hold} ms, took ${ms} ms`);
    expect(hold).toBeLessThan(MOST_HOLD);
  }, 120_000);

  it('a re-index that drops many stale rows keeps the loop running', async () => {
    const stale: IndexEntry[] = [];
    for (let i = 0; i < 2_000; i++) { stale.push({ kind: 'fn', key: `fs/gone${i}`, system: fs, text: filler(i, 300), hash: `g${i}`, embedder: TEST_DOCUMENT, updatedAt: 1 }); }
    await store.table('index').putAll(stale);
    const { hold, ms } = await longestHold(() => indexer.reindexSystem(fs));
    console.info(`reindexSystem(fs), 2000 stale fns: longest hold ${hold} ms, took ${ms} ms`);
    expect(hold).toBeLessThan(MOST_HOLD);
    expect(await store.table('index').count({ embedder: TEST_DOCUMENT, kind: 'fn', key: { gte: 'fs/gone', lt: 'fs/gonf' } })).toBe(0);
    expect(await store.table('index').count({ embedder: TEST_DOCUMENT, kind: 'fn' })).toBe(FNS);
  }, 120_000);

  it('the start-up catch-up of context sections keeps the loop running', async () => {
    const { hold, ms } = await longestHold(() => indexer.catchUpSections());
    console.info(`catchUpSections, ${SECTIONS} sections: longest hold ${hold} ms, took ${ms} ms`);
    expect(hold).toBeLessThan(MOST_HOLD);
  }, 120_000);

  it('keeps the index right: every fn and context item indexed once', async () => {
    expect(await store.table('index').count({ embedder: TEST_DOCUMENT, kind: 'fn' })).toBe(FNS);
    expect(await store.table('index').count({ embedder: TEST_DOCUMENT, kind: 'context' })).toBe(CONTEXTS);
    expect(QualifiedName.safeParse('fs/fn0').success).toBe(true);
  });
});
