import { ActorId, IDS, mintId, QualifiedName, type ChatMessage, type ChatReadResult, type ChatSearchPage, type Compaction, type Json, type OutcomeWire, type Session, type SessionId } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { FixtureCatalog } from '../chat/testing.ts';
import { ChatMessageIndex, exchangeKey, exchangesOf, exchangeText } from '../chat/message-index.ts';
import { HubFns } from '../execution/executors.ts';
import type { ExecutionJob } from '../execution/ports.ts';
import { EmbedBatcher } from '../index/batch.ts';
import { StoreIndexer } from '../index/indexer.ts';
import { IndexSearch } from '../index/search.ts';
import { Sectioning } from '../index/sectioning.ts';
import { NO_EMBEDDERS, TEST_DOCUMENT } from '../index/testing.ts';
import type { ResourceRouter } from '../link/index.ts';
import { HybridSearch } from '../store/hybrid.ts';
import type { HubStore } from '../store/index.ts';
import { memoryLog, ReadCountingStore, RecordingBus, testStore } from '../testing.ts';
import { registerChatFns, SCAN_MS, snippetAt, unsafePattern } from './chat-fns.ts';
import { buildChat } from '../chat/transfer/import.ts';
import { parseConversations } from '../chat/transfer/sources.ts';
import { chatgptExport } from '../chat/transfer/testing.ts';

const ADA = ActorId.parse('act_ada');
const AGENT = ActorId.parse('act_agent');
const NO_RESOURCES: ResourceRouter = {
  roots: () => [], route: () => undefined, refresh: () => Promise.resolve(), stat: () => Promise.resolve(undefined), list: () => Promise.resolve({ items: [] }), changed: () => undefined,
  read: (uri) => Promise.reject(new Error(`no resource ${uri}`)), text: (uri) => Promise.reject(new Error(`no resource ${uri}`)),
  sections: (_sectioner, uri) => Promise.reject(new Error(`no resource ${uri}`)),
};

/** Let the bus deliver and the passes it started run. */
/** A matcher for part of a message, typed so it can sit in an expected object. */
const containing = (text: string): unknown => expect.stringContaining(text);

/** The first of some items, which a test has just made. */
function first<T>(items: readonly T[]): T {
  const one = items[0];
  if (one === undefined) throw new Error('nothing there');
  return one;
}

const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 20); });

const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

/** A store with a chat of Ada's, its messages, and the index searched by words (no embedder). */
async function world(options: { compacted?: boolean; now?: () => number } = {}) {
  // counts the rows each read brings in, so a test can check a pass or a search reads only what it needs
  const store = new ReadCountingStore(await testStore());
  const { log } = memoryLog();
  const bus = new RecordingBus();
  await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 0, disabled: false });
  await store.table('actors').insert({ id: AGENT, kind: 'agent', name: 'Helper', about: '', fn: QualifiedName.parse('hub/chat'), createdAt: 0, disabled: false });
  const session = await chat(store, mintId('session'), options.compacted ?? true);
  const batcher = new EmbedBatcher({ embedders: NO_EMBEDDERS, log, size: 8, wait: 1, poll: 2, concurrency: { chat: 1, 'chat-work': 1, background: 1 } });
  stops.push(() => batcher.stop());
  const catalog = new FixtureCatalog();
  const indexer = new StoreIndexer({
    store, bus, log, clock: () => 1, catalog, embedders: NO_EMBEDDERS, batcher, router: NO_RESOURCES,
    sectioning: new Sectioning({ store, catalog, router: NO_RESOURCES }), document: TEST_DOCUMENT, maxText: 4000, maxCrawl: 10, chunk: 8, retry: { first: 20, most: 80 },
  });
  const hybrid = new HybridSearch({ vectors: store.vectors, text: store.text }, { FNLOOM_SEARCH_RRF_K: 60, FNLOOM_SEARCH_DEPTH: 4 });
  const search = new IndexSearch({ store, hybrid, embedders: NO_EMBEDDERS, batcher, log, document: TEST_DOCUMENT, overfetch: 3, embedWait: 50 });
  const index = new ChatMessageIndex({ store, bus, log, indexer: () => indexer });
  const fns = new HubFns();
  registerChatFns(fns, { store: () => store, search: () => search, ...(options.now === undefined ? {} : { now: options.now }) });
  let at = 10;
  const say = async (target: Session, role: 'user' | 'assistant', text: string, turn = mintId('turn')): Promise<ChatMessage> => store.table('messages').insert({
    id: mintId('message'), session: target.id, turn, author: role === 'user' ? ADA : AGENT, role, parts: [{ type: 'text', text }], runs: [], status: 'done', replyAll: false, answerers: [], createdAt: at++,
  });
  /** Run a chat fn as a run in `inSession` (none: outside a chat). */
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fns read only the run and its request
  const call = async (fn: 'chat_search' | 'chat_read', args: Json, inSession: SessionId | null = session.id): Promise<OutcomeWire> => fns.execute({
    run: { id: mintId('run'), fn: QualifiedName.parse(`hub/${fn}`) }, request: { args, run: { id: mintId('run'), session: inSession ?? undefined, user: { id: ADA } } },
  } as unknown as ExecutionJob, new AbortController().signal);
  return { store, bus, session, index, indexer, say, call };
}

async function chat(store: HubStore, id: SessionId, compacted: boolean): Promise<Session> {
  return store.table('sessions').insert({
    id, title: 'Chat', owner: ADA, agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0, archived: false,
    ...(compacted ? { compacted: { compaction: IDS.compaction.parse('cmp_1'), upTo: 2, text: '<compaction>\nS\n</compaction>' } } : {}),
  });
}

function done<T>(outcome: OutcomeWire): T {
  if (outcome.status !== 'done') throw new Error(`the run ${outcome.status}: ${JSON.stringify(outcome)}`);
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each test names the shape its fn returns
  return outcome.result as T;
}

/** A chat of three exchanges. */
async function talked(w: Awaited<ReturnType<typeof world>>) {
  const t1 = mintId('turn');
  const a = await w.say(w.session, 'user', 'The release codename is BLUE-HERON-7.', t1);
  const b = await w.say(w.session, 'assistant', 'Noted: BLUE-HERON-7 for the release.', t1);
  const t2 = mintId('turn');
  const c = await w.say(w.session, 'user', 'Ship it on the fourteenth, please.', t2);
  const d = await w.say(w.session, 'assistant', 'Shipping date set to the fourteenth.', t2);
  const t3 = mintId('turn');
  const e = await w.say(w.session, 'user', 'What colour was the logo again?', t3);
  const f = await w.say(w.session, 'assistant', 'The logo is teal.', t3);
  return { a, b, c, d, e, f };
}

describe('hub/chat_search', () => {
  it('finds exact text, ignoring case, newest first, with the author, turn, time and the text around it', async () => {
    const w = await world();
    const m = await talked(w);
    const page = done<ChatSearchPage>(await w.call('chat_search', { query: 'blue-heron', mode: 'literal' }));
    expect(page.hits.map((h) => h.message)).toEqual([m.b.id, m.a.id]);
    expect(page.hits[1]).toMatchObject({ author: 'Ada', role: 'person', turn: m.a.turn, at: m.a.createdAt, snippet: 'The release codename is BLUE-HERON-7.' });
    expect(page.hits[0]).toMatchObject({ author: 'Helper', role: 'agent' });
    expect(done<ChatSearchPage>(await w.call('chat_search', { query: 'blue-heron', mode: 'literal', role: 'person' })).hits.map((h) => h.message)).toEqual([m.a.id]);
  });

  it('pages: a limit gives `next`, and the offset carries on from it', async () => {
    const w = await world();
    const m = await talked(w);
    const first = done<ChatSearchPage>(await w.call('chat_search', { query: 'the', mode: 'literal', limit: 2 }));
    expect(first.hits).toHaveLength(2);
    expect(first.next).toBe(2);
    const second = done<ChatSearchPage>(await w.call('chat_search', { query: 'the', mode: 'literal', limit: 2, offset: 2 }));
    expect(second.hits.map((h) => h.message)).not.toContain(first.hits[0]?.message);
    expect([...first.hits, ...second.hits].map((h) => h.message)).toContain(m.f.id);
  });

  it('matches a regular expression, and refuses one that is invalid or could run for ever', async () => {
    const w = await world();
    const m = await talked(w);
    const page = done<ChatSearchPage>(await w.call('chat_search', { query: '[a-z]+-heron-\\d', mode: 'regex', role: 'person' }));
    expect(page.hits.map((h) => h.message)).toEqual([m.a.id]);
    const nested = await w.call('chat_search', { query: '(a+)+$', mode: 'regex' });
    expect(nested).toMatchObject({ status: 'failed', error: { code: 'bad-pattern', message: containing('nested repeat') } });
    expect(await w.call('chat_search', { query: '(unclosed', mode: 'regex' })).toMatchObject({ status: 'failed', error: { code: 'bad-pattern', message: containing('not a valid regular expression') } });
    expect(unsafePattern('(\\w*)*x')).toBeDefined();
    expect(unsafePattern('(a|b){2,}')).toBeUndefined();
    expect(unsafePattern('(ab+){3,}')).toBeDefined();
    expect(unsafePattern('(x)\\1')).toContain('back reference');
    expect(unsafePattern('\\bteal\\b')).toBeUndefined();
  });

  it('stops a scan that takes too long, saying so', async () => {
    let clock = 0;
    const w = await world({ now: () => { clock += SCAN_MS; return clock; } });
    await talked(w);
    const page = done<ChatSearchPage>(await w.call('chat_search', { query: 'nothing like it', mode: 'literal' }));
    expect(page.note).toContain('stopped early');
  });

  it('finds exchanges by words through the index, keeping to this chat', async () => {
    const w = await world();
    const m = await talked(w);
    const other = await chat(w.store, mintId('session'), true);
    await w.say(other, 'user', 'Another chat about the logo colour teal.');
    expect(await w.index.index(w.session.id)).toBe(3);
    await w.index.index(other.id);
    const page = done<ChatSearchPage>(await w.call('chat_search', { query: 'logo teal', mode: 'words' }));
    expect(page.hits.map((h) => h.turn)).toEqual([m.e.turn]);
    expect(page.hits[0]?.snippet).toContain('logo');
    expect(page.hits[0]?.scores?.words).toBeGreaterThan(0);
    // with no embedder, meaning finds nothing and says so; both falls back to words
    expect(done<ChatSearchPage>(await w.call('chat_search', { query: 'logo teal', mode: 'meaning' }))).toMatchObject({ hits: [], note: containing('meaning') });
    expect(done<ChatSearchPage>(await w.call('chat_search', { query: 'logo teal' })).hits.map((h) => h.turn)).toEqual([m.e.turn]);
  });

  it('finds an imported chat\'s exchanges by words once it is imported, compacted or not', async () => {
    const w = await world();
    const stop = w.index.start();
    const chats = parseConversations(chatgptExport()).chats;
    const tomato = chats[0];
    if (tomato === undefined) throw new Error('no chat in the fixture');
    const built = buildChat(tomato, { owner: ADA, agent: QualifiedName.parse('hub/chat'), agentActor: AGENT, source: 'chatgpt', folder: 'From ChatGPT', archive: true, now: 5 });
    await w.store.table('sessions').insert(built.session);
    await w.store.table('messages').putAll(built.messages);
    w.bus.publish('session.imported', { session: built.session.id, owner: ADA });
    // the bus calls its listeners on a microtask
    await Promise.resolve();
    await w.index.idle();
    stop();
    const page = done<ChatSearchPage>(await w.call('chat_search', { query: 'tomatoes apart', mode: 'words' }, built.session.id));
    expect(page.hits[0]).toMatchObject({ role: 'person', author: 'Ada', snippet: containing('tomatoes') });
    // three exchanges, each a person's message and its answer
    expect(await w.index.keys(built.session.id)).toHaveLength(3);
  });

  it('works only in the chat it is called from, and says when the chat was never compacted', async () => {
    const w = await world({ compacted: false });
    await talked(w);
    expect(await w.call('chat_search', { query: 'teal', mode: 'literal' }, null)).toMatchObject({ status: 'failed', error: { code: 'not-in-chat' } });
    expect(done<ChatSearchPage>(await w.call('chat_search', { query: 'teal', mode: 'literal' })).note).toContain('has not been compacted');
  });
});

/** Add exchanges to the chat: a person's message and an answer each. */
async function grow(w: Awaited<ReturnType<typeof world>>, count: number, from = 0): Promise<ChatMessage[]> {
  const firsts: ChatMessage[] = [];
  for (let i = from; i < from + count; i++) {
    const turn = mintId('turn');
    firsts.push(await w.say(w.session, 'user', `Question number ${i} about the garden.`, turn));
    await w.say(w.session, 'assistant', `Answer number ${i}: water it.`, turn);
  }
  return firsts;
}

// regression: each settled answer re-read the whole chat (and every exchange key it had in the index)
describe('a long chat', () => {
  it('reads only what was said since the last pass, however long the chat grows', async () => {
    const w = await world();
    await grow(w, 300);
    expect(await w.index.index(w.session.id)).toBe(300);
    const readAt = async (exchanges: number): Promise<number> => {
      const firsts = await grow(w, 1, exchanges);
      w.store.reset();
      expect(await w.index.index(w.session.id)).toBe(2);
      const read = w.store.read('messages') + w.store.read('index');
      expect(await w.index.keys(w.session.id)).toContain(exchangeKey(w.session.id, first(firsts).id));
      return read;
    };
    const early = await readAt(300);
    await grow(w, 300, 301);
    await w.index.index(w.session.id);
    const late = await readAt(601);
    // the newest exchange indexed before and the new one: two exchanges' messages, and their index rows
    expect(early).toBeLessThan(12);
    expect(late).toBe(early);
    expect(await w.index.keys(w.session.id)).toHaveLength(602);
  });

  it('keeps where it stands across a restart, and indexes again an older exchange that changed', async () => {
    const w = await world();
    const firsts = await grow(w, 50);
    await w.index.index(w.session.id);
    // a new index (a restarted hub) goes on from the chat's mark
    const again = new ChatMessageIndex({ store: w.store, bus: w.bus, log: memoryLog().log, indexer: () => w.indexer });
    w.store.reset();
    expect(await again.index(w.session.id)).toBe(1);
    expect(w.store.read('messages')).toBeLessThan(5);
    // a late run attached to an old answer: that exchange is indexed again, read on its own
    const old = first(await w.store.table('messages').find({ where: { turn: firsts[10]?.turn ?? first(firsts).turn, role: 'assistant' }, limit: 1 }).then((p) => p.items));
    const changed = await w.store.table('messages').update(old.id, { parts: [{ type: 'text', text: 'Answer number 10: water it, and the TOMATOES need stakes.' }] });
    w.store.reset();
    await again.index(w.session.id, { changed: [changed] });
    // the newest exchange, and a page either way around the changed answer
    expect(w.store.read('messages')).toBeLessThan(25);
    const page = done<ChatSearchPage>(await w.call('chat_search', { query: 'tomatoes stakes', mode: 'words' }));
    expect(page.hits.map((h) => h.message)).toEqual([changed.id]);
  });
});

describe('a search and a read in a long chat', () => {
  // regression: both read every message of the chat to give a few
  it('read the chat a page at a time from where they look, not all of it', async () => {
    const w = await world();
    const firsts = await grow(w, 500);
    w.store.reset();
    const page = done<ChatSearchPage>(await w.call('chat_search', { query: 'question number 49', mode: 'literal', limit: 1 }));
    expect(page.hits.map((h) => h.message)).toEqual([firsts[499]?.id]);
    expect(page.next).toBe(1);
    expect(w.store.read('messages')).toBeLessThanOrEqual(100);
    w.store.reset();
    const read = done<ChatReadResult>(await w.call('chat_read', { message: firsts[250]?.id ?? '', before: 2, after: 2 }));
    expect(read.messages.map((m) => m.text)).toEqual(['Question number 249 about the garden.', 'Answer number 249: water it.', 'Question number 250 about the garden.', 'Answer number 250: water it.', 'Question number 251 about the garden.']);
    expect(w.store.read('messages')).toBeLessThan(20);
  });
});

describe('hub/chat_read', () => {
  it('reads the messages around a hit, oldest first, clipped where long, and nothing of another chat', async () => {
    const w = await world();
    const m = await talked(w);
    const read = done<ChatReadResult>(await w.call('chat_read', { message: m.c.id, before: 1, after: 1 }));
    expect(read.messages.map((x) => x.message)).toEqual([m.b.id, m.c.id, m.d.id]);
    expect(read.messages[1]).toMatchObject({ author: 'Ada', role: 'person', text: 'Ship it on the fourteenth, please.' });
    const long = await w.say(w.session, 'assistant', 'x'.repeat(7_000), m.f.turn);
    const clipped = done<ChatReadResult>(await w.call('chat_read', { message: long.id, before: 0, after: 0 })).messages[0];
    expect(clipped).toMatchObject({ clipped: true });
    expect(clipped?.text).toContain('more characters not shown');
    const other = await chat(w.store, mintId('session'), true);
    const elsewhere = await w.say(other, 'user', 'elsewhere');
    expect(await w.call('chat_read', { message: elsewhere.id })).toMatchObject({ status: 'failed', error: { code: 'no-message' } });
  });
});

describe('the message index', () => {
  it('groups a chat into exchanges (a person\'s message and the answers after it), leaving notes out', async () => {
    const w = await world();
    const m = await talked(w);
    const note = await w.store.table('messages').insert({ ...m.f, id: mintId('message'), role: 'note', parts: [{ type: 'text', text: 'Undid the turn.' }], createdAt: 99 });
    const exchanges = exchangesOf([m.a, m.b, m.c, m.d, note]);
    expect(exchanges.map((x) => x.messages.map((y) => y.id))).toEqual([[m.a.id, m.b.id], [m.c.id, m.d.id]]);
    expect(exchangeText(first(exchanges), (x) => (x.author === ADA ? 'Ada' : 'Helper'))).toBe('Person (Ada): The release codename is BLUE-HERON-7.\n\nAgent (Helper): Noted: BLUE-HERON-7 for the release.');
  });

  it('indexes a chat when its compaction is done and as its answers settle, drops undone exchanges, and forgets a deleted chat', async () => {
    const w = await world();
    const m = await talked(w);
    const stop = w.index.start();
    try {
      w.bus.publish('compaction', { compaction: { session: w.session.id, status: 'done', undone: false } as Compaction }); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the index reads only these
      await tick();
      await w.index.idle();
      expect((await w.index.keys(w.session.id)).sort()).toEqual([m.a.id, m.c.id, m.e.id].map((id) => exchangeKey(w.session.id, id)).sort());
      // an undone turn's messages are gone: its exchange goes on the next pass
      await w.store.table('messages').remove(m.e.id);
      await w.store.table('messages').remove(m.f.id);
      w.bus.publish('message', { message: m.d });
      await tick();
      await w.index.idle();
      expect(await w.index.keys(w.session.id)).toHaveLength(2);
      w.bus.publish('session.deleted', { session: w.session.id, participants: [ADA] });
      await tick();
      expect(await w.index.keys(w.session.id)).toEqual([]);
    } finally {
      stop();
    }
  });

  it('leaves a chat that was never compacted out of the index', async () => {
    const w = await world({ compacted: false });
    const m = await talked(w);
    const stop = w.index.start();
    try {
      w.bus.publish('message', { message: m.f });
      await tick();
      await w.index.idle();
      expect(await w.index.keys(w.session.id)).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe('a snippet', () => {
  it('shows the text around a match, marking where it was cut', () => {
    const text = `${'a '.repeat(200)}needle${' b'.repeat(200)}`;
    const snippet = snippetAt(text, text.indexOf('needle'), 6);
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).toContain('needle');
  });
});
