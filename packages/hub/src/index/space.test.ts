/**
 * Embedders as an admin chooses them: instances of one model pooled (and ones that differ kept apart), task prefixes
 * applied from the declaration, the pair checked and set without a restart, and a new document embedder's space built
 * in the background while search keeps the served one, then served and the old one dropped.
 */
import {
  ActorId, ModelCallId, QualifiedName, SystemName, Usd, type ProviderModelDecl, type ResourceUri, type SystemProviderDecl,
} from '@fnloom/core';
import type { EmbeddingInput as AeyeInput } from '@aeye/ai';
import { describe, expect, it } from 'vitest';
import { FixtureCatalog } from '../chat/testing.ts';
import type { ResourceRouter } from '../link/index.ts';
import type { OfferedProvider } from '../models/remote.ts';
import { HybridSearch } from '../store/hybrid.ts';
import { memoryLog, RecordingBus, settle, testStore } from '../testing.ts';
import { EmbedBatcher } from './batch.ts';
import { EmbedderSettings } from './embedder-setting.ts';
import { SystemEmbedders, withPrefix, type HubEmbeds } from './embedders.ts';
import { StoreIndexer } from './indexer.ts';
import { IndexSearch } from './search.ts';
import { Sectioning } from './sectioning.ts';

const q = (name: string) => QualifiedName.parse(name);
const GEMMA = 'embeddinggemma:latest';
const POOLED = q(`ollama/${GEMMA}`);
const ADMIN = ActorId.parse('act_admin');
const PREFIXES = { document: 'title: none | text: ', query: 'task: search result | query: ' };

/** An embedding model as a system declares it. */
function model(id: string, extra: Partial<ProviderModelDecl> = {}): ProviderModelDecl {
  return { id, capabilities: ['embedding'], contextWindow: 2048, pricing: { input: 0, output: 0 }, caching: false, dimensions: 3, ...extra };
}

/** An offered provider of a system (an ollama instance's runtime provider is named after the instance). */
function offered(system: string, name: string, models: ProviderModelDecl[]): OfferedProvider {
  const provider: SystemProviderDecl = { name, description: name, models, runtime: true };
  return { system: SystemName.parse(system), provider, key: `${system}/${name}` };
}

/** What the fake hub AI saw: per call, the provider, the inputs, the purpose. */
interface Seen { provider: string; inputs: string[]; purpose: unknown; priority: unknown }

/** A hub AI whose embeds answer with a vector of the text's length, the number in it, and 1; records each call. */
function fakeAi(seen: Seen[], fail?: (provider: string) => boolean): HubEmbeds {
  return {
    embed: async (input, site, _signal, priority) => {
      const provider = String(input.metadata.provider);
      const inputs = input.inputs.map((i: AeyeInput) => (typeof i === 'string' ? i : 'image'));
      seen.push({ provider, inputs, purpose: 'purpose' in site ? site.purpose : undefined, priority });
      await settle(1);
      if (fail?.(provider) === true) { throw new Error(`${provider} is down`); }
      return { value: inputs.map((text) => [text.length, Number(text.replace(/\D/g, '') || '0'), 1]), call: ModelCallId.parse('mdl_xxxxxxxxxxxxxxxxxxxx'), cost: Usd.parse(0), model: String(input.metadata.model) };
    },
    serves: () => true,
  };
}

function embeddersOver(providers: () => OfferedProvider[], ai: HubEmbeds, choices?: EmbedderSettings, document = POOLED, query = POOLED): SystemEmbedders {
  return new SystemEmbedders({
    offered: { list: () => Promise.resolve(providers()), watch: () => () => undefined }, connections: { onChange: () => () => undefined },
    bus: new RecordingBus(), log: memoryLog().log, document, query, batch: 4, ai: () => ai,
    pool: { concurrency: 1, attempts: 3, backoff: { first: 10, most: 40 } }, ...(choices === undefined ? {} : { choices }),
  });
}

describe('pools of embedding instances', () => {
  it('pools instances of one model with the same build, spreads a batch over them, and applies the declared prefixes', async () => {
    const seen: Seen[] = [];
    const desk = offered('ollama', 'desk', [model(GEMMA, { version: 'sha:1', prefixes: PREFIXES })]);
    const laptop = offered('ollama', 'laptop', [model(GEMMA, { version: 'sha:1', prefixes: PREFIXES })]);
    const embedders = embeddersOver(() => [desk, laptop], fakeAi(seen));
    await embedders.refresh();
    const pooled = embedders.get(POOLED);
    expect(embedders.options()).toMatchObject([{ embedder: POOLED, providers: ['ollama/desk', 'ollama/laptop'], prefixes: PREFIXES, version: 'sha:1' }]);
    expect(embedders.leftOut()).toEqual([]);
    const texts = Array.from({ length: 8 }, (_, i) => `t${i}`);
    const vectors = await pooled?.embed(texts, 'background', 'document');
    // in order, each the vector of the prefixed text
    expect(vectors?.map((v) => v[1])).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(vectors?.[0]?.[0]).toBe(PREFIXES.document.length + 2);
    expect(new Set(seen.map((s) => s.provider))).toEqual(new Set(['ollama/desk', 'ollama/laptop']));
    expect(seen.every((s) => s.inputs.every((t) => t.startsWith(PREFIXES.document)) && s.purpose === 'index')).toBe(true);
    expect(Math.max(...seen.map((s) => s.inputs.length))).toBeLessThanOrEqual(4);
    // a chat message's search is a query: its prefix, purpose `search`, ahead of everything
    seen.length = 0;
    await pooled?.embed(['find me'], 'chat', 'query');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ inputs: [`${PREFIXES.query}find me`], purpose: 'search', priority: 'urgent' });
    expect(embedders.pools()[0]?.members.map((m) => m.provider)).toEqual(['ollama/desk', 'ollama/laptop']);
    embedders.stop();
  });

  it('keeps an instance with another build out of the pool, as its own choice, saying why', async () => {
    const desk = offered('ollama', 'desk', [model(GEMMA, { version: 'sha:1' })]);
    const laptop = offered('ollama', 'laptop', [model(GEMMA, { version: 'sha:2' })]);
    const embedders = embeddersOver(() => [desk, laptop], fakeAi([]));
    await embedders.refresh();
    expect(embedders.options().map((o) => [o.embedder, o.providers])).toEqual([[POOLED, ['ollama/desk']], [`${POOLED}@laptop`, ['ollama/laptop']]]);
    expect(embedders.leftOut()).toMatchObject([{ embedder: POOLED, provider: 'ollama/laptop' }]);
    expect(embedders.leftOut()[0]?.reason).toContain('build (sha:2)');
  });

  it('fails a batch over to the other instance when one is down, each call recorded against the instance that made it', async () => {
    const seen: Seen[] = [];
    const desk = offered('ollama', 'desk', [model(GEMMA)]);
    const laptop = offered('ollama', 'laptop', [model(GEMMA)]);
    const embedders = embeddersOver(() => [desk, laptop], fakeAi(seen, (provider) => provider === 'ollama/desk'));
    await embedders.refresh();
    const vectors = await embedders.get(POOLED)?.embed(['a1', 'a2', 'a3', 'a4', 'a5', 'a6'], 'background', 'document');
    expect(vectors?.map((v) => v[1])).toEqual([1, 2, 3, 4, 5, 6]);
    const status = embedders.pools()[0]?.members;
    const desk1 = status?.find((m) => m.provider === 'ollama/desk');
    expect(desk1).toMatchObject({ done: 0, lastError: 'ollama/desk is down' });
    expect(desk1?.failed).toBeGreaterThan(0);
    expect(desk1?.state).not.toBe('up');
    expect(status?.find((m) => m.provider === 'ollama/laptop')).toMatchObject({ state: 'up', done: 6 });
    embedders.stop();
  });

  it('puts the prefix before text cut to fit, and leaves text alone without one', () => {
    expect(withPrefix('abcdef', { document: 'p: ' }, 'document', 6)).toBe('p: abc');
    expect(withPrefix('abcdef', { document: 'p: ' }, 'query', 4)).toBe('abcd');
    expect(withPrefix('abc', undefined, 'document', 10)).toBe('abc');
  });
});

/** No resources: the index here holds fns and context. */
const NO_RESOURCES: ResourceRouter = {
  roots: () => [], route: () => undefined, refresh: () => Promise.resolve(), stat: () => Promise.resolve(undefined), list: () => Promise.resolve({ items: [] }), changed: () => undefined,
  read: (uri: ResourceUri) => Promise.reject(new Error(`no resource ${uri}`)), text: (uri: ResourceUri) => Promise.reject(new Error(`no resource ${uri}`)),
  sections: (_s, uri: ResourceUri) => Promise.reject(new Error(`no resource ${uri}`)),
};

/** A hub index over a real store with the embedders above, the setting, the indexer and search. */
async function hubIndex(providers: () => OfferedProvider[], seen: Seen[], env: { document: QualifiedName; query: QualifiedName }) {
  const store = await testStore();
  const log = memoryLog().log;
  const bus = new RecordingBus();
  const catalog = new FixtureCatalog();
  const choices: EmbedderSettings = new EmbedderSettings({ store, clock: () => 5, env, embedders: () => embedders, indexer: () => indexer, bus, imageSetting: () => Promise.resolve({ use: 'text' as const }) });
  const embedders = embeddersOver(providers, fakeAi(seen), choices, env.document, env.query);
  const batcher = new EmbedBatcher({ embedders, log, size: 8, wait: 1, poll: 2, concurrency: { chat: 2, 'chat-work': 2, background: 4 } });
  const indexer: StoreIndexer = new StoreIndexer({
    store, bus, log, clock: () => 5, catalog, embedders, batcher, router: NO_RESOURCES, sectioning: new Sectioning({ store, catalog, router: NO_RESOURCES }),
    document: env.document, maxText: 2000, maxCrawl: 10, chunk: 2, retry: { first: 20, most: 80 },
  });
  const search = new IndexSearch({ store, hybrid: new HybridSearch({ vectors: store.vectors, text: store.text }, { FNLOOM_SEARCH_RRF_K: 60, FNLOOM_SEARCH_DEPTH: 50 }), embedders, batcher, log, document: env.document, overfetch: 3, embedWait: 2_000 });
  const stop = indexer.start();
  await embedders.refresh();
  return {
    store, embedders, indexer, search, choices, bus,
    async close() { stop(); await batcher.stop(); embedders.stop(); },
  };
}

describe('choosing the embedder', () => {
  it('tells the admins when search still names the removed embedder system\'s models, and that it is over once others are chosen', async () => {
    const desk = offered('ollama', 'desk', [model(GEMMA, { version: 'sha:1', prefixes: PREFIXES })]);
    // a hub set up before the embedder system was removed: its env pair (or Search meaning) names that system's models
    const index = await hubIndex(() => [desk], [], { document: q('embedder/document'), query: q('embedder/query') });
    await index.choices.announceGone();
    expect(index.bus.of('index.embedders.gone')).toEqual([{ embedders: ['embedder/document', 'embedder/query'] }]);
    expect((await index.choices.view()).meaning).toBe(false);
    // the admin picks Ollama's EmbeddingGemma: the notice is over
    expect(await index.choices.set({ document: POOLED, query: POOLED }, ADMIN)).toMatchObject({ value: { document: POOLED, query: POOLED } });
    expect(index.bus.of('index.embedders.gone').at(-1)).toEqual({ embedders: [] });
    await index.close();
  });

  it('refuses a pair that is not connected or not one space, and says why', async () => {
    const gemma = offered('vectors', 'gemma', [model('document', { space: 'gemma-300m' }), model('query', { space: 'gemma-300m' }), model('other', { dimensions: 5 }), model('pics', { capabilities: ['imageEmbedding'] })]);
    const index = await hubIndex(() => [gemma], [], { document: q('vectors/document'), query: q('vectors/query') });
    expect(await index.choices.set({ document: q('vectors/nope'), query: q('vectors/query') }, ADMIN)).toEqual({ problem: 'vectors/nope is not connected.' });
    expect(await index.choices.set({ document: q('vectors/document'), query: q('vectors/other') }, ADMIN)).toEqual({ problem: 'vectors/document gives 3 numbers and vectors/other 5: they aren\'t one space.' });
    expect(await index.choices.set({ document: q('vectors/pics'), query: q('vectors/pics') }, ADMIN)).toEqual({ problem: 'vectors/pics: It embeds pictures only.' });
    const view = await index.choices.view();
    expect(view).toMatchObject({ value: { document: 'vectors/document', query: 'vectors/query' }, from: 'env', meaning: true });
    expect(view.options.find((o) => o.embedder === 'vectors/pics')?.unavailable).toBe('It embeds pictures only.');
    // the declared space pairs two models
    const set = await index.choices.set({ document: q('vectors/query'), query: q('vectors/document') }, ADMIN);
    expect(set).toMatchObject({ from: 'setting', setBy: ADMIN });
    await index.close();
  });

  it('serves a new pair at once on an empty index, and moves rows stored under an embedder that never connected', async () => {
    const desk = offered('ollama', 'desk', [model(GEMMA, { prefixes: PREFIXES })]);
    const empty = await hubIndex(() => [desk], [], { document: q('vectors/missing'), query: q('vectors/missing') });
    const view = await empty.choices.set({ document: POOLED, query: POOLED }, ADMIN);
    expect(view).toMatchObject({ serving: { document: POOLED }, meaning: true });
    expect('building' in view).toBe(false);
    await empty.close();
    // regression (live run 2026-11-30): rows stored while the env embedder was never connected were left behind, so
    // the new space served nothing; they are built into it like any other change
    const index = await hubIndex(() => [desk], [], { document: q('vectors/missing'), query: q('vectors/missing') });
    await index.indexer.upsert([{ kind: 'fn', key: 'shop/find', text: 'find products 1' }, { kind: 'fn', key: 'shop/list', text: 'list products 2' }]);
    expect(await index.choices.set({ document: POOLED, query: POOLED }, ADMIN)).toMatchObject({ serving: { document: 'vectors/missing' } });
    await expect.poll(() => index.embedders.serving().document, { timeout: 5_000 }).toBe(POOLED);
    await index.indexer.idle();
    expect(await index.indexer.status()).toMatchObject({ items: 2, pending: 0 });
    await index.close();
  });

  it('builds the new space in the background while search keeps the old one, then serves it and drops the old', async () => {
    const seen: Seen[] = [];
    const gemma = offered('vectors', 'gemma', [model('document'), model('query')]);
    const desk = offered('ollama', 'desk', [model(GEMMA, { prefixes: PREFIXES })]);
    const laptop = offered('ollama', 'laptop', [model(GEMMA, { prefixes: PREFIXES })]);
    let pool = [gemma];
    const index = await hubIndex(() => pool, seen, { document: q('vectors/document'), query: q('vectors/document') });
    const items = Array.from({ length: 12 }, (_, i) => ({ kind: 'fn' as const, key: `shop/fn${i}`, text: `fn number ${i}` }));
    await index.indexer.upsert(items);
    expect(await index.indexer.status()).toMatchObject({ items: 12, pending: 0 });
    // the new embedder isn't connected yet: the choice is refused
    expect(await index.choices.set({ document: POOLED, query: POOLED }, ADMIN)).toMatchObject({ problem: `${POOLED} is not connected.` });
    pool = [gemma, desk, laptop];
    await index.embedders.refresh();
    seen.length = 0;
    const set = await index.choices.set({ document: POOLED, query: POOLED }, ADMIN);
    expect(set).toMatchObject({ value: { document: POOLED }, serving: { document: 'vectors/document' } });
    // search reads the served space meanwhile
    expect(index.embedders.serving().document).toBe('vectors/document');
    await expect.poll(async () => (await index.indexer.status()).building === undefined, { timeout: 5_000 }).toBe(true);
    await index.indexer.idle();
    // served now; every item embedded in the new space, by both instances, as documents
    expect(index.embedders.serving()).toEqual({ document: POOLED, query: POOLED });
    expect(await index.indexer.status()).toMatchObject({ items: 12, pending: 0 });
    const built = seen.filter((s) => s.provider.startsWith('ollama/'));
    expect(new Set(built.map((s) => s.provider))).toEqual(new Set(['ollama/desk', 'ollama/laptop']));
    expect(built.every((s) => s.inputs.every((t) => t.startsWith(PREFIXES.document)))).toBe(true);
    expect(await index.store.table('index').count({ embedder: q('vectors/document') })).toBe(0);
    const hits = await index.search.search({ text: 'fn number 7', kinds: ['fn'], limit: 3, match: 'semantic' });
    expect(hits[0]?.similarity).toBeDefined();
    expect(seen.at(-1)).toMatchObject({ inputs: [`${PREFIXES.query}fn number 7`], purpose: 'search' });
    await index.close();
  });

  it('writes to both spaces while a build runs, and drops a build that is given up', async () => {
    const gemma = offered('vectors', 'gemma', [model('document')]);
    const desk = offered('ollama', 'desk', [model(GEMMA)]);
    let broken = false;
    const seen: Seen[] = [];
    const ai = fakeAi(seen, (provider) => broken && provider === 'ollama/desk');
    const store = await testStore();
    const env = { document: q('vectors/document'), query: q('vectors/document') };
    const log = memoryLog().log;
    const catalog = new FixtureCatalog();
    const choices: EmbedderSettings = new EmbedderSettings({ store, clock: () => 5, env, embedders: () => embedders, indexer: () => indexer });
    const embedders = embeddersOver(() => [gemma, desk], ai, choices, env.document, env.query);
    const batcher = new EmbedBatcher({ embedders, log, size: 8, wait: 1, poll: 2, concurrency: { chat: 2, 'chat-work': 2, background: 4 } });
    const indexer: StoreIndexer = new StoreIndexer({
      store, bus: new RecordingBus(), log, clock: () => 5, catalog, embedders, batcher, router: NO_RESOURCES, sectioning: new Sectioning({ store, catalog, router: NO_RESOURCES }),
      document: env.document, maxText: 2000, maxCrawl: 10, chunk: 2, retry: { first: 5_000, most: 10_000 },
    });
    const stop = indexer.start();
    await embedders.refresh();
    await indexer.upsert([{ kind: 'fn', key: 'shop/a', text: 'alpha 1' }]);
    // the new space's instance fails: the build stays open
    broken = true;
    await choices.set({ document: POOLED, query: POOLED }, ADMIN);
    await settle(30);
    expect((await indexer.status()).building).toMatchObject({ space: { document: POOLED }, items: 1, pending: 1 });
    await indexer.upsert([{ kind: 'fn', key: 'shop/b', text: 'beta 2' }], { vectors: 'background' });
    expect(await store.table('index').count({ embedder: POOLED })).toBe(2);
    await indexer.remove('fn', ['shop/a']);
    expect(await store.table('index').count({ embedder: POOLED })).toBe(1);
    // back to the served one: the build is dropped
    await choices.set(env, ADMIN);
    await indexer.idle();
    await expect.poll(() => store.table('index').count({ embedder: POOLED })).toBe(0);
    expect((await indexer.status()).building).toBeUndefined();
    stop();
    await batcher.stop();
    embedders.stop();
  });
});
