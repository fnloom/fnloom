/**
 * The fns module over a real store, catalog and index search (words in FTS5, meaning in sqlite-vec, with a word-count
 * embedder): search with filters and paging, examples kept in step and ranked, facts worked out deeply with cost and
 * time estimates, the chat fn mode gate, the auto classifier, and browser logs rolled by size and quiet.
 */
import {
  ActorId, compositeKey, FnSearchArgs, ModelCallId, nicheOf, QualifiedName, ResourceUri, RunId, SessionId, SystemName, noFnStats, noOutcomes, type FnSearchHit, type Niche,
  type ContextRecord, type FnEffects, type FnMetricsDay, type FnRecord, type IndexedKind, type ModelInfo, type SensitivityFlag, type Session, type SystemStatus,
} from '@fnloom/core';
import { context, fn, g, hub, system, type as typeDecl } from '@fnloom/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openScope } from '../access/index.ts';
import { StoreCatalog } from '../catalog/catalog.ts';
import { CatalogFnViews } from '../contextor/views.ts';
import { Estimator } from '../contextor/tokens.ts';
import { manifestFor, systemRow } from '../catalog/fixtures.ts';
import { HybridSearch } from '../store/hybrid.ts';
import { EmbedBatcher } from '../index/batch.ts';
import { contextText, fnText } from '../index/indexer.ts';
import { contextSectionItems } from '../index/context-sections.ts';
import { IndexSearch } from '../index/search.ts';
import type { Embedder, Embedders, IndexItem, Indexer } from '../index/index.ts';
import { emptyDurations, addDuration } from '../metrics/rollup.ts';
import { RecordingBus, memoryLog, testStore } from '../testing.ts';
import type { HubStore } from '../store/index.ts';
import { CLASSIFIER_INSTRUCTIONS, LlmAutoClassifier } from './auto.ts';
import { ResourceClientLogs, logFileName } from './client-logs.ts';
import { AgentCostEstimator, DeclaredCostEstimator, FreeCostEstimator, HistoryCostEstimator, KindCostEstimator, UnknownCostEstimator } from './costs.ts';
import { catchUp } from './create.ts';
import { StoreFnExamples } from './examples.ts';
import { aboutDuration, StoreFnFacts } from './facts.ts';
import { SessionModeGate } from './gate.ts';
import type { Asker } from './index.ts';
import { nichesDown, StoreFnSearch } from './search.ts';

const DOCUMENT = QualifiedName.parse('vectors/document');
const QUERY = QualifiedName.parse('vectors/query');
const ME = ActorId.parse('act_me');
const q = (name: string) => QualifiedName.parse(name);

/** Three dimensions: how much a text is about invoices, about trips, and a constant. */
function wordVector(text: string): number[] {
  const words = text.toLowerCase().split(/\W+/);
  const count = (...of: string[]) => words.filter((w) => of.includes(w)).length;
  return [count('invoice', 'invoices', 'overdue', 'unpaid'), count('trip', 'trips', 'travel', 'flight'), 0.1];
}

class WordEmbedder implements Embedder {
  readonly maxInput = 1_000;
  readonly dimensions = 3;
  readonly name: QualifiedName;
  constructor(name: QualifiedName) { this.name = name; }
  embed(texts: readonly string[]): Promise<number[][]> { return Promise.resolve(texts.map(wordVector)); }
}

class WordEmbedders implements Embedders {
  readonly #pair = { document: new WordEmbedder(DOCUMENT), query: new WordEmbedder(QUERY) };
  get(name: QualifiedName): Embedder | undefined { return name === DOCUMENT ? this.#pair.document : name === QUERY ? this.#pair.query : undefined; }
  active(): { document: Embedder; query: Embedder } { return this.#pair; }
  images(): undefined { return undefined; }
  onChange(): () => void { return () => undefined; }
}

/** An indexer that writes rows, words and vectors at once (the real one batches through the embedder queue). */
class DirectIndexer implements Pick<Indexer, 'upsert' | 'remove'> {
  readonly #store: HubStore;
  constructor(store: HubStore) { this.#store = store; }
  async upsert(given: readonly IndexItem[]): Promise<void> {
    // a context item with its heading sections, as the real indexer does
    const items = given.flatMap((item) => [item, ...contextSectionItems(item)]);
    for (const item of items) {
      await this.#store.table('index').put({
        embedder: DOCUMENT, kind: item.kind, key: item.key, text: item.text, hash: item.text, vectorHash: item.text, updatedAt: 1,
        ...(item.system === undefined ? {} : { system: item.system }), ...(item.parent === undefined ? {} : { parent: item.parent }),
      });
    }
    await this.#store.text.upsert(items.map((item) => ({ kind: item.kind, key: item.key, text: item.text })));
    await this.#store.vectors.upsert(DOCUMENT, items.map((item) => ({ kind: item.kind, key: item.key, vector: wordVector(item.text) })));
  }
  async remove(kind: IndexedKind, keys: readonly string[]): Promise<void> {
    await this.#store.text.remove(kind, keys);
    await this.#store.vectors.remove(DOCUMENT, kind, keys);
    for (const key of keys) await this.#store.table('index').remove({ embedder: DOCUMENT, kind, key });
  }
}

/** Saved queries of a database instance, a form system, and a read-only notes system with context. */
const Invoice = typeDecl({ description: 'An invoice.', shape: g.obj({ id: g.text(), total: g.num() }), display: { label: 'Invoice' } });
const books = system('books', { description: 'Bookkeeping.' }).with({ types: { Invoice } }).with(({ types }) => ({
  fns: {
    overdue: fn({
      description: 'Invoices that are overdue and unpaid.', args: g.obj({ days: g.num() }), returns: g.list(types.Invoice), tags: ['read'],
      examples: [{ args: { days: 30 }, note: 'a month late' }, { args: { days: 90 }, note: 'a quarter late, unpaid invoices' }, { args: { days: 1 }, note: 'any late invoice at all' }],
    }),
    void_invoice: fn({ description: 'Void an invoice.', args: g.obj({ invoice: types.Invoice }), returns: g.bool() }),
    book_trip: fn({ description: 'Book travel for a trip.', args: g.obj({ to: g.text() }), returns: g.text(), limits: { cost: 0.5 } }),
  },
})).with(({ fns }) => ({ fns: { close_month: fn({ description: 'Close the month: voids unpaid invoices.', args: g.obj({}), returns: g.bool(), deps: { void_invoice: fns.void_invoice } }) } }));
const notes = system('notes', { description: 'Notes.' }).with({
  fns: { read_note: fn({ description: 'Read a travel note about a trip.', args: g.obj({ id: g.text() }), returns: g.text(), tags: ['read'] }) },
  context: { travel: context({ description: 'How trips and travel are planned.', content: 'Plan the flight first.' }) },
});

// every test imports the hub's whole contract into a fresh store: under a full parallel run that can pass the 5 s default
vi.setConfig({ testTimeout: 20_000 });

async function setup(options: { status?: SystemStatus } = {}) {
  const store = await testStore({ dimensions: { [DOCUMENT]: 3 } });
  const bus = new RecordingBus();
  const { log } = memoryLog();
  for (const name of ['books', 'notes']) await store.table('systems').put(systemRow(name, options.status ?? 'connected'));
  const catalog = new StoreCatalog({ store, bus, log, clock: () => 5, describer: { describe: (kind) => Promise.resolve(kind === 'hub/llm' ? { problems: [], description: AGENT_DESCRIPTION } : { problems: ['no kinds'] }) } });
  await catalog.importManifest(await manifestFor(hub));
  // what the SDK's fn builder doesn't set yet: the fn's own effects and its prompt example count
  const booksManifest = await manifestFor(books);
  await catalog.importManifest({
    ...booksManifest,
    fns: booksManifest.fns.map((decl) => (decl.name === 'void_invoice' ? { ...decl, effects: { mode: 'delete' as const } } : decl.name === 'overdue' ? { ...decl, promptExamples: 1 } : decl)),
  });
  await catalog.importManifest(await manifestFor(notes));
  const indexer = new DirectIndexer(store);
  const fns = await catalog.fns({});
  await indexer.upsert([
    ...fns.map((f) => ({ kind: 'fn' as const, key: f.name, text: fnText(f.name, f.decl), system: f.system })),
    ...(await catalog.entries('context')).map((c) => ({ kind: 'context' as const, key: c.name, text: contextText(c.name, c.decl), system: c.system })),
  ]);
  const embedders = new WordEmbedders();
  const batcher = new EmbedBatcher({ embedders, log, size: 8, wait: 1, poll: 2, concurrency: { chat: 1, 'chat-work': 1, background: 1 } });
  stops.push(() => batcher.stop());
  const hybrid = new HybridSearch({ vectors: store.vectors, text: store.text }, { FNLOOM_SEARCH_RRF_K: 60, FNLOOM_SEARCH_DEPTH: 4 });
  const index = new IndexSearch({ store, hybrid, embedders, batcher, log, document: DOCUMENT, overfetch: 3, embedWait: 1_000 });
  const days: FnMetricsDay[] = [];
  const facts = new StoreFnFacts({
    store: () => store, catalog: () => catalog, metrics: () => ({ days: () => Promise.resolve(days) }), clock: () => 7,
    estimators: [new FreeCostEstimator(), new HistoryCostEstimator(), new AgentCostEstimator({ models: () => Promise.resolve(MODELS), defaultModel: () => Promise.resolve('cheap'), tokens: (model) => Promise.resolve(new Estimator(model, LIMITS, 1)) }), new DeclaredCostEstimator(), new UnknownCostEstimator()],
    tuning: { FNLOOM_FN_FACTS_DEPTH: 8, FNLOOM_FN_LONG_RUNNING: 60_000, FNLOOM_FN_HISTORY_DAYS: 30 },
  });
  await facts.refresh(fns, []);
  const examples = new StoreFnExamples({ store: () => store, catalog: () => catalog, indexer: () => indexer, search: () => index, clock: () => 9, tuning: { FNLOOM_FN_EXAMPLES_PAGE: 2, FNLOOM_FN_SEARCH_CANDIDATES: 100 } });
  await examples.sync(fns, []);
  const owners = new Map<string, ActorId>();
  const views = new CatalogFnViews(catalog);
  const search = new StoreFnSearch({
    store: () => store, catalog: () => catalog, search: () => index,
    views: () => views,
    access: () => ({ sharing: (target) => Promise.resolve({ owner: (target.kind === 'fn' ? owners.get(target.fn) : undefined) ?? ActorId.parse('act_hub'), visibility: target.kind === 'fn' && owners.has(target.fn) ? 'private' : 'public', with: [] }) }),
    tuning: { FNLOOM_FN_SEARCH_LIMIT: 20, FNLOOM_FN_SEARCH_CANDIDATES: 100, FNLOOM_FN_SEARCH_NICHE_WEIGHT: 0.5 },
  });
  const asker: Asker = { actor: ME, access: openScope(ME) };
  return { store, catalog, indexer, index, facts, examples, search, asker, days, owners };
}

/** How the hub's `llm` kind describes an agent here (its own system is the hub). */
const AGENT_DESCRIPTION = { args: { name: 'any' }, returns: { name: 'text' }, deps: [], operations: { cancel: true, pause: false, undo: false, background: false }, examples: [{ args: {} }] };

/** The test model's limits. */
const LIMITS = { contextWindow: 32_000, maxOutputTokens: 4_000, reasoningTokens: 0, charsPerToken: 4 };
const MODELS: ModelInfo[] = [{ id: 'cheap', provider: 'openrouter', name: 'Cheap', pricing: { input: 1, output: 2 }, capabilities: ['chat'] }];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

describe('fns search in the hub database', () => {
  it('ranks by words and meaning, filters by system, kind, mode, types and name, and pages', async () => {
    const { search, asker } = await setup();
    const found = await search.search({ text: 'unpaid overdue invoices', items: ['fn'], systems: [SystemName.parse('books')] }, asker);
    expect(found.items[0]?.name).toBe('books/overdue');
    expect(found.items[0]).toMatchObject({ item: 'fn', kind: 'native', mode: 'read', available: true });
    expect(found.items[0]?.signature).toContain('books/overdue(');
    // each index's own score and place come with the hit: the fused rank, the words' BM25 score, the similarity
    const top = found.items[0];
    expect(top?.scores?.combined).toBe(top?.rank);
    if (top?.matched !== 'meaning') expect([typeof top?.scores?.words?.position, typeof top?.scores?.words?.score]).toEqual(['number', 'number']);
    if (top?.similarity !== undefined) expect(top.scores?.meaning?.similarity).toBe(top.similarity);
    // by meaning alone, still within the filter
    const semantic = await search.search({ text: 'travel', match: 'semantic', systems: [SystemName.parse('notes')] }, asker);
    expect(semantic.items.map((h) => h.name).sort()).toEqual(['notes/read_note', 'notes/travel']);
    // modes: deletes are the void and, deeply, closing the month
    const deletes = await search.search({ modes: ['delete'], systems: [SystemName.parse('books')] }, asker);
    expect(deletes.items.map((h) => h.name)).toEqual(['books/close_month', 'books/void_invoice']);
    // a hub fn that removes something from the registry (its declared effects) is a delete too
    expect((await search.search({ modes: ['delete'], systems: [SystemName.parse('hub')], limit: 100 }, asker)).items.map((h) => h.name)).toContain('hub/resource_delete');
    // types: what writes invoices, and what reads them
    expect((await search.search({ types: { writes: [q('books/Invoice')] } }, asker)).items.map((h) => h.name)).toEqual(['books/close_month', 'books/void_invoice']);
    expect((await search.search({ types: { reads: [q('books/Invoice')] } }, asker)).items.map((h) => h.name)).toEqual(['books/overdue']);
    // paging by name
    const first = await search.search({ systems: [SystemName.parse('books')], items: ['fn'], limit: 2 }, asker);
    expect(first.items.map((h) => h.name)).toEqual(['books/book_trip', 'books/close_month']);
    expect(first.next).toBe(2);
    const second = await search.search({ systems: [SystemName.parse('books')], items: ['fn'], limit: 2, offset: 2 }, asker);
    expect(second.items.map((h) => h.name)).toEqual(['books/overdue', 'books/void_invoice']);
    expect(second.next).toBeUndefined();
    // names: exactly the fns asked for, whatever ranks above them
    expect((await search.search({ names: [q('books/void_invoice'), q('notes/read_note')], items: ['fn'] }, asker)).items.map((h) => h.name)).toEqual(['books/void_invoice', 'notes/read_note']);
    expect((await search.search({ names: [q('books/overdue')], text: 'travel notes' }, asker)).items.map((h) => h.name)).toEqual(['books/overdue']);
  });

  it('takes a type by its name, in the tools\' spelling, or bare (a type named by a table\'s name was once refused)', async () => {
    const { search, asker } = await setup();
    const names = async (types: { reads?: string[]; writes?: string[] }, systems?: string[]) =>
      (await search.search({ types, ...(systems === undefined ? {} : { systems: systems.map((s) => SystemName.parse(s)) }) }, asker)).items.map((h) => h.name);
    expect(await names({ writes: ['books__Invoice'] })).toEqual(['books/close_month', 'books/void_invoice']);
    // a bare name matches every type ending in it (a table's name, a type's local name), within the asked systems
    expect(await names({ reads: ['Invoice'] })).toEqual(['books/overdue']);
    expect(await names({ reads: ['Invoice'] }, ['notes'])).toEqual([]);
    // a name no type has finds nothing rather than everything
    expect(await names({ reads: ['nothing_like_it'] })).toEqual([]);
    // the model's own call shape is accepted as it is sent
    expect(FnSearchArgs.safeParse({ text: 'total amount between two dates', systems: ['books'], types: { reads: ['Invoice'] }, modes: ['read'], available: true, order: 'rank', offset: 0, limit: 10 }).success).toBe(true);
  });

  it('keeps to what the asker may see and use, and to whose fns they are', async () => {
    const { search, asker, owners } = await setup();
    const hidden: Asker = { actor: ME, access: { ...openScope(ME), seesFn: (f) => f.name !== 'books/overdue' } };
    expect((await search.search({ text: 'overdue invoices', items: ['fn'] }, hidden)).items.map((h) => h.name)).not.toContain('books/overdue');
    owners.set('books/overdue', ME);
    expect((await search.search({ visibility: 'mine' }, asker)).items.map((h) => h.name)).toEqual(['books/overdue']);
    expect((await search.search({ visibility: 'public', systems: [SystemName.parse('notes')] }, asker)).items.map((h) => h.name)).toEqual(['notes/read_note']);
  });

  it('leaves out fns that can\'t be used now unless asked for them', async () => {
    const { search, asker } = await setup({ status: 'disconnected' });
    expect((await search.search({ systems: [SystemName.parse('books')], items: ['fn'] }, asker)).items).toEqual([]);
    const all = await search.search({ systems: [SystemName.parse('books')], items: ['fn'], available: false }, asker);
    // each marked with what blocks it, in the hub's words (regression: "You there?", where held fns were dropped silently)
    expect(all.items.length).toBeGreaterThan(0);
    for (const hit of all.items) expect(hit).toMatchObject({ available: false, blocked: { code: 'system-disconnected', reason: 'books is not connected', system: 'books' } });
  });

  it('marks a fn the person must connect an account for, rather than dropping it', async () => {
    const { search } = await setup();
    const unlinked: Asker = { actor: ME, access: { ...openScope(ME), mayUse: (f) => f.name !== 'books/overdue' } };
    expect((await search.search({ names: [q('books/overdue')], items: ['fn'] }, unlinked)).items).toEqual([]);
    expect((await search.search({ names: [q('books/overdue')], items: ['fn'], available: false }, unlinked)).items).toMatchObject([{
      name: 'books/overdue', available: false, blocked: { code: 'connect-account', reason: 'connect your account to use this fn', system: 'books' },
    }]);
  });

  it('searches context by its heading sections too, with the context list filters as SQL, and says which index found each hit', async () => {
    const { store, catalog, indexer, search, asker } = await setup();
    const travel = await catalog.context(q('notes/travel'));
    if (travel === undefined) throw new Error('no travel context');
    // a long guide whose expenses section sits past its own opening; tagged, so a list filter can find it
    const expenses: ContextRecord = {
      ...travel, name: q('notes/expenses'), decl: { ...travel.decl, name: 'expenses', description: 'Claiming money back.', tags: ['money'], content: 'Read this first.\n\n# Claims\nFile them monthly.\n\n## Receipts\nKeep every unpaid invoice from the trip.\n' },
    };
    await store.table('context').put(expenses);
    await indexer.upsert([{ kind: 'context', key: expenses.name, text: contextText(expenses.name, expenses.decl), system: expenses.system }]);
    const hits = await search.search({ text: 'receipts', items: ['context'] }, asker);
    expect(hits.items[0]).toMatchObject({ name: 'notes/expenses', section: { title: 'Receipts', path: ['Claims', 'Receipts'] } });
    // found by its words and, with an embedder up, by its meaning: one hit per item, at its best
    const both = await search.search({ text: 'unpaid invoice trip', items: ['context'] }, asker);
    expect(both.items.filter((h) => h.name === 'notes/expenses')).toHaveLength(1);
    expect(both.items.every((h) => h.matched !== undefined)).toBe(true);
    const anySimilarity: unknown = expect.any(Number);
    expect(both.items.find((h) => h.name === 'notes/expenses')).toMatchObject({ matched: 'both', similarity: anySimilarity });
    // by meaning alone: matched by meaning
    expect((await search.search({ text: 'invoices', items: ['context'], match: 'semantic' }, asker)).items[0]).toMatchObject({ matched: 'meaning' });
    // the context list's filters run in the database, in the same search; they leave fns out
    const sql = vi.spyOn(store.lists, 'find');
    const money = await search.search({ text: 'trip', filters: [{ field: 'tags', op: 'is', value: 'money' }] }, asker);
    expect(money.items.map((h) => h.name)).toEqual(['notes/expenses']);
    expect(sql).toHaveBeenCalledWith(expect.objectContaining({ table: 'context', filters: [{ field: 'tags', op: 'is', value: 'money' }] }));
    expect((await search.search({ text: 'trip', filters: [{ field: 'origin', op: 'is', value: 'memory' }] }, asker)).items).toEqual([]);
    // an item switched off is a hit only when asked for (the context page asks)
    await store.table('context').put({ ...expenses, status: 'hidden' });
    expect((await search.search({ text: 'receipts', items: ['context'] }, asker)).items.map((h) => h.name)).not.toContain('notes/expenses');
    expect((await search.search({ text: 'receipts', items: ['context'], off: true }, asker)).items.map((h) => h.name)).toContain('notes/expenses');
  });

  it('never shows another person\'s memory to a search (regression: the search checked sharing but not the memory\'s scope)', async () => {
    const { store, catalog, indexer, search, asker } = await setup();
    const travel = await catalog.context(q('notes/travel'));
    if (travel === undefined) throw new Error('no travel context');
    const theirs: ContextRecord = {
      ...travel, name: q('hub/memory-theirs'), system: SystemName.parse('hub'), decl: { ...travel.decl, name: 'memory-theirs', description: 'Their secret trip plans.' },
      origin: { type: 'memory', scope: { to: 'user', user: ActorId.parse('act_them') }, author: ActorId.parse('act_them') },
    };
    await store.table('context').put(theirs);
    await indexer.upsert([{ kind: 'context', key: theirs.name, text: contextText(theirs.name, theirs.decl), system: theirs.system }]);
    expect((await search.search({ text: 'secret trip plans', items: ['context'] }, asker)).items.map((h) => h.name)).not.toContain('hub/memory-theirs');
    expect((await search.search({ text: 'secret trip plans', items: ['context'] }, { actor: ActorId.parse('act_them'), access: openScope(ActorId.parse('act_them')) })).items.map((h) => h.name)).toContain('hub/memory-theirs');
  });

  it('keeps to the memory scopes asked for (hub/ctx_search\'s scopes), which leave fns and other context out', async () => {
    const { store, catalog, indexer, search, asker } = await setup();
    const travel = await catalog.context(q('notes/travel'));
    if (travel === undefined) throw new Error('no travel context');
    const ours: ContextRecord = {
      ...travel, name: q('hub/memory-ours'), system: SystemName.parse('hub'), decl: { ...travel.decl, name: 'memory-ours', description: 'Everyone likes trips to the sea.' },
      origin: { type: 'memory', scope: { to: 'everyone' }, author: asker.actor },
    };
    await store.table('context').put(ours);
    await indexer.upsert([{ kind: 'context', key: ours.name, text: contextText(ours.name, ours.decl), system: ours.system }]);
    const everyone = await search.search({ text: 'trips', scopes: ['everyone'] }, asker);
    expect(everyone.items.map((h) => h.name)).toEqual(['hub/memory-ours']);
    expect((await search.search({ text: 'trips', scopes: ['user'] }, asker)).items).toEqual([]);
  });

  // ordinary requests found authoring guides, API listings and admin fns before the fns they needed
  it('ranks developer, admin and reference material below the rest unless the search names its niche', async () => {
    const { store, catalog, indexer, search, asker } = await setup();
    const travel = await catalog.context(q('notes/travel'));
    if (travel === undefined) throw new Error('no travel context');
    // a developer guide that matches the words better than the ordinary guide does
    const authoring: ContextRecord = {
      ...travel, name: q('notes/authoring.trips'), decl: { ...travel.decl, name: 'authoring.trips', description: 'Writing a trips system: trip and travel fns.', content: 'Trips, travel, trip.', niche: 'developer' },
    };
    await store.table('context').put(authoring);
    await indexer.upsert([{ kind: 'context', key: authoring.name, text: contextText(authoring.name, authoring.decl), system: authoring.system }]);
    const plain = await search.search({ text: 'trip travel', items: ['context'], systems: [SystemName.parse('notes')], match: 'text' }, asker);
    expect(plain.items.map((h) => h.name)).toEqual(['notes/travel', 'notes/authoring.trips']);
    expect(plain.items[1]).toMatchObject({ niche: 'developer' });
    // ranks stay the place in the order, best first
    expect((plain.items[0]?.rank ?? 0) > (plain.items[1]?.rank ?? 0)).toBe(true);
    const asked = await search.search({ text: 'trip travel', items: ['context'], systems: [SystemName.parse('notes')], match: 'text', niches: ['developer'] }, asker);
    expect(asked.items.map((h) => h.name)).toEqual(['notes/authoring.trips', 'notes/travel']);
    // a fn tagged admin is admin material; the API listings the catalog writes are reference material
    expect((await search.search({ names: [q('hub/budgets_list')] }, asker)).items[0]).toMatchObject({ niche: 'admin' });
    expect((await search.search({ names: [q('hub/api')], items: ['context'] }, asker)).items[0]).toMatchObject({ niche: 'reference' });
    expect((await search.search({ names: [q('books/overdue')] }, asker)).items[0]?.niche).toBeUndefined();
  });

  // the model's searches for web research found web/fetch_raw, which it can never load
  it('never gives a model a fn whose visibility leaves the model out; people still find it', async () => {
    const { store, catalog, search, asker } = await setup();
    const trip = await catalog.fn(q('books/book_trip'));
    if (trip === undefined) throw new Error('no book_trip');
    await store.table('fns').put({ ...trip, decl: { ...trip.decl, visibility: 'none' } });
    const query = { text: 'book travel for a trip', items: ['fn' as const] };
    expect((await search.search(query, asker)).items.map((h) => h.name)).toContain('books/book_trip');
    expect((await search.search(query, { ...asker, forModel: true })).items.map((h) => h.name)).not.toContain('books/book_trip');
  });

  it('moves niche hits down by the weight, keeping ties in order, and reads an admin tag as the admin niche', () => {
    const at = (name: string, rank: number, niche?: Niche): FnSearchHit => ({
      item: 'fn', name: q(name), system: SystemName.parse('a'), description: name, rank, available: true, ...(niche === undefined ? {} : { niche }),
    });
    const hits = [at('a/dev', 1, 'developer'), at('a/one', 0.9), at('a/admin', 0.8, 'admin'), at('a/two', 0.45)];
    expect(nichesDown(hits, {}, 0.5).map((h) => [h.name, h.rank])).toEqual([['a/one', 0.9], ['a/dev', 0.5], ['a/two', 0.45], ['a/admin', 0.4]]);
    expect(nichesDown(hits, { niches: ['developer'] }, 0.5).map((h) => h.name)).toEqual(['a/dev', 'a/one', 'a/two', 'a/admin']);
    expect(nichesDown(hits, {}, 1).map((h) => h.name)).toEqual(['a/dev', 'a/one', 'a/admin', 'a/two']);
    // a weighted hit's scores say the weight beside the fused rank it had; one not weighted is left as it was
    const scored = (name: string, rank: number, niche?: Niche): FnSearchHit => ({ ...at(name, rank, niche), scores: { combined: rank } });
    const weighted = nichesDown([scored('a/dev', 1, 'developer'), scored('a/one', 0.9)], {}, 0.5);
    expect(weighted.find((h) => h.name === 'a/dev')).toMatchObject({ rank: 0.5, scores: { combined: 1, nicheWeight: 0.5 } });
    expect(weighted.find((h) => h.name === 'a/one')?.scores).toEqual({ combined: 0.9 });
    expect(nicheOf({ tags: ['admin'] })).toBe('admin');
    expect(nicheOf({ tags: ['admin'], niche: 'reference' })).toBe('reference');
    expect(nicheOf({ tags: ['read'] })).toBeUndefined();
  });

  it('ranks inside the database: a `within` list reaches the vector and text indexes', async () => {
    const { store } = await setup();
    const near = await store.vectors.nearest(DOCUMENT, [1, 0, 0.1], 5, { kinds: ['fn'], within: [{ kind: 'fn', key: 'books/void_invoice' }, { kind: 'fn', key: 'notes/read_note' }] });
    expect(near.map((h) => h.key)).toEqual(['books/void_invoice', 'notes/read_note']);
    const words = await store.text.search({ text: 'invoice', kinds: ['fn'], limit: 5, within: [{ kind: 'fn', key: 'books/close_month' }] });
    expect(words.map((h) => h.key)).toEqual(['books/close_month']);
    expect(compositeKey('fn', 'x')).toContain('fn');
  });
});

describe('fn examples', () => {
  it('keeps declared examples in their own table, pages them, ranks them by a query, and picks some for the prompt', async () => {
    const { examples, asker, catalog, store, indexer, index } = await setup();
    const page = await examples.page({ fn: q('books/overdue'), limit: 2 }, asker);
    expect(page).toMatchObject({ total: 3, next: 2 });
    expect(page.items.map((e) => e.args)).toEqual([{ days: 30 }, { days: 90 }]);
    const ranked = await examples.page({ fn: q('books/overdue'), query: 'quarter' }, asker);
    expect(ranked.items[0]?.note).toBe('a quarter late, unpaid invoices');
    // past the candidate cap the database ranks every example and only this fn's are kept
    const capped = new StoreFnExamples({ store: () => store, catalog: () => catalog, indexer: () => indexer, search: () => index, clock: () => 9, tuning: { FNLOOM_FN_EXAMPLES_PAGE: 2, FNLOOM_FN_SEARCH_CANDIDATES: 1 } });
    expect((await capped.page({ fn: q('books/overdue'), query: 'quarter' }, asker)).items[0]?.note).toBe('a quarter late, unpaid invoices');
    const overdue = await catalog.fn(q('books/overdue'));
    if (overdue === undefined) throw new Error('no fn');
    expect(await examples.forPrompt(overdue, 'any invoice at all', 1)).toEqual([{ args: { days: 1 }, note: 'any late invoice at all' }]);
    // an example an admin switched off (by the name the system page lists it by) stays out of the prompt
    await store.table('itemSwitches').put({ system: overdue.system, section: 'examples', name: 'books/overdue #1', by: ActorId.parse('act_admin'), at: 1 });
    expect((await examples.forPrompt(overdue, '', 3)).map((e) => e.args)).toEqual([{ days: 90 }, { days: 1 }]);
    await store.table('itemSwitches').remove({ system: overdue.system, section: 'examples', name: 'books/overdue #1' });
    // a changed declaration replaces what changed; a removed fn takes its examples with it
    await examples.sync([{ ...overdue, decl: { ...overdue.decl, examples: [{ args: { days: 30 }, note: 'a month late' }] } }], []);
    expect((await examples.page({ fn: q('books/overdue') }, asker)).total).toBe(1);
    await examples.sync([], [q('books/overdue')]);
    expect(await store.table('fnExamples').count({ fn: q('books/overdue') })).toBe(0);
    await expect(examples.page({ fn: q('books/nope') }, asker)).rejects.toThrow('no fn');
  });

  it('lets a system add, replace and remove examples of its own fns while running, leaving the declared ones (build 6)', async () => {
    const { examples, asker, store } = await setup();
    const books = SystemName.parse('books');
    expect(await examples.patch(books, { fn: 'overdue', upsert: [{ key: 'q1', args: { days: 7 }, note: 'a week late' }], remove: [] })).toEqual({ added: 1, removed: 0 });
    expect((await examples.page({ fn: q('books/overdue') }, asker)).total).toBe(4);
    const first = (await store.table('fnExamples').find({ where: { fn: q('books/overdue'), source: 'runtime' }, limit: 5 })).items;
    expect(await examples.patch(books, { fn: 'overdue', upsert: [{ key: 'q1', args: { days: 14 }, note: 'two weeks late' }], remove: [] })).toEqual({ added: 0, removed: 0 });
    const replaced = (await store.table('fnExamples').find({ where: { fn: q('books/overdue'), source: 'runtime' }, limit: 5 })).items;
    expect(replaced.map((row) => [row.id, row.args])).toEqual([[first[0]?.id, { days: 14 }]]);
    expect(await examples.patch(books, { fn: 'overdue', upsert: [], remove: ['q1'] })).toEqual({ added: 0, removed: 1 });
    expect((await examples.page({ fn: q('books/overdue') }, asker)).total).toBe(3);
    await expect(examples.patch(SystemName.parse('other'), { fn: 'overdue', upsert: [], remove: [] })).rejects.toThrow(/has no fn/);
  }, 20_000);

  it('catches up on a fn whose facts are stored but whose declared examples never were (stored before the examples table)', async () => {
    const { examples, facts, asker, store } = await setup();
    const stored = (await store.table('fnExamples').find({ where: { fn: q('books/overdue') }, limit: 10 })).items;
    for (const row of stored) await store.table('fnExamples').remove(row.id);
    expect(await store.table('fnFacts').get(q('books/overdue'))).toBeDefined();
    // only it: every other fn with declared examples has them, and a fn that declares none has nothing to store
    expect(await catchUp({ store }, { examples, facts })).toBe(1);
    expect((await examples.page({ fn: q('books/overdue') }, asker)).items.map((e) => e.args)).toEqual([{ days: 30 }, { days: 90 }]);
    expect(await catchUp({ store }, { examples, facts })).toBe(0);
  });
});

describe('fn facts', () => {
  it('works out mode, types and freedom deeply, costs from history, payload or declaration, and run times', async () => {
    const { facts, days } = await setup();
    const close = await facts.facts(q('books/close_month'));
    expect(close).toMatchObject({ mode: 'delete', writes: ['books/Invoice'], uses: ['books/void_invoice'], free: true, cost: { basis: 'free', typical: 0 }, longRunning: false });
    expect((await facts.facts(q('books/overdue'))).reads).toEqual(['books/Invoice']);
    expect((await facts.facts(q('books/book_trip'))).cost).toEqual({ min: 0.5, typical: 0.5, max: 0.5, basis: 'payload', runs: 0 });
    // the hub's chat agent spends on its model: priced from its instructions and the call's args
    const agent = await facts.facts(q('hub/chat'), { question: 'x'.repeat(4_000) });
    expect(agent.free).toBe(false);
    expect(agent.cost.basis).toBe('payload');
    expect(agent.cost.min).toBeGreaterThan(0.001);
    expect(agent.cost.max).toBeGreaterThan(agent.cost.typical);
    // with history: the day's averages bound it, and slow runs make it long-running with a notice
    let ran = emptyDurations();
    for (const ms of [200_000, 200_000, 250_000]) ran = addDuration(ran, ms);
    const day = (cost: number, runs: number): FnMetricsDay => ({
      fn: q('books/book_trip'), system: SystemName.parse('books'), day: '2026-11-09', outcomes: { ...noOutcomes(), done: runs }, queued: emptyDurations(), approval: emptyDurations(), ran,
      cost, tokens: 0, retries: 0, modelCalls: 0, updatedAt: 1,
    });
    days.push(day(2, 2), day(3, 1));
    const trip = await facts.facts(q('books/book_trip'));
    expect(trip.cost).toEqual({ min: 1, typical: 5 / 3, max: 3, basis: 'history', runs: 3 });
    expect(trip.longRunning).toBe(true);
    expect(trip.notice).toBe(`books/book_trip usually takes ${aboutDuration(trip.times?.typical ?? 0)}.`);
    expect(aboutDuration(185_000)).toBe('about 3 minutes');
    // the same warning, without the cost estimate, for the fn lines the model reads
    expect(await facts.notices([q('books/book_trip')])).toEqual(new Map([[q('books/book_trip'), trip.notice]]));
    days.length = 0;
    expect(await facts.notices([q('books/book_trip')])).toEqual(new Map());
  });

  it('works out again the facts of the fns that use a changed fn', async () => {
    const { facts, catalog, store } = await setup();
    expect(await store.table('fnUses').count({ uses: q('books/void_invoice') })).toBe(1);
    // void_invoice no longer declares that it deletes: close_month, which uses it, now only writes
    await catalog.importManifest(await manifestFor(books));
    const voided = await catalog.fn(q('books/void_invoice'));
    if (voided === undefined) throw new Error('no fn');
    await facts.refresh([voided], []);
    expect((await facts.modes([q('books/close_month')])).get(q('books/close_month'))).toBe('write');
  });

  // fetching and keeping a page is a read side effect
  it('keeps a fn that declares what it keeps of what it reads a read, with the creation still listed', async () => {
    const { facts, catalog, search, asker, store } = await setup();
    const keeps: FnEffects = { mode: 'read', keeps: ['resources'] };
    const page = g.obj({ url: g.text() });
    const pages = system('pages', { description: 'Web pages.' }).with({
      fns: {
        // web/read's shape: reads a page and keeps it as a hub resource
        read_page: fn({ description: 'Read a web page and keep it.', args: page, returns: g.text(), deps: { importResource: hub.fns.resource_import }, effects: keeps, tags: ['read'] }),
        // the same without saying it keeps what it reads: the import makes it a write, as before
        fetch_page: fn({ description: 'Fetch a web page into the hub.', args: page, returns: g.text(), deps: { importResource: hub.fns.resource_import }, effects: { mode: 'read' } }),
        // keeping resources excuses only their creation: removing one is still a delete
        tidy_pages: fn({ description: 'Read a page, keep it, and remove an old one.', args: page, returns: g.text(), deps: { importResource: hub.fns.resource_import, remove: hub.fns.resource_delete }, effects: keeps }),
      },
    });
    await store.table('systems').put(systemRow('pages', 'connected'));
    await catalog.importManifest(await manifestFor(pages));
    const fns = (await catalog.fns({})).filter((f) => f.system === 'pages');
    await facts.refresh(fns, []);
    const read = await facts.facts(q('pages/read_page'));
    expect(read).toMatchObject({ mode: 'read', uses: ['hub/resource_import'], registry: [{ thing: 'resources', action: 'create' }] });
    expect((await facts.facts(q('pages/fetch_page'))).mode).toBe('write');
    expect((await facts.facts(q('pages/tidy_pages'))).mode).toBe('delete');
    // read-only searches find it, and a read-only chat runs it
    const reads = await search.search({ modes: ['read'], systems: [SystemName.parse('pages')] }, asker);
    expect(reads.items.map((hit) => hit.name)).toEqual(['pages/read_page']);
    const gate = new SessionModeGate(() => facts, () => ({ classify: () => Promise.resolve({ allow: false, reason: 'no' }) }));
    const fnOf = async (name: string) => { const f = await catalog.fn(q(name)); if (f === undefined) throw new Error(name); return f; };
    const session: Session = { id: SessionId.parse('ses_1'), title: '', owner: ME, agent: q('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0, archived: false, fnMode: 'read' };
    expect((await gate.check({ session, fn: await fnOf('pages/read_page'), args: {}, run: RunId.parse('run_1'), flags: [] })).effect).toBe('pass');
    expect((await gate.check({ session, fn: await fnOf('pages/fetch_page'), args: {}, run: RunId.parse('run_1'), flags: [] })).effect).toBe('refuse');
  });
});

describe('chat fn mode', () => {
  const session = (fnMode?: Session['fnMode']): Session => ({
    id: SessionId.parse('ses_1'), title: '', owner: ME, agent: q('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [],
    createdAt: 0, updatedAt: 0, archived: false, ...(fnMode === undefined ? {} : { fnMode }),
  });
  const RUN = RunId.parse('run_1');

  it('passes, refuses or asks the classifier by the chat\'s mode and the fn\'s', async () => {
    const { facts, catalog } = await setup();
    const asked: string[] = [];
    const gate = new SessionModeGate(() => facts, () => ({ classify: (input) => { asked.push(input.fn.name); return Promise.resolve({ allow: input.fn.name === 'books/book_trip', reason: 'because' }); } }));
    const fnOf = async (name: string) => { const f = await catalog.fn(q(name)); if (f === undefined) throw new Error(name); return f; };
    const check = async (mode: Session['fnMode'], name: string) => (await gate.check({ session: session(mode), fn: await fnOf(name), args: {}, run: RUN, flags: [] })).effect;
    expect(await check(undefined, 'books/void_invoice')).toBe('pass');
    expect(await check('none', 'books/overdue')).toBe('refuse');
    expect(await check('read', 'books/overdue')).toBe('pass');
    expect(await check('read', 'books/book_trip')).toBe('refuse');
    expect(await check('write', 'books/book_trip')).toBe('pass');
    expect(await check('write', 'books/close_month')).toBe('refuse');
    expect(await check('delete', 'books/close_month')).toBe('pass');
    expect(await check('auto', 'books/overdue')).toBe('pass');
    expect(await check('auto', 'books/book_trip')).toBe('allow');
    expect(await check('auto', 'books/void_invoice')).toBe('ask');
    expect(asked).toEqual(['books/book_trip', 'books/void_invoice']);
  });

  it('asks the classifier model, and lets the person decide without one or when it fails', async () => {
    const { store, catalog } = await setup();
    const { log } = memoryLog();
    const answers: string[] = [];
    const sent: string[] = [];
    const formats: unknown[] = [];
    const classifier = new LlmAutoClassifier({
      store: () => store, clock: () => 3, log, tuning: { FNLOOM_AUTO_CLASSIFIER_WAIT: 5_000 },
      llm: () => ({
        chat: (input) => {
          sent.push(JSON.stringify(input.request.messages));
          formats.push(input.request.responseFormat);
          const value = answers.shift();
          return value === undefined ? Promise.reject(new Error('down')) : Promise.resolve({ value, call: ModelCallId.parse('mdl_1'), cost: 0, model: 'cheap' });
        },
      }),
    });
    const trip = await catalog.fn(q('books/book_trip'));
    if (trip === undefined) throw new Error('no fn');
    const input = { session: session('auto'), fn: trip, mode: 'write' as const, args: { to: 'Oslo' }, run: RUN };
    expect((await classifier.classify(input)).allow).toBe(false);
    // a model that can't answer is refused when it is set, saying why (Phase 1 item 5: "jev" did nothing)
    await expect(classifier.set({ model: { model: { model: '~typesafe/jev-latest' } }, messages: 2 }, ME)).rejects.toThrow(/can't decide for auto mode: down/);
    expect((await classifier.setting()).value.model).toBeUndefined();
    answers.push('{"allow": false, "reason": "Not asked."}');
    await classifier.set({ model: { model: { model: 'cheap' } }, messages: 2 }, ME);
    expect((await classifier.setting()).value.model).toEqual({ model: { model: 'cheap' } });
    answers.push('{"allow": true, "reason": "You asked to book it."}');
    expect(await classifier.classify(input)).toEqual({ allow: true, reason: 'You asked to book it.' });
    // the verdict is asked for as structured output, so no JSON is scraped out of free text
    expect(formats.at(-1)).toMatchObject({ strict: true, schema: { type: 'object', required: ['allow', 'reason'] } });
    expect(sent.at(-1)).toContain('books/book_trip (write)');
    expect(sent.at(-1)).toContain('Oslo');
    // the sensitive files a call touches are in its question, one line each, and the instructions say when a secret is
    // used (go ahead) or shown (ask)
    answers.push('{"allow": true, "reason": "It hands the token to GitHub without showing it."}');
    const env: SensitivityFlag = { path: '.env', kind: 'env', rule: 'env-files', access: 'read', action: 'ask', why: 'Env files hold keys and passwords.', certain: true };
    expect((await classifier.classify({ ...input, args: { command: 'gh secret set API_TOKEN < .env' }, flags: [env] })).allow).toBe(true);
    expect(sent.at(-1)).toContain('Sensitive files:\\n- Reads .env (env: Env files hold keys and passwords.)');
    expect(CLASSIFIER_INSTRUCTIONS).toContain('gh secret set API_TOKEN < .env');
    expect(CLASSIFIER_INSTRUCTIONS).toMatch(/Ask when the action could put a secret's contents into your conversation/);
    // when the model can't be asked, the card says why
    expect(await classifier.classify(input)).toEqual({ allow: false, reason: 'The auto mode model could not be asked (down), so you decide.' });
  });

  it('in auto mode, gives a call that touches sensitive files to the classifier with its flags, a read included', async () => {
    const { facts, catalog } = await setup();
    const asked: Array<{ fn: string; flags: number }> = [];
    const gate = new SessionModeGate(() => facts, () => ({ classify: (input) => { asked.push({ fn: input.fn.name, flags: input.flags?.length ?? 0 }); return Promise.resolve({ allow: true, reason: 'ok' }); } }));
    const fnOf = async (name: string) => { const f = await catalog.fn(q(name)); if (f === undefined) throw new Error(name); return f; };
    const env: SensitivityFlag = { path: '.env', kind: 'env', rule: 'env-files', access: 'read', action: 'ask', why: 'Env files hold keys.', certain: true };
    const allowed: SensitivityFlag = { ...env, path: 'dist/out.log', action: 'allow' };
    const check = async (name: string, flags: SensitivityFlag[], mode: Session['fnMode'] = 'auto') => (await gate.check({ session: session(mode), fn: await fnOf(name), args: {}, run: RUN, flags })).effect;
    expect(await check('books/overdue', [allowed])).toBe('pass');
    expect(await check('books/overdue', [env])).toBe('allow');
    expect(await check('books/book_trip', [env])).toBe('allow');
    expect(asked).toEqual([{ fn: 'books/overdue', flags: 1 }, { fn: 'books/book_trip', flags: 1 }]);
    // Full access is unchanged: no model, every call goes ahead
    expect(await check('books/book_trip', [env], 'full')).toBe('allow');
    expect(asked).toHaveLength(2);
  });
});

describe('browser logs', () => {
  it('writes a person\'s lines to their own file, starting a new one after a quiet spell or past the size limit', async () => {
    const now = { at: Date.UTC(2026, 10, 10, 14, 0, 0) };
    const kept: Array<{ path: string; name: string; text: string }> = [];
    const owned: string[] = [];
    const logs = new ResourceClientLogs({
      clock: () => now.at, log: memoryLog().log, tuning: { FNLOOM_CLIENT_LOG_MAX_BYTES: 400, FNLOOM_CLIENT_LOG_QUIET: 300_000 },
      content: () => ({ put: (bytes) => Promise.resolve({ hash: 'a'.repeat(64), size: bytes.length, mime: 'application/x-ndjson' }) }),
      access: () => ({
        own: (target, owner, rule) => { owned.push(`${target.kind === 'root' ? target.uri : ''}:${owner}`); return Promise.resolve({ target, sharing: { owner, ...rule }, editable: true }); },
      }),
      library: () => ({
        keepMade: (input) => {
          kept.push({ path: input.path, name: input.name, text: String(input.content.size) });
          const uri = ResourceUri.parse(`hub://resources/${input.path}/${input.name}`);
          return Promise.resolve({ uri, system: SystemName.parse('hub'), stat: { uri, name: input.name, type: 'file', version: input.content.hash }, links: [], seenAt: now.at });
        },
      }),
    });
    const line = (message: string) => ({ entries: [{ type: 'log' as const, at: now.at, level: 'info' as const, message }] });
    const traffic = { entries: [{ type: 'traffic' as const, at: now.at, method: 'POST', endpoint: 'send', status: 200, duration: 30 }] };
    const first = await logs.write(ME, line('hello'));
    expect(first.uri).toBe(`hub://resources/logs/${ME}/${logFileName(now.at)}`);
    now.at += 60_000;
    expect((await logs.write(ME, traffic)).uri).toBe(first.uri);
    now.at += 300_001;
    const third = await logs.write(ME, line('later'));
    expect(third.uri).not.toBe(first.uri);
    now.at += 1_000;
    const big = await logs.write(ME, line('x'.repeat(380)));
    expect(big.uri).not.toBe(third.uri);
    expect(owned).toEqual(Array(3).fill(`hub://resources/logs/${ME}:${ME}`));
    expect(kept.map((k) => k.name)).toEqual([first.uri, first.uri, third.uri, big.uri].map((uri) => uri.split('/').at(-1)));
  });
});

describe('a kind estimates its fns\' cost (build 6)', () => {
  it('asks the kind\'s system with the payload, args and history, and falls through when it gives none', async () => {
    const asked: unknown[] = [];
    const record = { system: SystemName.parse('database'), decl: { name: 'query', description: '', applicability: '', payload: { name: 'any' }, approveChanges: false, estimates: true } };
    const estimator = new KindCostEstimator({
      kind: () => Promise.resolve(record),
      ask: (_system, request) => { asked.push(request); return Promise.resolve(request.args === undefined ? {} : { estimate: { min: 0, typical: 0.001, max: 0.002, basis: 'payload', runs: 0 } }); },
    });
    const fn: FnRecord = {
      name: q('database/main.sales'), system: SystemName.parse('database'), version: 'v1', origin: 'runtime', available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 0,
      decl: {
        name: 'main.sales', description: 'Sales.', kind: q('database/query'), payload: { sql: 'select 1' }, args: { name: 'any' }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
        operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: [],
      },
    };
    expect(await estimator.estimate({ fn, free: false, args: { year: 2025 }, history: [] })).toEqual({ min: 0, typical: 0.001, max: 0.002, basis: 'payload', runs: 0 });
    expect(asked[0]).toEqual({ kind: 'database/query', payload: { sql: 'select 1' }, args: { year: 2025 } });
    expect(await estimator.estimate({ fn, free: false, history: [] })).toBeUndefined();
    expect(await estimator.estimate({ fn: { ...fn, decl: { ...fn.decl, kind: 'native' } }, free: false, history: [] })).toBeUndefined();
  });
});
