import {
  ActorId, ContextDecl, embedderPairProblem, ModelCallId, INDEXED_KINDS, MAIN_INSTANCE, QualifiedName, ResourceUri, SectionKey, SectionRuleId, SessionId, SystemName,
  type Page, type ReadWant, type ResourceChange, type ResourceLink, type ResourceRead, type ResourceRoot, type ResourceStat, type Section, type SectionDiff, type Session, type TableName,
} from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreCatalog } from '../catalog/catalog.ts';
import { FixtureCatalog } from '../chat/testing.ts';
import { ADMIN, manifestFor, shop, systemRow, vectors as vectorsContract } from '../catalog/fixtures.ts';
import { RecordingBus, testStore, memoryLog, settle } from '../testing.ts';
import type { ResourceRouter } from '../link/index.ts';
import { FakeSystem, linkRig, pairDirectly, type LinkRig } from '../link/rig.ts';
import { OfferedProviders, offeredBy, SystemProviderSource } from '../models/remote.ts';
import { HybridSearch } from '../store/hybrid.ts';
import { chatEnv } from '../chat/env.ts';
import { EmbedBatcher } from './batch.ts';
import { CONFIGURED_MAX_INPUT, configuredModel, SystemEmbedders, UNSIZED, type HubEmbeds } from './embedders.ts';
import type { EngineModel } from '../execution/ports.ts';
import type { Embedder, Embedders } from './index.ts';
import { contextIndexItems, StoreIndexer, sectionIndexKey } from './indexer.ts';
import { IndexSearch } from './search.ts';
import { Sectioning } from './sectioning.ts';
import { IndexSuggester } from './suggester.ts';
import { rigHubAi } from './testing.ts';

const q = (name: string) => QualifiedName.parse(name);
const DOCUMENT = q('vectors/document');
const QUERY = q('vectors/query');

/** Three dimensions: how much a text is about products, about cars, and a constant. */
function wordVector(text: string): number[] {
  const words = text.toLowerCase().split(/\W+/);
  const count = (...of: string[]) => words.filter((w) => of.includes(w)).length;
  return [count('product', 'products', 'sku', 'shop'), count('car', 'cars', 'engine'), 0.1];
}

class WordEmbedder implements Embedder {
  readonly maxInput = 1_000;
  calls = 0;
  failing = false;
  /** Never answer (an embedder busy with something else). */
  stuck = false;
  /** Fail only this call (counting from 1). */
  failOn: number | undefined;
  readonly name: QualifiedName;
  readonly dimensions: number;
  constructor(name: QualifiedName, dimensions = 3) { this.name = name; this.dimensions = dimensions; }
  embed(texts: readonly string[]): Promise<number[][]> {
    this.calls += 1;
    const sized = (text: string): number[] => [...wordVector(text), ...Array<number>(this.dimensions - 3).fill(0)];
    if (this.stuck) { return new Promise(() => undefined); }
    return this.failing || this.calls === this.failOn ? Promise.reject(new Error('embedder down')) : Promise.resolve(texts.map(sized));
  }
}

/**
 * Five dimensions, by topic: the web, databases, tasks, small talk, and a little of everything. Unlike `wordVector`
 * (whose constant makes any two texts with no topic word alike), text on one topic is far from text on another, as
 * with a real embedder, so an unrelated message scores low.
 */
const TOPICS: ReadonlyArray<readonly string[]> = [
  ['web', 'search', 'news', 'page', 'pages'], ['database', 'databases', 'table', 'tables', 'types'], ['task', 'tasks', 'track', 'todo'], ['you', 'there', 'hello', 'hi'],
];
function topicVector(text: string): number[] {
  const words = text.toLowerCase().split(/\W+/);
  return [...TOPICS.map((topic) => words.filter((w) => topic.includes(w)).length), 0.2];
}

class TopicEmbedder extends WordEmbedder {
  constructor(name: QualifiedName) { super(name, 5); }
  override embed(texts: readonly string[]): Promise<number[][]> {
    this.calls += 1;
    return this.stuck ? new Promise(() => undefined) : Promise.resolve(texts.map(topicVector));
  }
}

class FakeEmbedders implements Embedders {
  readonly #map = new Map<string, Embedder>();
  readonly #listeners = new Set<() => void>();
  document: WordEmbedder = new WordEmbedder(DOCUMENT);
  query: WordEmbedder = new WordEmbedder(QUERY);
  get(name: QualifiedName): Embedder | undefined { return this.#map.get(name); }
  active(): { document: Embedder; query: Embedder } | undefined {
    const document = this.#map.get(DOCUMENT);
    const query = this.#map.get(QUERY);
    return document === undefined || query === undefined ? undefined : { document, query };
  }
  images(): undefined { return undefined; }
  onChange(listener: () => void): () => void { this.#listeners.add(listener); return () => void this.#listeners.delete(listener); }
  connect(): void { this.#map.set(DOCUMENT, this.document); this.#map.set(QUERY, this.query); for (const l of this.#listeners) { l(); } }
}

/** A router over one in-memory folder served by `shop`. */
class FakeRouter implements ResourceRouter {
  readonly files = new Map<string, { text: string; version: string; format?: string }>();
  readonly root: ResourceRoot = { uri: ResourceUri.parse('file:///docs'), name: 'docs', description: 'd', index: 'all', ignore: [], watch: true };
  sectionCalls = 0;
  roots() { return [{ system: SystemName.parse('shop'), instance: MAIN_INSTANCE, root: this.root }]; }
  route(uri: ResourceUri) { return uri.startsWith(`${this.root.uri}/`) ? { system: SystemName.parse('shop'), instance: MAIN_INSTANCE, root: this.root } : undefined; }
  refresh(): Promise<void> { return Promise.resolve(); }
  #stat(uri: ResourceUri): ResourceStat {
    const file = this.files.get(uri);
    if (file === undefined) { throw new Error(`no ${uri}`); }
    return { uri, name: uri.split('/').at(-1) ?? uri, type: 'file', version: file.version, ...(file.format === undefined ? {} : { format: file.format }) };
  }
  read(uri: ResourceUri, _want: readonly ReadWant[]): Promise<ResourceRead> { return Promise.resolve({ stat: this.#stat(uri), text: { inline: this.files.get(uri)?.text ?? '' } }); }
  text(uri: ResourceUri): Promise<{ stat: ResourceStat; text: string; links: ResourceLink[] }> {
    return Promise.resolve({ stat: this.#stat(uri), text: this.files.get(uri)?.text ?? '', links: [{ raw: './b.md', kind: 'link' }] });
  }
  stat(uri: ResourceUri): Promise<ResourceStat | undefined> { return Promise.resolve(this.#stat(uri)); }
  /** One level of a folder: its files, and its subfolders as folder entries. */
  list(folder: ResourceUri): Promise<Page<ResourceStat>> {
    const items = new Map<string, ResourceStat>();
    for (const uri of this.files.keys()) {
      if (!uri.startsWith(`${folder}/`)) { continue; }
      const [first = '', ...rest] = uri.slice(folder.length + 1).split('/');
      const child = ResourceUri.parse(`${folder}/${first}`);
      items.set(child, rest.length === 0 ? this.#stat(child) : { uri: child, name: first, type: 'folder', version: '0' });
    }
    return Promise.resolve({ items: [...items.values()] });
  }
  sections(_sectioner: QualifiedName, uri: ResourceUri, version: string): Promise<Section[]> {
    this.sectionCalls += 1;
    const text = this.files.get(uri)?.text ?? '';
    return Promise.resolve(text.split('\n').filter((l) => l !== '').map((line, i) => ({ key: SectionKey.parse(`row ${version} ${i}`), path: [line], title: line, start: 0, end: line.length })));
  }
  changed(): void {}
}

async function setup() {
  const store = await testStore();
  const bus = new RecordingBus();
  const { log, records } = memoryLog();
  const describer = { describe: () => Promise.resolve({ problems: ['no kinds'] }) };
  const catalog = new StoreCatalog({ store, bus, log, clock: () => 5, describer });
  const embedders = new FakeEmbedders();
  const batcher = new EmbedBatcher({ embedders, log, size: 8, wait: 1, poll: 2, concurrency: { chat: 2, 'chat-work': 2, background: 1 } });
  const router = new FakeRouter();
  // sections as written (one per heading): these tiny documents test indexing, not shaping (`sectioners.test.ts`)
  const sectioning = new Sectioning({ store, catalog, router, shape: { minChars: 0, maxChars: 100_000 } });
  const indexer = new StoreIndexer({ store, bus, log, clock: () => 5, catalog, embedders, batcher, router, sectioning, document: DOCUMENT, maxText: 500, maxCrawl: 100, chunk: 4, retry: { first: 20, most: 80 } });
  const hybrid = new HybridSearch({ vectors: store.vectors, text: store.text }, { FNLOOM_SEARCH_RRF_K: 60, FNLOOM_SEARCH_DEPTH: 4 });
  const search = new IndexSearch({ store, hybrid, embedders, batcher, log, document: DOCUMENT, overfetch: 3, embedWait: 200 });
  const suggester = new IndexSuggester({ store, catalog, search });
  return { store, bus, log, records, catalog, embedders, batcher, router, sectioning, indexer, search, suggester };
}

let ctx: Awaited<ReturnType<typeof setup>>;

/** The items with a vector under the document embedder, found with a probe of `dimensions` numbers. */
async function vectorKeys(dimensions = 3): Promise<string[]> {
  const probe = [1, ...Array<number>(dimensions - 1).fill(0)];
  return (await ctx.store.vectors.nearest(DOCUMENT, probe, 100)).map((h) => `${h.kind}:${h.key}`).sort();
}
beforeEach(async () => { ctx = await setup(); });
afterEach(async () => { await ctx.batcher.stop(); });

describe('indexing', () => {
  it('stores text at once and embeds it once an embedder is connected', async () => {
    const { indexer, store, embedders } = ctx;
    await indexer.upsert([{ kind: 'fn', key: 'shop/get', text: 'Get a product by sku', system: SystemName.parse('shop') }]);
    const row = await store.table('index').get({ embedder: DOCUMENT, kind: 'fn', key: 'shop/get' });
    expect(row).toMatchObject({ text: 'Get a product by sku', embedder: DOCUMENT });
    expect(row?.vectorHash).toBeUndefined();
    expect(await vectorKeys()).toEqual([]);

    indexer.start();
    embedders.connect();
    await indexer.idle();
    expect((await store.table('index').get({ embedder: DOCUMENT, kind: 'fn', key: 'shop/get' }))?.vectorHash).toBe(row?.hash);
    expect(await vectorKeys()).toEqual(['fn:shop/get']);
    expect((await store.vectors.nearest(DOCUMENT, [2, 0, 0.1], 1))[0]?.score).toBeCloseTo(1);
  });

  it('sizes vectors by the embedder’s declared dimensions, and embeds everything again when they change', async () => {
    const { indexer, embedders } = ctx;
    indexer.start();
    embedders.connect();
    await indexer.upsert([{ kind: 'fn', key: 'shop/get', text: 'Get a product' }, { kind: 'fn', key: 'shop/list', text: 'List products' }]);
    await indexer.idle();
    expect(await vectorKeys(3)).toEqual(['fn:shop/get', 'fn:shop/list']);
    // the embedding system now declares 4 dimensions
    embedders.document = new WordEmbedder(DOCUMENT, 4);
    embedders.query = new WordEmbedder(QUERY, 4);
    embedders.connect();
    await indexer.idle();
    await indexer.idle();
    expect(await vectorKeys(4)).toEqual(['fn:shop/get', 'fn:shop/list']);
    await expect(vectorKeys(3)).rejects.toMatchObject({ code: 'bad-vector' });
    expect(ctx.records.some((r) => r.msg === 'index.vectors.resized')).toBe(true);
  });

  it('leaves unchanged text alone, and removes items everywhere', async () => {
    const { indexer, store, embedders } = ctx;
    embedders.connect();
    const item = { kind: 'context' as const, key: 'shop/guide', text: 'All about the shop' };
    await indexer.upsert([item]);
    await indexer.upsert([item]);
    expect(embedders.document.calls).toBe(1);
    await indexer.remove('context', ['shop/guide']);
    expect(await store.table('index').get({ embedder: DOCUMENT, kind: 'context', key: 'shop/guide' })).toBeUndefined();
    expect(await store.text.search({ text: 'shop', kinds: ['context'], limit: 5 })).toEqual([]);
    expect(await vectorKeys()).toEqual([]);
  });

  it('gives a context item two vectors: its question\'s (embedding) and its content\'s (contentEmbedding), one call when they are the same', async () => {
    const { indexer, store, embedders } = ctx;
    embedders.connect();
    const plain = ContextDecl.parse({ name: 'guide', description: 'All about the shop', content: 'Products and skus.', imports: [], fns: [], suggestFns: [], suggest: 'both', visible: 'both', tags: [] });
    await indexer.upsert(contextIndexItems('shop/guide', plain, SystemName.parse('shop')));
    await indexer.idle();
    // no question: both vectors embed the content, in one embedding of it
    const asked = embedders.document.calls;
    expect(await vectorKeys()).toEqual(['context:shop/guide', 'contextContent:shop/guide']);
    expect(asked).toBe(1);
    // the text index has the item once, and its words cover the question and when
    const questioned = { ...plain, question: 'Which cars have engines?', when: 'When someone asks about engines.' };
    await indexer.upsert(contextIndexItems('shop/guide', questioned, SystemName.parse('shop')));
    await indexer.idle();
    expect((await store.table('index').get({ embedder: DOCUMENT, kind: 'context', key: 'shop/guide' }))?.embedText).toBe('Which cars have engines?');
    expect((await store.text.search({ text: 'engines', kinds: ['context', 'contextContent'], limit: 5 })).map((hit) => hit.kind)).toEqual(['context']);
    // the question changed: its embedding follows it (about cars), its content's stays (about products)
    const [question] = await store.vectors.nearest(DOCUMENT, [0, 1, 0], 1, { kinds: ['context'] });
    expect(question?.score).toBeGreaterThan(0.9);
    const [content] = await store.vectors.nearest(DOCUMENT, [1, 0, 0], 1, { kinds: ['contextContent'] });
    expect(content?.score).toBeGreaterThan(0.9);
    // a change of the content embeds both again
    const before = embedders.document.calls;
    await indexer.upsert(contextIndexItems('shop/guide', { ...questioned, content: 'Cars and engines.' }, SystemName.parse('shop')));
    await indexer.idle();
    expect(embedders.document.calls).toBeGreaterThan(before);
    const [moved] = await store.vectors.nearest(DOCUMENT, [0, 1, 0], 1, { kinds: ['contextContent'] });
    expect(moved?.score).toBeGreaterThan(content?.score === undefined ? 0 : 0.3);
    expect((await store.vectors.nearest(DOCUMENT, [1, 0, 0], 1, { kinds: ['contextContent'] }))[0]?.score).toBeLessThan(content?.score ?? 1);
    // removing the item removes both
    await indexer.remove('context', ['shop/guide']);
    expect(await vectorKeys()).toEqual([]);
  });

  it('searches meaning over questions by default and over content when asked, finding the item either way', async () => {
    const { indexer, search, embedders } = ctx;
    embedders.connect();
    // asked about cars, written about products
    const decl = ContextDecl.parse({ name: 'guide', description: 'Notes', content: 'Product sku shop.', question: 'Which car engine?', imports: [], fns: [], suggestFns: [], suggest: 'both', visible: 'both', tags: [] });
    await indexer.upsert(contextIndexItems('shop/guide', decl, SystemName.parse('shop')));
    await indexer.idle();
    const byQuestion = await search.search({ text: 'car engine', kinds: ['context'], limit: 1, match: 'semantic' });
    expect(byQuestion[0]).toMatchObject({ kind: 'context', key: 'shop/guide' });
    expect(byQuestion[0]?.similarity).toBeGreaterThan(0.9);
    const byContent = await search.search({ text: 'car engine', kinds: ['context'], limit: 1, match: 'semantic', semanticOver: 'content' });
    expect(byContent[0]).toMatchObject({ kind: 'context', key: 'shop/guide' });
    expect(byContent[0]?.similarity).toBeLessThan(0.5);
    const products = await search.search({ text: 'product sku', kinds: ['context'], limit: 1, match: 'semantic', semanticOver: 'content' });
    expect(products[0]?.similarity).toBeGreaterThan(0.9);
  });

  it('keeps going on words when embedding fails, and embeds later', async () => {
    const { indexer, embedders, records } = ctx;
    embedders.connect();
    embedders.document.failing = true;
    await indexer.upsert([{ kind: 'fn', key: 'shop/list', text: 'List products' }]);
    expect(records.some((r) => r.msg === 'index.embed.failed')).toBe(true);
    embedders.document.failing = false;
    await indexer.backfill();
    expect(await vectorKeys()).toEqual(['fn:shop/list']);
  });

  // regression: backfill read every index row and kept the waiting ones in memory
  it('asks the database for only the rows a backfill embeds', async () => {
    const { indexer, store, embedders } = ctx;
    embedders.connect();
    await indexer.upsert([{ kind: 'fn', key: 'shop/get', text: 'Get a product' }]);
    embedders.document.failing = true;
    await indexer.upsert([{ kind: 'fn', key: 'shop/list', text: 'List products' }, { kind: 'context', key: 'shop/guide', text: 'All about the shop' }]);
    embedders.document.failing = false;
    // every page the backfill reads from the index table, with the filter it asked the database for
    const pages: Array<{ where: unknown; keys: string[] }> = [];
    const table = store.table.bind(store);
    // every table as is; only the index table's reads are recorded
    const spy = vi.spyOn(store, 'table').mockImplementation((name: TableName) => {
      if (name !== 'index') { return table(name); }
      const real = table('index');
      const find = real.find.bind(real);
      real.find = async (query) => { const page = await find(query); pages.push({ where: query.where, keys: page.items.map((r) => r.key) }); return page; };
      return real;
    });
    try {
      await indexer.backfill();
    } finally {
      spy.mockRestore();
    }
    // one query, filtered in the database: text rows whose vector isn't of their hash, and only those came back
    expect(pages).toEqual([{ where: { embedder: DOCUMENT, kind: { in: INDEXED_KINDS.filter((k) => k !== 'image') }, vectorHash: { differsFrom: 'hash' } }, keys: ['shop/guide', 'shop/list'] }]);
    expect(await vectorKeys()).toEqual(['context:shop/guide', 'fn:shop/get', 'fn:shop/list']);
  });

  // regression: a backfill read every waiting row (text and all) before it embedded the first, so after an embedder
  // change the whole index sat in memory at once
  it('backfills a page at a time, without the text, embedding each page before reading the next', async () => {
    const { indexer, store, embedders } = ctx;
    await indexer.upsert(Array.from({ length: 501 }, (_, i) => ({ kind: 'fn' as const, key: `shop/fn${String(i).padStart(3, '0')}`, text: `Fn ${i} lists products` })));
    embedders.connect();
    // the backfill's index reads and the embedder's calls, in the order they happened
    const events: Array<{ find: { limit: number; unread: string[]; rows: number } } | 'embed'> = [];
    const embed = embedders.document.embed.bind(embedders.document);
    embedders.document.embed = (texts) => { events.push('embed'); return embed(texts); };
    const table = store.table.bind(store);
    const spy = vi.spyOn(store, 'table').mockImplementation((name: TableName) => {
      if (name !== 'index') { return table(name); }
      const real = table('index');
      const find = real.find.bind(real);
      real.find = async (query) => {
        const page = await find(query);
        events.push({ find: { limit: query.limit, unread: Object.keys(query.unread ?? {}), rows: page.items.length } });
        return page;
      };
      return real;
    });
    try {
      await indexer.backfill();
    } finally {
      spy.mockRestore();
    }
    const finds = events.flatMap((e) => (e === 'embed' ? [] : [e.find]));
    expect(finds.map((f) => f.rows)).toEqual([500, 1]);
    expect(finds.every((f) => f.unread.includes('text'))).toBe(true);
    // the first page was embedded before the second was read
    expect(events.indexOf('embed')).toBeLessThan(events.findLastIndex((e) => e !== 'embed'));
    expect(await store.table('index').count({ embedder: DOCUMENT, vectorHash: { differsFrom: 'hash' } })).toBe(0);
  });

  // regression: a resize read every row of the space, also those that had no vector to drop
  it('on a resize, reads only the rows that had a vector', async () => {
    const { indexer, store, embedders } = ctx;
    indexer.start();
    embedders.connect();
    await indexer.upsert([{ kind: 'fn', key: 'shop/get', text: 'Get a product' }, { kind: 'fn', key: 'shop/list', text: 'List products' }]);
    await indexer.idle();
    // pictures no image space embeds: rows without a vector, which neither a resize nor a backfill has anything to do with
    for (let i = 0; i < 600; i++) {
      await store.table('index').put({ kind: 'image', key: `pic${i}`, text: `Picture ${i}`, hash: `h${i}`, embedder: DOCUMENT, updatedAt: 1, image: `https://example.com/${i}.png` });
    }
    let read = 0;
    const table = store.table.bind(store);
    const spy = vi.spyOn(store, 'table').mockImplementation((name: TableName) => {
      if (name !== 'index') { return table(name); }
      const real = table('index');
      const find = real.find.bind(real);
      real.find = async (query) => { const page = await find(query); read += page.items.length; return page; };
      return real;
    });
    try {
      embedders.document = new WordEmbedder(DOCUMENT, 4);
      embedders.query = new WordEmbedder(QUERY, 4);
      embedders.connect();
      await indexer.idle();
      await indexer.idle();
    } finally {
      spy.mockRestore();
    }
    expect(await vectorKeys(4)).toEqual(['fn:shop/get', 'fn:shop/list']);
    // the two rows with a vector, read to drop it and again to embed them
    expect(read).toBeLessThan(10);
  });

  it('saves each chunk of a backfill as it is embedded, keeps them when a later chunk fails, and tries again on its own', async () => {
    const { indexer, embedders, records } = ctx;
    const items = Array.from({ length: 10 }, (_, i) => ({ kind: 'fn' as const, key: `shop/fn${i}`, text: `Fn ${i} lists products` }));
    await indexer.upsert(items);
    // the second chunk (of 4) fails once, while the indexer follows the embedders
    embedders.document.failOn = 2;
    const stop = indexer.start();
    embedders.connect();
    await expect.poll(() => records.find((r) => r.msg === 'index.embed.failed')).toMatchObject({ saved: 4, items: 6 });
    // the retry, a short wait later, embeds the rest
    await expect.poll(() => vectorKeys(), { timeout: 2_000 }).toHaveLength(10);
    stop();
  });

  // regression (scenarios smoke-2): a busy embedder timed out on every 64-row chunk, so nothing was ever saved
  it('halves the chunk after a failure, saves each smaller chunk, and is back to full once a catch-up gets through', async () => {
    const { indexer, embedders, records } = ctx;
    const sizes: number[] = [];
    class Recording extends WordEmbedder {
      override embed(texts: readonly string[]): Promise<number[][]> { sizes.push(texts.length); return super.embed(texts); }
    }
    embedders.document = new Recording(DOCUMENT);
    await indexer.upsert(Array.from({ length: 6 }, (_, i) => ({ kind: 'fn' as const, key: `shop/fn${i}`, text: `Fn ${i} lists products` })));
    // the first chunk (of 4) fails: nothing saved, and the next chunks are of 2
    embedders.document.failOn = 1;
    const stop = indexer.start();
    embedders.connect();
    await expect.poll(() => records.find((r) => r.msg === 'index.embed.failed')).toMatchObject({ saved: 0, items: 6, chunk: 4, next: 2 });
    await expect.poll(() => vectorKeys(), { timeout: 2_000 }).toHaveLength(6);
    expect(sizes).toEqual([4, 2, 2, 2]);
    // through: the next catch-up goes in full chunks again
    sizes.length = 0;
    await indexer.upsert(Array.from({ length: 8 }, (_, i) => ({ kind: 'fn' as const, key: `shop/more${i}`, text: `More ${i}` })));
    expect(sizes).toEqual([4, 4]);
    stop();
  });

  it('tells how far embedding has got: items waiting, retrying, and the last failure', async () => {
    const { indexer, embedders } = ctx;
    await indexer.upsert(Array.from({ length: 5 }, (_, i) => ({ kind: 'fn' as const, key: `shop/fn${i}`, text: `Fn ${i}` })));
    expect(await indexer.status()).toEqual({ meaning: false, items: 5, pending: 5, embedding: false, retrying: false });
    embedders.document.failing = true;
    const stop = indexer.start();
    embedders.connect();
    await expect.poll(() => indexer.status()).toMatchObject({ meaning: true, pending: 5, retrying: true, lastError: { message: 'Error: embedder down' } });
    embedders.document.failing = false;
    await expect.poll(() => indexer.status(), { timeout: 2_000 }).toMatchObject({ meaning: true, items: 5, pending: 0 });
    stop();
  });

  it('gives way to the event loop while it stores thousands of items', async () => {
    const { indexer } = ctx;
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 1);
    await indexer.upsert(Array.from({ length: 3_000 }, (_, i) => ({ kind: 'fn' as const, key: `shop/fn${i}`, text: `Fn ${i}` })));
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
  });

  it('indexes a context item by its heading sections too, under the item, keeping them in step with its text', async () => {
    const { indexer, store, search } = ctx;
    const system = SystemName.parse('notes');
    const sections = async () => (await store.table('index').find({ where: { embedder: DOCUMENT, kind: 'contextSection', parent: 'notes/guide' }, limit: 50 })).items.map((r) => r.key).sort();
    await indexer.upsert([{ kind: 'context', key: 'notes/guide', system, text: 'notes/guide: The guide\nIntro.\n\n# Packing\nBring a passport.\n\n# Budget\nKeep receipts.' }]);
    expect(await sections()).toHaveLength(2);
    const packing = (await sections()).find((key) => key.startsWith('notes/guide#'));
    expect(packing).toBeDefined();
    // a hit on a section names its item, and says it was found by words
    const [hit] = await search.search({ text: 'passport', kinds: ['contextSection'], limit: 5 });
    expect(hit).toMatchObject({ kind: 'contextSection', parent: 'notes/guide', matched: 'words' });
    expect(hit?.text).toContain('Packing');
    // a heading gone from the text takes its section with it
    await indexer.upsert([{ kind: 'context', key: 'notes/guide', system, text: 'notes/guide: The guide\nIntro.\n\n# Packing\nBring a passport.' }]);
    expect(await sections()).toHaveLength(1);
    expect(await search.search({ text: 'receipts', kinds: ['contextSection'], limit: 5 })).toEqual([]);
    // and the item gone takes them all
    await indexer.remove('context', ['notes/guide']);
    expect(await sections()).toEqual([]);
    expect(await search.search({ text: 'passport', kinds: ['context', 'contextSection'], limit: 5 })).toEqual([]);
  });

  it('on start, gives a context item indexed before sections were its sections, once', async () => {
    const { indexer, store } = ctx;
    const record = new FixtureCatalog().addContext('notes', { name: 'trip', description: 'The trip', content: 'Intro.\n\n# Packing\nBring a passport.\n\n# Budget\nKeep receipts.' });
    await store.table('context').put(record);
    // indexed as an older hub did: the item alone
    await store.table('index').put({ embedder: DOCUMENT, kind: 'context', key: record.name, system: record.system, text: 'old', hash: 'old', updatedAt: 1 });
    const sections = async () => (await store.table('index').find({ where: { embedder: DOCUMENT, kind: 'contextSection', parent: record.name }, limit: 50 })).items.map((r) => r.key).sort();
    expect(await sections()).toEqual([]);
    const stop = indexer.start();
    await indexer.idle();
    stop();
    expect(await sections()).toHaveLength(2);
    expect((await sections()).every((key) => key.startsWith(`${record.name}#`))).toBe(true);
    // a second pass finds nothing missing and writes nothing
    const put = vi.spyOn(store.table('index'), 'put');
    await indexer.catchUpSections();
    expect(put).not.toHaveBeenCalled();
  });

  it('re-indexes what a system contributes when the catalog changes, dropping what is gone', async () => {
    const { indexer, catalog, store } = ctx;
    indexer.start();
    const manifest = await manifestFor(shop);
    await catalog.importManifest(manifest);
    await settle(5);
    await indexer.idle();
    const rows = (await store.table('index').find({ limit: 50 })).items;
    const keys = rows.filter((r) => r.kind !== 'contextSection' && r.kind !== 'contextContent').map((r) => `${r.kind}:${r.key}`).sort();
    // a context item's heading sections are indexed under it
    expect(rows.filter((r) => r.kind === 'contextSection').every((r) => r.parent !== undefined && r.key.startsWith(`${r.parent}#`))).toBe(true);
    // the API index items the catalog writes for its fns are indexed too
    expect(keys).toEqual(['context:shop/api', 'context:shop/api.general', 'context:shop/guide', 'fn:shop/Product.discount', 'fn:shop/get', 'fn:shop/list', 'type:shop/Product']);
    expect((await store.table('index').get({ embedder: DOCUMENT, kind: 'fn', key: 'shop/get' }))?.text).toBe('shop/get: Get a product by its sku.\nTags: read');

    await catalog.importManifest({ ...manifest, fns: manifest.fns.filter((f) => f.name !== 'list') });
    await settle(5);
    await indexer.idle();
    expect(await store.table('index').get({ embedder: DOCUMENT, kind: 'fn', key: 'shop/list' })).toBeUndefined();
  });

  it('finds what the catalog just took in at once, however many resources wait to be indexed and however busy the embedder', async () => {
    const { indexer, catalog, router, bus, embedders, store, batcher, log } = ctx;
    indexer.start();
    embedders.connect();
    // a crawl's worth of resources, and an embedder that never answers: the first resource holds the background lane
    embedders.document.stuck = true;
    const uris = Array.from({ length: 300 }, (_, i) => ResourceUri.parse(`file:///docs/page-${String(i)}.md`));
    for (const uri of uris) { router.files.set(uri, { text: `# Page\nproduct notes ${uri}\n`, version: 'v1', format: 'markdown' }); }
    bus.publish('resources.changed', { system: SystemName.parse('shop'), changes: uris.map((uri) => ({ uri, change: 'added' as const })) });
    await settle(5);
    expect(await store.table('resources').count()).toBeLessThan(uris.length);

    // a fn saved now (the shop's contract coming in) is found by the next search, by its words
    await catalog.importManifest(await manifestFor(shop));
    const hybrid = new HybridSearch({ vectors: store.vectors, text: store.text }, { FNLOOM_SEARCH_RRF_K: 60, FNLOOM_SEARCH_DEPTH: 4 });
    const search = new IndexSearch({ store, hybrid, embedders, batcher, log, document: DOCUMENT, overfetch: 3, embedWait: 50, fresh: () => indexer.fresh(), freshWait: 5_000 });
    const hits = await search.search({ text: 'sku', kinds: ['fn'], limit: 5 });
    expect(hits.map((hit) => hit.key)).toContain('shop/get');
    expect(hits.find((hit) => hit.key === 'shop/get')?.matched).toBe('words');
    // the resources are still waiting behind the embedder
    expect(await store.table('resources').count()).toBeLessThan(uris.length);
  });
});

describe('resources', () => {
  const uri = ResourceUri.parse('file:///docs/guide.md');

  it('sections a resource, and reports what changed by key on a new version', async () => {
    const { indexer, router, store } = ctx;
    router.files.set(uri, { text: '# Intro\nhello\n# Usage\nrun\n', version: 'v1', format: 'markdown' });
    const first = await indexer.resource(uri);
    expect(first).toMatchObject({ from: '', to: 'v1', added: ['Intro', 'Usage'], changed: [], removed: [] });
    expect(await store.table('resources').get(uri)).toMatchObject({ indexedVersion: 'v1', sectioner: 'hub/headings', system: 'shop', links: [{ raw: './b.md' }] });
    expect((await store.table('index').get({ embedder: DOCUMENT, kind: 'section', key: sectionIndexKey(uri, first?.added[0] ?? never()) }))?.text).toBe('guide.md > Intro\n\n# Intro\nhello\n');

    expect(await indexer.resource(uri)).toBeUndefined();
    router.files.set(uri, { text: '# Intro\nhello there\n# Setup\nstep\n', version: 'v2', format: 'markdown' });
    expect(await indexer.resource(uri)).toMatchObject({ from: 'v1', to: 'v2', added: ['Setup'], changed: ['Intro'], removed: ['Usage'] });
    expect((await store.table('sections').find({ limit: 10 })).items.map((s) => `${s.version}:${s.key}`).sort()).toEqual(['v2:Intro', 'v2:Setup']);
    expect(await store.table('index').get({ embedder: DOCUMENT, kind: 'section', key: sectionIndexKey(uri, SectionKey.parse('Usage')) })).toBeUndefined();
  });

  it('indexes nothing of a system that is installed and not live, nor under a root switched off (build 7)', async () => {
    const { indexer, router, store } = ctx;
    router.files.set(uri, { text: '# Intro\nhello\n', version: 'v1', format: 'markdown' });
    await store.table('systems').put({ ...systemRow('shop', 'connected'), stage: 'installed' });
    expect(await indexer.resource(uri)).toBeUndefined();
    await store.table('systems').update(SystemName.parse('shop'), { stage: 'live' });
    await store.table('itemSwitches').put({ system: SystemName.parse('shop'), section: 'roots', name: 'file:///docs', by: ActorId.parse('act_admin'), at: 1 });
    expect(await indexer.resource(uri)).toBeUndefined();
    await store.table('itemSwitches').remove({ system: SystemName.parse('shop'), section: 'roots', name: 'file:///docs' });
    expect(await indexer.resource(uri)).toMatchObject({ to: 'v1' });
  });

  it('uses a user’s rule over the defaults, and a system’s sectioner over its link', async () => {
    const { indexer, router, store, catalog } = ctx;
    await catalog.importManifest(await manifestFor(shop));
    const csv = ResourceUri.parse('file:///docs/rows.csv');
    router.files.set(csv, { text: 'a\nb\n', version: 'v1', format: 'csv' });
    await indexer.resource(csv);
    expect((await store.table('resources').get(csv))?.sectioner).toBe('shop/csv');
    expect(router.sectionCalls).toBe(1);

    router.files.set(uri, { text: 'one\n\ntwo\n', version: 'v1', format: 'markdown' });
    await store.table('sectionRules').put({ id: SectionRuleId.parse('srl_1'), match: { glob: '**/*.md' }, sectioner: q('hub/paragraphs'), setBy: ActorId.parse('act_admin') });
    expect((await indexer.resource(uri))?.added).toEqual(['one', 'two']);
  });

  it('crawls a root that indexes everything when its system offers it, catching up only what changed', async () => {
    const { indexer, router, store, bus } = ctx;
    indexer.start();
    const nested = ResourceUri.parse('file:///docs/deep/notes.md');
    router.files.set(uri, { text: '# A\nx\n', version: 'v1', format: 'markdown' });
    router.files.set(nested, { text: '# B\ny\n', version: 'v1', format: 'markdown' });
    bus.publish('resources.roots', { system: SystemName.parse('shop'), roots: [router.root] });
    await settle(5);
    await indexer.idle();
    expect((await store.table('resources').get(uri))?.indexedVersion).toBe('v1');
    expect((await store.table('resources').get(nested))?.indexedVersion).toBe('v1');

    router.files.set(nested, { text: '# B\nz\n', version: 'v2', format: 'markdown' });
    const sectioned = router.sectionCalls;
    expect(await indexer.crawl(router.root.uri)).toBe(1);
    expect((await store.table('resources').get(nested))?.indexedVersion).toBe('v2');
    expect(router.sectionCalls).toBe(sectioned);

    router.root.index = 'on-read';
    bus.publish('resources.roots', { system: SystemName.parse('shop'), roots: [router.root] });
    router.files.set(uri, { text: '# A\nnew\n', version: 'v3', format: 'markdown' });
    await settle(5);
    await indexer.idle();
    expect((await store.table('resources').get(uri))?.indexedVersion).toBe('v1');
  });

  it('follows changes by its root’s policy, and drops removed resources', async () => {
    const { indexer, router, store, bus } = ctx;
    indexer.start();
    router.files.set(uri, { text: '# A\nx\n', version: 'v1', format: 'markdown' });
    const change = (c: ResourceChange['change']) => { bus.publish('resources.changed', { system: SystemName.parse('shop'), changes: [{ uri, change: c }] }); };
    change('added');
    await settle(5);
    await indexer.idle();
    expect((await store.table('resources').get(uri))?.indexedVersion).toBe('v1');

    change('removed');
    await settle(5);
    await indexer.idle();
    expect(await store.table('resources').get(uri)).toBeUndefined();
    expect(await store.table('sections').count()).toBe(0);

    router.root.index = 'on-read';
    change('changed');
    await settle(5);
    await indexer.idle();
    expect(await store.table('resources').get(uri)).toBeUndefined();
    router.root.index = 'none';
    expect(await indexer.resource(ResourceUri.parse('file:///elsewhere/x.md'))).toBeUndefined();
  });
});

describe('search and suggestions', () => {
  const SESSION = SessionId.parse('ses_1');
  const sessionRow = (systems: Session['systems']): Session => ({
    id: SESSION, title: 't', owner: ActorId.parse('act_admin'), agent: q('hub/chat'), participants: [], systems, tools: [], context: [],
    status: 'idle', transcript: [], createdAt: 1, updatedAt: 1, archived: false,
  });

  async function indexed() {
    const { catalog, indexer, embedders, store } = ctx;
    embedders.connect();
    await catalog.importManifest(await manifestFor(shop));
    await catalog.importManifest(await manifestFor(vectorsContract));
    await store.table('systems').put(systemRow('shop', 'connected'));
    await catalog.refreshAvailability(SystemName.parse('shop'));
    await indexer.reindexSystem(SystemName.parse('shop'));
    await indexer.upsert([{ kind: 'fn', key: 'cars/drive', text: 'Drive a car with its engine', system: SystemName.parse('cars') }]);
  }

  it('finds by meaning and by words, filtered by system', async () => {
    await indexed();
    const hits = await ctx.search.search({ text: 'which products are in stock', kinds: ['fn'], limit: 3 });
    expect(hits[0]?.key).toMatch(/^shop\//);
    const cars = await ctx.search.search({ text: 'engine trouble', kinds: ['fn'], limit: 3, systems: [SystemName.parse('cars')] });
    expect(cars.map((h) => h.key)).toEqual(['cars/drive']);
    expect(await ctx.search.search({ text: 'engine', kinds: ['fn'], limit: 3, systems: [SystemName.parse('nobody')] })).toEqual([]);
    // what `keep` refuses doesn't count toward the limit
    const top = (await ctx.search.search({ text: 'which products are in stock', kinds: ['fn'], limit: 1 }))[0]?.key;
    const kept = await ctx.search.search({ text: 'which products are in stock', kinds: ['fn'], limit: 1, keep: (hit) => hit.key !== top });
    expect(kept).toHaveLength(1);
    expect(kept[0]?.key).not.toBe(top);
  });

  it('searches by words alone while no embedder is connected, or when the query can’t be embedded', async () => {
    const { indexer } = ctx;
    await indexer.upsert([{ kind: 'fn', key: 'shop/get', text: 'Get a product by sku' }]);
    expect((await ctx.search.search({ text: 'product sku', kinds: ['fn'], limit: 5 })).map((h) => h.key)).toEqual(['shop/get']);
    ctx.embedders.connect();
    ctx.embedders.query.failing = true;
    expect((await ctx.search.search({ text: 'product', kinds: ['fn'], limit: 5 })).map((h) => h.key)).toEqual(['shop/get']);
  });

  it('stores words at once and vectors in the background when asked, so a write never waits on the embedder', async () => {
    const { indexer } = ctx;
    ctx.embedders.connect();
    ctx.embedders.document.stuck = true;
    await indexer.upsert([{ kind: 'context', key: 'memory/note', text: 'A product note' }], { vectors: 'background' });
    expect((await ctx.store.text.search({ text: 'product', kinds: ['context'], limit: 5 })).map((h) => h.key)).toEqual(['memory/note']);
    expect(await vectorKeys()).toEqual([]);
  });

  it('searches by words alone when the query’s embedding takes longer than its wait', async () => {
    const { indexer } = ctx;
    await indexer.upsert([{ kind: 'fn', key: 'shop/get', text: 'Get a product by sku' }]);
    ctx.embedders.connect();
    ctx.embedders.query.stuck = true;
    const started = Date.now();
    expect((await ctx.search.search({ text: 'product', kinds: ['fn'], limit: 5 })).map((h) => h.key)).toEqual(['shop/get']);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(ctx.records.some((r) => r.msg === 'index.search.embed.slow')).toBe(true);
  });

  it('searches and suggests by words when an embedder connected before anything was embedded or sized', async () => {
    const { catalog, indexer, embedders, store, records } = ctx;
    await catalog.importManifest(await manifestFor(shop));
    await store.table('systems').put(systemRow('shop', 'connected'));
    await catalog.refreshAvailability(SystemName.parse('shop'));
    await indexer.reindexSystem(SystemName.parse('shop'));
    // the embedders are there and the query embeds fine, but no backfill has made the vector table yet
    embedders.connect();
    expect(await vectorKeys()).toEqual([]);
    const hits = await ctx.search.search({ text: 'product sku', kinds: ['fn'], limit: 3 });
    expect(hits.map((h) => h.key)).toContain('shop/get');
    expect(embedders.query.calls).toBe(1);
    expect(hits.every((h) => h.similarity === undefined && h.rank > 0)).toBe(true);
    // nothing has a vector yet, so nothing's meaning is measured: no suggestion rides on where the words ranked it
    await store.table('sessions').put(sessionRow([SystemName.parse('shop')]));
    expect(await ctx.suggester.suggest({ session: SESSION, text: 'get a product by its sku', limit: 4 })).toEqual([]);
    expect(records.some((r) => r.msg === 'index.search.vectors.failed')).toBe(false);
  });

  it('falls back to words when the vectors can’t be searched with the query', async () => {
    await indexed();
    ctx.embedders.query = new WordEmbedder(QUERY, 4);
    ctx.embedders.connect();
    expect((await ctx.search.search({ text: 'engine', kinds: ['fn'], limit: 3 })).map((h) => h.key)).toEqual(['cars/drive']);
    expect(ctx.records.find((r) => r.msg === 'index.search.vectors.failed')).toMatchObject({ embedder: DOCUMENT });
  });

  // regression: the "You there?" chat (2026-11-17) offered the web fns at 0.94 to 1 for every message, as the score was
  // only the fused rank (the first of any search scored 1) and words alone matched "you" and "there"
  it('scores an unrelated message by its meaning, under the suggestion threshold, though its words rank first', async () => {
    const { indexer, embedders, store } = ctx;
    embedders.document = new TopicEmbedder(DOCUMENT);
    embedders.query = new TopicEmbedder(QUERY);
    embedders.connect();
    await indexer.upsert([
      // (the topic embedder counts "you" and "there" as small talk; with both, this fixture scored 0.37 for "You there?", over the 0.3 threshold)
      { kind: 'fn', key: 'web/search', text: 'web/search: Search the web. Gives titles and snippets, and a short answer when it has one. Use it for anything you don’t know; then read a page.' },
      { kind: 'context', key: 'web/guide', text: 'web/guide: How to search the web and read the pages you find.' },
      { kind: 'fn', key: 'database/tables', text: 'database/tables: The tables of a database and the types of their columns.' },
      { kind: 'fn', key: 'database/create_table', text: 'database/create_table: Make a table, say to track tasks.' },
    ]);
    const threshold = chatEnv.parse().FNLOOM_SUGGEST_THRESHOLD;
    const kinds = ['fn', 'context'] as const;
    // the words alone put the web first for small talk, as they did that day
    expect((await store.text.search({ text: 'You there?', kinds, limit: 4 }))[0]?.key).toMatch(/^web\//);

    const chat = await ctx.search.search({ text: 'You there?', kinds, limit: 4 });
    expect(chat.map((h) => h.key)).toContain('web/search');
    expect(Math.max(...chat.map((h) => h.similarity ?? 1))).toBeLessThan(threshold);
    expect(chat[0]?.similarity).toBeLessThan(0.5);

    const types = await ctx.search.search({ text: 'What types are in my database?', kinds, limit: 4 });
    expect(types[0]).toMatchObject({ key: 'database/tables' });
    expect(types[0]?.similarity).toBeGreaterThan(threshold);
    expect(types.filter((h) => h.key.startsWith('web/')).every((h) => (h.similarity ?? 1) < threshold)).toBe(true);

    const tasks = await ctx.search.search({ text: 'Can you create a place for me to keep track of tasks?', kinds, limit: 4 });
    expect(tasks[0]).toMatchObject({ key: 'database/create_table' });
    expect(tasks.filter((h) => h.key.startsWith('web/')).every((h) => (h.similarity ?? 1) < threshold)).toBe(true);

    const web = await ctx.search.search({ text: 'search the web for news', kinds, limit: 4 });
    expect(web[0]?.key).toMatch(/^web\//);
    expect(web[0]?.similarity).toBeGreaterThan(threshold);
  });

  it('suggests nothing while the message can’t be embedded in time, where search still answers by words', async () => {
    await indexed();
    await ctx.store.table('sessions').put(sessionRow([SystemName.parse('shop')]));
    ctx.embedders.query.stuck = true;
    expect(await ctx.suggester.suggest({ session: SESSION, text: 'find a product by its sku', limit: 4 })).toEqual([]);
    expect((await ctx.search.search({ text: 'product sku', kinds: ['fn'], limit: 4 })).map((h) => h.key)).toContain('shop/get');
    expect(await ctx.search.search({ text: 'product sku', kinds: ['fn'], limit: 4, meaning: true })).toEqual([]);
    ctx.embedders.query.stuck = false;
    ctx.embedders.query.failing = true;
    expect(await ctx.suggester.suggest({ session: SESSION, text: 'find a product by its sku', limit: 4 })).toEqual([]);
  });

  it('catches up embedders that connected before the indexer started', async () => {
    const { indexer, embedders } = ctx;
    await indexer.upsert([{ kind: 'fn', key: 'shop/get', text: 'Get a product by sku' }]);
    embedders.connect();
    indexer.start();
    await indexer.idle();
    expect(await vectorKeys()).toEqual(['fn:shop/get']);
  });

  it('suggests available fns and context of the session’s systems', async () => {
    await indexed();
    const session = SESSION;
    await ctx.store.table('sessions').put(sessionRow([SystemName.parse('shop')]));
    const suggestions = await ctx.suggester.suggest({ session, text: 'find a product by its sku', limit: 4 });
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions.every((s) => s.name.startsWith('shop/'))).toBe(true);
    expect(suggestions.find((s) => s.name === 'shop/get')).toMatchObject({ kind: 'fn', description: 'Get a product by its sku.' });
    expect((await ctx.suggester.suggest({ session, text: 'engine', limit: 4 })).some((s) => s.name.startsWith('cars/'))).toBe(false);
    expect(await ctx.suggester.suggest({ session: SessionId.parse('ses_none'), text: 'x', limit: 4 })).toEqual([]);
    expect(await ctx.suggester.suggest({ session, text: '  ', limit: 4 })).toEqual([]);

    await ctx.store.table('systems').update(SystemName.parse('shop'), { status: 'disconnected' });
    await ctx.catalog.refreshAvailability(SystemName.parse('shop'));
    expect(await ctx.suggester.suggest({ session, text: 'find a product by its sku', limit: 4 })).toEqual([]);
  });

  it('never suggests again what the session was suggested before, and gives its place to the next', async () => {
    await indexed();
    await ctx.store.table('sessions').put(sessionRow([SystemName.parse('shop')]));
    const first = await ctx.suggester.suggest({ session: SESSION, text: 'find a product by its sku', limit: 1 });
    const [top] = first;
    if (top === undefined) throw new Error('nothing suggested');
    await ctx.store.table('sessions').update(SESSION, { suggested: [top.name] });
    const near = vi.spyOn(ctx.store.vectors, 'nearest');
    const again = await ctx.suggester.suggest({ session: SESSION, text: 'find a product by its sku', limit: 1 });
    expect(again).toHaveLength(1);
    expect(again.map((s) => s.name)).not.toContain(top.name);
    // left out by the database inside the nearest search, not by a check on each hit after it
    expect(near).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.any(Number), expect.objectContaining({ excludeKeys: [top.name] }));
  });
});

describe('embed lanes', () => {
  it('embeds for a person while background batches are still running or waiting', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    class SlowCrawl extends WordEmbedder {
      override async embed(texts: readonly string[]): Promise<number[][]> {
        if (texts.includes('crawl')) { await gate; }
        return super.embed(texts);
      }
    }
    const embedders = new FakeEmbedders();
    embedders.document = new SlowCrawl(DOCUMENT);
    embedders.connect();
    const batcher = new EmbedBatcher({ embedders, log: ctx.log, size: 1, wait: 1, poll: 2, concurrency: { chat: 1, 'chat-work': 1, background: 1 } });
    try {
      const done: string[] = [];
      const crawl = batcher.embed(DOCUMENT, ['crawl'], 'background').then(() => { done.push('crawl'); });
      await settle(10);
      const next = batcher.embed(DOCUMENT, ['next'], 'background').then(() => { done.push('next'); });
      expect(await batcher.embed(DOCUMENT, ['a product'], 'chat')).toEqual([[1, 0, 0.1]]);
      expect(done).toEqual([]);
      release();
      await Promise.all([crawl, next]);
      expect(done).toEqual(['crawl', 'next']);
    } finally {
      await batcher.stop();
    }
  });
});

/**
 * The embedders of the providers a link rig's systems offer, by the hub's own rule (`offeredBy` its lifecycle), embedding
 * through the hub's AI (`ai`, default one over the rig).
 */
function riggedEmbedders(rig: LinkRig, ai: HubEmbeds = rigHubAi(rig)): SystemEmbedders {
  const offered = new OfferedProviders({ link: rig.links, catalog: rig.catalog, bus: rig.bus, log: rig.log, offered: offeredBy(rig.lifecycle) });
  return new SystemEmbedders({ offered, connections: rig.links, bus: rig.bus, log: rig.log, document: DOCUMENT, query: QUERY, batch: 2, ai: () => ai });
}

describe('embedders from systems', () => {
  // regression: the index called providerEmbed itself and priced the call by hand, apart from the hub AI's pricing and live listing
  it('follows the embedding models of the providers connected systems offer, and embeds with them through the hub AI', async () => {
    const rig = await linkRig();
    const ai = rigHubAi(rig);
    const asked: Array<{ model?: string | undefined; provider?: string | undefined; site: unknown; priority: unknown; inputs: number }> = [];
    const embedders = riggedEmbedders(rig, {
      embed: (input, site, signal, priority) => { asked.push({ ...input.metadata, site, priority, inputs: input.inputs.length }); return ai.embed(input, site, signal, priority); },
    });
    const { calls } = ai;
    let changes = 0;
    embedders.onChange(() => { changes += 1; });
    expect(embedders.active()).toBeUndefined();
    const system = new FakeSystem(rig.app, 'vectors', await manifestFor(vectorsContract));
    system.behaviour.embed = (texts) => texts.map((t) => [t.length, 0, 0]);
    await pairDirectly(rig, system);
    await system.start();
    await embedders.refresh();
    expect(embedders.active()?.document.name).toBe(DOCUMENT);
    expect(changes).toBeGreaterThan(0);
    expect(await embedders.get(DOCUMENT)?.embed(['a', 'bb', 'ccc'])).toEqual([[1, 0, 0], [2, 0, 0], [3, 0, 0]]);
    // each batch is one call through the hub AI, pinned to the model on the system's provider: a model call of the
    // index's own work, priced and recorded by the hub AI like every other embed
    expect(asked).toEqual([
      { model: 'document', provider: 'vectors/local', lane: 'background', site: { purpose: 'index' }, priority: 'background', inputs: 2 },
      { model: 'document', provider: 'vectors/local', lane: 'background', site: { purpose: 'index' }, priority: 'background', inputs: 1 },
    ]);
    const recorded = (await calls.list({})).items.filter((c) => c.modality === 'embed').sort((a, b) => (a.units.modality === 'embed' ? a.units.texts : 0) - (b.units.modality === 'embed' ? b.units.texts : 0));
    expect(recorded).toMatchObject([
      { modality: 'embed', provider: 'vectors/local', model: 'document', purpose: 'index', status: 'done', units: { modality: 'embed', texts: 1, characters: 3, dimensions: 3 } },
      { modality: 'embed', provider: 'vectors/local', model: 'document', purpose: 'index', status: 'done', units: { modality: 'embed', texts: 2, characters: 3, dimensions: 3 } },
    ]);
    // a chat message's query goes ahead of everything on the model-call queue, and its lane goes with it
    expect(await embedders.get(DOCUMENT)?.embed(['q'], 'chat')).toEqual([[1, 0, 0]]);
    expect(asked.at(-1)).toMatchObject({ lane: 'chat', priority: 'urgent' });

    system.behaviour.embed = (texts) => texts.map(() => [1]);
    await expect(embedders.get(DOCUMENT)?.embed(['x'])).rejects.toThrow('returned a vector of 1 numbers, not 3');

    system.drop();
    await settle(5);
    await embedders.refresh();
    expect(embedders.active()).toBeUndefined();
    await rig.stop();
  });

  it('takes configured providers\' embedding models whose size aeye gives, asking by task, and lists the rest as unavailable', async () => {
    const rig = await linkRig();
    const sent: Array<{ inputs: readonly unknown[]; task: unknown; provider: unknown; model: unknown }> = [];
    const model = (id: string, provider: EngineModel['provider'], embedding: EngineModel['embedding'], capabilities = ['embedding'], contextWindow?: number): EngineModel =>
      ({ id, provider, name: id, capabilities, tier: 'efficient', ...(embedding === undefined ? {} : { embedding }), ...(contextWindow === undefined ? {} : { contextWindow }) });
    const embedders = riggedEmbedders(rig, {
      embed: (input) => {
        sent.push({ inputs: input.inputs, task: input.task, provider: input.metadata.provider, model: input.metadata.model });
        return Promise.resolve({ value: input.inputs.map(() => [1, 0, 0, 0]), call: ModelCallId.parse('mdl_xxxxxxxxxxxxxxxxxxxx'), cost: 0, model: String(input.metadata.model) });
      },
      models: () => Promise.resolve([
        model('text-embedding-3-tiny', 'openai', { dimensions: 4 }),
        model('intfloat/e5-tiny', 'openrouter', { dimensions: 4, prefixes: { document: 'passage: ', query: 'query: ' } }, ['embedding'], 10),
        model('mystery-embed', 'openrouter', undefined),
        model('gpt-x', 'openai', undefined, ['chat']),
        // a system's provider's model comes from the system, not from here
        model('document', 'vectors/local', { dimensions: 4 }),
      ]),
    });
    await embedders.refresh();
    const options = embedders.options();
    expect(options.map((o) => [o.embedder, o.dimensions, o.unavailable ?? null])).toEqual([
      ['openai/text-embedding-3-tiny', 4, null],
      ['openrouter/intfloat/e5-tiny', 4, null],
      ['openrouter/mystery-embed', 0, UNSIZED],
    ]);
    expect(options[1]?.prefixes).toEqual({ document: 'passage: ', query: 'query: ' });
    // aeye applies the task: the hub sends it and no prefix, cutting text to the model's window (about 3 characters a token)
    expect(await embedders.get('openrouter/intfloat/e5-tiny')?.embed(['a stored note that is long'], 'background', 'document')).toEqual([[1, 0, 0, 0]]);
    expect(await embedders.get('openai/text-embedding-3-tiny')?.embed(['find'], 'chat', 'query')).toEqual([[1, 0, 0, 0]]);
    expect(sent).toEqual([
      { inputs: ['a stored note that is long'], task: 'document', provider: 'openrouter', model: 'intfloat/e5-tiny' },
      { inputs: ['find'], task: 'query', provider: 'openai', model: 'text-embedding-3-tiny' },
    ]);
    // a configured model is one instance: its own pool
    expect(embedders.options().find((o) => o.embedder === 'openai/text-embedding-3-tiny')?.providers).toEqual(['openai']);
    // a pair of them is checked as any other
    expect(embedderPairProblem({ document: 'openai/text-embedding-3-tiny', query: 'openai/text-embedding-3-tiny' }, options)).toBeUndefined();
    expect(embedderPairProblem({ document: 'openrouter/mystery-embed', query: 'openrouter/mystery-embed' }, options)).toContain('vector size');
    await rig.stop();
  });

  it('reads an embedding model as a declaration: its size and prefixes from aeye, its input cap from its window', () => {
    const base: Omit<EngineModel, 'capabilities'> = { id: 'e', provider: 'openai', name: 'e', tier: 'efficient' };
    expect(configuredModel({ ...base, capabilities: ['chat'] })).toBeUndefined();
    expect(configuredModel({ ...base, capabilities: ['embedding'], embedding: { dimensions: 8 } })).toMatchObject({ dimensions: 8, maxInput: CONFIGURED_MAX_INPUT, contextWindow: 1 });
    expect(configuredModel({ ...base, capabilities: ['embedding'], contextWindow: 2_048 })).toMatchObject({ maxInput: 6_144 });
    expect(configuredModel({ ...base, capabilities: ['embedding'] })?.dimensions).toBeUndefined();
  });

  // regression (scenarios smoke-2): going live offered the provider before the hub AI was rebuilt with it, so the
  // catch-up's first embeds were refused with "The provider … is not set up" and nothing was saved
  it('takes up an embedder only once the hub AI has its provider set up', async () => {
    const rig = await linkRig();
    const ai = rigHubAi(rig);
    let ready = false;
    const embedders = riggedEmbedders(rig, { embed: (...args) => ai.embed(...args), serves: (provider) => ready && provider === 'vectors/local' });
    const system = new FakeSystem(rig.app, 'vectors', await manifestFor(vectorsContract));
    await pairDirectly(rig, system);
    await system.start();
    await embedders.refresh();
    expect(embedders.active()).toBeUndefined();
    // the hub AI's reload says so with capabilities.changed
    ready = true;
    rig.bus.publish('capabilities.changed', {});
    await expect.poll(() => embedders.active()?.document.name).toBe(DOCUMENT);
    await rig.stop();
  });

  it('takes up an embedding system once an admin goes live with it, though going live changes no fn', async () => {
    const rig = await linkRig({ review: { FNLOOM_REVIEW_SYSTEMS: true } });
    const embedders = riggedEmbedders(rig);
    const system = new FakeSystem(rig.app, 'vectors', await manifestFor(vectorsContract));
    await pairDirectly(rig, system);
    await system.start();
    await embedders.refresh();
    expect(embedders.active()).toBeUndefined();
    const stored = await rig.catalog.manifest(SystemName.parse('vectors'));
    await rig.lifecycle.goLive({ system: SystemName.parse('vectors'), hash: stored?.hash ?? '', off: [] }, ADMIN);
    await settle(5);
    expect(embedders.active()?.document.name).toBe(DOCUMENT);
    await rig.stop();
  });
});

/**
 * The execution module's part as the hub runs it (`execution/create.ts`): the hub AI is rebuilt with the providers
 * systems offer whenever they change, then `capabilities.changed` is published. `serves` is the rebuilt AI's.
 */
function rigReloads(rig: LinkRig): { serves(provider: string): boolean; stop(): void } {
  const source = new SystemProviderSource({ link: rig.links, catalog: rig.catalog, bus: rig.bus, log: rig.log, offered: offeredBy(rig.lifecycle) });
  let keys = new Set<string>();
  const reload = async (): Promise<void> => { keys = new Set(Object.keys(await source.load())); rig.bus.publish('capabilities.changed', {}); };
  void reload();
  return { serves: (provider) => keys.has(provider), stop: source.watch(() => { void reload(); }) };
}

// regression (test hub, p1208): search stayed word-only after the embedding system connected; these follow the whole
// chain (link, offered providers, the hub AI's rebuild, the embedders, the indexer) by events alone, never a refresh by hand
describe('embedders over a hub run', () => {
  async function hubRun() {
    const rig = await linkRig({ review: { FNLOOM_REVIEW_SYSTEMS: true } });
    const reloads = rigReloads(rig);
    const ai = rigHubAi(rig);
    let embedded = 0;
    // its own log: the rig's link module has embedders of its own, which log too
    const said = memoryLog();
    const offered = new OfferedProviders({ link: rig.links, catalog: rig.catalog, bus: rig.bus, log: rig.log, offered: offeredBy(rig.lifecycle) });
    const embedders = new SystemEmbedders({
      offered, connections: rig.links, bus: rig.bus, log: said.log, document: DOCUMENT, query: QUERY, batch: 2,
      ai: () => ({ embed: (input, ...rest) => { embedded += input.inputs.length; return ai.embed(input, ...rest); }, serves: (provider) => reloads.serves(provider) }),
    });
    const batcher = new EmbedBatcher({ embedders, log: rig.log, size: 8, wait: 1, poll: 2, concurrency: { chat: 2, 'chat-work': 2, background: 1 } });
    const router = new FakeRouter();
    const sectioning = new Sectioning({ store: rig.store, catalog: rig.catalog, router, shape: { minChars: 0, maxChars: 100_000 } });
    const indexer = new StoreIndexer({
      store: rig.store, bus: rig.bus, log: rig.log, clock: () => rig.time.now, catalog: rig.catalog, embedders, batcher, router, sectioning, document: DOCUMENT,
      maxText: 500, maxCrawl: 100, chunk: 4, retry: { first: 20, most: 80 },
    });
    const hybrid = new HybridSearch({ vectors: rig.store.vectors, text: rig.store.text }, { FNLOOM_SEARCH_RRF_K: 60, FNLOOM_SEARCH_DEPTH: 4 });
    const search = new IndexSearch({ store: rig.store, hybrid, embedders, batcher, log: rig.log, document: DOCUMENT, overfetch: 3, embedWait: 200 });
    // the hub starts: nothing connected, so the embedders are worked out with none, and items are stored by their words
    await embedders.refresh();
    const stopIndexer = indexer.start();
    await indexer.upsert([
      { kind: 'fn', key: 'shop/get', text: 'Get a product by sku', system: SystemName.parse('shop') },
      { kind: 'fn', key: 'cars/fix', text: 'Fix an engine', system: SystemName.parse('cars') },
    ]);
    const system = new FakeSystem(rig.app, 'vectors', await manifestFor(vectorsContract));
    system.behaviour.embed = (texts) => texts.map(wordVector);
    const workedOut = (): number => said.records.filter((r) => r.msg === 'index.embedders').length;
    return {
      rig, said: said.records, embedders, indexer, search, system, workedOut, embedded: () => embedded,
      async goLive(): Promise<void> {
        const stored = await rig.catalog.manifest(SystemName.parse('vectors'));
        await rig.lifecycle.goLive({ system: SystemName.parse('vectors'), hash: stored?.hash ?? '', off: [] }, ADMIN);
      },
      async stop(): Promise<void> { stopIndexer(); reloads.stop(); await batcher.stop(); embedders.stop(); await rig.stop(); },
    };
  }

  it('takes up an embedding system that connects (and goes live) after the hub started, and embeds what waited', async () => {
    const run = await hubRun();
    try {
      expect(run.embedders.active()).toBeUndefined();
      expect((await run.indexer.status()).meaning).toBe(false);
      await pairDirectly(run.rig, run.system);
      await run.system.start();
      // installed and not yet live: offered to nobody
      await settle(5);
      expect(run.embedders.active()).toBeUndefined();
      const before = run.workedOut();
      await run.goLive();
      await expect.poll(() => run.embedders.active()?.document.name).toBe(DOCUMENT);
      await expect.poll(async () => (await run.indexer.status()).pending).toBe(0);
      expect(await vectorKeysOf(run.rig)).toEqual(['fn:cars/fix', 'fn:shop/get']);
      expect(run.embedded()).toBe(2);
      // said once for the change, not once per event that led to it
      expect(run.workedOut() - before).toBe(1);
      expect(run.said.find((r) => r.msg === 'index.embedders' && r['active'] === true)).toBeDefined();
    } finally { await run.stop(); }
  });

  it('falls back to words when the embedding system goes away, and takes it up again without embedding again what it had', async () => {
    const run = await hubRun();
    try {
      await pairDirectly(run.rig, run.system);
      await run.system.start();
      await run.goLive();
      await expect.poll(async () => (await run.indexer.status()).pending).toBe(0);
      await expect.poll(() => run.embedded()).toBe(2);

      const before = run.workedOut();
      run.system.drop();
      await expect.poll(() => run.embedders.active()).toBeUndefined();
      expect((await run.indexer.status()).meaning).toBe(false);
      expect(run.workedOut() - before).toBe(1);
      // search goes on by words, and the vectors stay for when it is back
      expect((await run.search.search({ text: 'engine', kinds: ['fn'], limit: 3 })).map((h) => h.key)).toEqual(['cars/fix']);
      expect(await vectorKeysOf(run.rig)).toEqual(['fn:cars/fix', 'fn:shop/get']);
      // what changes meanwhile waits for it
      await run.indexer.upsert([{ kind: 'fn', key: 'shop/list', text: 'List the products in the shop', system: SystemName.parse('shop') }]);
      expect((await run.indexer.status()).pending).toBe(1);

      const resized = (): number => run.rig.records.filter((r) => r.msg === 'index.vectors.resized').length;
      const resizedBefore = resized();
      await run.system.start();
      await expect.poll(() => run.embedders.active()?.document.name).toBe(DOCUMENT);
      await expect.poll(async () => (await run.indexer.status()).pending).toBe(0);
      await settle(10);
      expect(resized()).toBe(resizedBefore);
      // the same embedder back: only what waited is embedded, nothing again
      expect(run.embedded()).toBe(3);
      expect(await vectorKeysOf(run.rig)).toEqual(['fn:cars/fix', 'fn:shop/get', 'fn:shop/list']);
      expect((await run.search.search({ text: 'which products are in stock', kinds: ['fn'], limit: 1 }))[0]?.key).toMatch(/^shop\//);
    } finally { await run.stop(); }
  });
});

/** The items with a vector in a rig's store under the document embedder. */
async function vectorKeysOf(rig: LinkRig): Promise<string[]> {
  return (await rig.store.vectors.nearest(DOCUMENT, [1, 0, 0], 100)).map((h) => `${h.kind}:${h.key}`).sort();
}

function never(): never {
  throw new Error('expected a value');
}

describe('reading through the resources module', () => {
  it('indexes hub resources in their primary form, keeps the record\'s forms, and tells the reader what changed', async () => {
    const { indexer, store } = ctx;
    const uri = ResourceUri.parse('hub://resources/web/site.dev/page');
    const hub = SystemName.parse('hub');
    const page = { text: '# One\nfirst\n# Two\nsecond\n', version: 'h1' };
    const stat = (): ResourceStat => ({ uri, name: 'page', type: 'page', format: 'html', version: page.version });
    const diffs: SectionDiff[] = [];
    const stop = indexer.readWith({
      route: (at) => (at.startsWith('hub://') ? { system: hub, index: 'all' } : undefined),
      primary: () => Promise.resolve({ stat: stat(), links: [], text: page.text, form: 'markdown' }),
      sectioned: (diff) => { diffs.push(diff); return Promise.resolve(); },
    });
    const raw = { hash: 'a'.repeat(64), size: 10, mime: 'text/html' };
    await store.table('resources').put({ uri, system: hub, stat: stat(), links: [], raw, forms: ['markdown'], primary: 'markdown', seenAt: 1 });
    const first = await indexer.resource(uri);
    expect(first?.added).toEqual(['One', 'Two']);
    const record = await store.table('resources').get(uri);
    expect(record).toMatchObject({ raw, forms: ['markdown'], primary: 'markdown', sectioner: 'hub/headings', indexedVersion: 'h1' });
    const rows = await store.table('sections').find({ where: { uri }, limit: 10 });
    expect(rows.items.map((row) => row.form)).toEqual(['markdown', 'markdown']);
    expect(diffs).toEqual([]);
    page.text = '# One\nfirst, changed\n# Two\nsecond\n';
    page.version = 'h2';
    await indexer.resource(uri);
    expect(diffs.map((diff) => [diff.changed, diff.removed])).toEqual([[['One'], []]]);
    stop();
    expect(await indexer.resource(uri)).toBeUndefined();
  });
});
