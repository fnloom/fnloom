/**
 * The context list (`/context`) over a real store: its filters, sort and page run as SQL (`HubStore.lists`), and its
 * text goes through the one fns and context search, words alone with no embedder, over each item's text and its heading
 * sections, with the list's filters in the same query; rows the viewer may not see are never listed.
 */
import { IDS, QualifiedName, SystemName, type ContextListItem, type ContextRecord, type FnSearchPage, type FnSearchQuery, type ListQuery, type SearchDecision } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openScope } from '../access/index.ts';
import { FixtureCatalog } from '../chat/testing.ts';
import { contextItem, wordsFnSearch, wordsIndex } from '../index/testing.ts';
import { metadataHash } from '../questions/metadata.ts';
import { testStore } from '../testing.ts';
import { queryEnv } from './env.ts';
import { HubQuery } from './service.ts';
import { listSources } from './sources.ts';

const ME = IDS.actor.parse('act_me');
const THEM = IDS.actor.parse('act_them');
const viewer = { id: ME, role: 'member' as const };

const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

async function rig() {
  const store = await testStore();
  const catalog = new FixtureCatalog();
  const records: ContextRecord[] = [
    { ...catalog.addContext('fs', { name: 'guide', description: 'How fs reads files', tags: ['files', 'howto'], content: 'Start here.\n\n# Reading\nOpen the file first.\n\n## Encodings\nUTF-8 and latin1 are both read.\n' }), tokens: { full: 120, summary: 10 }, updatedAt: 3 },
    { ...catalog.addContext('fs', { name: 'style', description: 'House style for notes' }), status: 'hidden', updatedAt: 2 },
    { ...catalog.addContext('hub', { name: 'memory-mine', description: 'I like latin1 tables' }), origin: { type: 'memory', scope: { to: 'user', user: ME }, author: ME }, updatedAt: 1 },
    // another person's own memory: never listed to me, by any path
    { ...catalog.addContext('hub', { name: 'memory-theirs', description: 'They like latin1 too' }), origin: { type: 'memory', scope: { to: 'user', user: THEM }, author: THEM }, updatedAt: 4 },
    // context a plan staged: listed only when the status filter asks for it
    { ...catalog.addContext('hub', { name: 'plan.s-1a2b3c4d', description: 'Staged latin1 finding' }), status: 'staged', updatedAt: 0 },
  ];
  for (const record of records) { catalog.contexts.set(record.name, record); await store.table('context').put(record); }
  await wordsIndex(store, records.map(contextItem));
  const words = wordsFnSearch(store, catalog);
  stops.push(words.stop);
  const lists = new HubQuery(listSources({ store, catalog, access: { scope: (actor) => Promise.resolve(openScope(actor)) }, fns: words }, queryEnv.parse()));
  const page = (query: ListQuery) => lists.page('contexts', query, viewer);
  const names = async (query: ListQuery) => (await page(query)).items.map((c) => c.name);
  return { store, lists, page, names };
}

describe('the context list', () => {
  it('filters, sorts and pages in the database, by fields inside the record (origin, tags, tokens, off)', async () => {
    const { store, names, page } = await rig();
    const sql = vi.spyOn(store.lists, 'find');
    expect(await names({})).toEqual(['fs/guide', 'fs/style', 'hub/memory-mine']);
    expect(await names({ filters: [{ field: 'origin', op: 'is', value: 'memory' }] })).toEqual(['hub/memory-mine']);
    expect(await names({ filters: [{ field: 'origin', op: 'is', value: 'system' }] })).toEqual(['fs/guide', 'fs/style']);
    expect(await names({ filters: [{ field: 'tags', op: 'is', value: 'howto' }] })).toEqual(['fs/guide']);
    // the list operators, in SQL over the tags' elements
    expect(await names({ filters: [{ field: 'tags', op: 'hasAll', values: ['files', 'howto'] }] })).toEqual(['fs/guide']);
    expect(await names({ filters: [{ field: 'tags', op: 'hasAll', values: ['files', 'nope'] }] })).toEqual([]);
    expect(await names({ filters: [{ field: 'tags', op: 'hasAny', values: ['nope', 'howto'] }] })).toEqual(['fs/guide']);
    expect(await names({ filters: [{ field: 'tags', op: 'hasNone', values: ['howto'] }] })).toEqual(['fs/style', 'hub/memory-mine']);
    expect(await names({ filters: [{ field: 'tags', op: 'notIn', values: ['files'] }] })).toEqual(['fs/style', 'hub/memory-mine']);
    expect(await names({ filters: [{ field: 'tags', op: 'empty' }] })).toEqual(['fs/style', 'hub/memory-mine']);
    expect(await names({ filters: [{ field: 'status', op: 'is', value: 'hidden' }] })).toEqual(['fs/style']);
    expect(await names({ filters: [{ field: 'status', op: 'is', value: 'active' }] })).toEqual(['fs/guide', 'hub/memory-mine']);
    expect(await names({ filters: [{ field: 'status', op: 'is', value: 'staged' }] })).toEqual(['hub/plan.s-1a2b3c4d']);
    expect(await names({ filters: [{ field: 'tokens', op: 'gt', value: 100 }] })).toEqual(['fs/guide']);
    expect(await names({ filters: [{ field: 'name', op: 'contains', value: 'MEMORY' }] })).toEqual(['hub/memory-mine']);
    expect(await names({ sort: [{ field: 'name', dir: 'desc' }] })).toEqual(['hub/memory-mine', 'fs/style', 'fs/guide']);
    // every filter went to the database as it was asked
    expect(sql).toHaveBeenCalledWith(expect.objectContaining({ table: 'context', filters: [{ field: 'tags', op: 'is', value: 'howto' }, { field: 'status', op: 'notIn', values: ['staged'] }] }));
    // pages past a row the viewer can't see without losing or repeating one
    const first = await page({ limit: 1, sort: [{ field: 'updatedAt', dir: 'desc' }] });
    expect(first.items.map((c) => c.name)).toEqual(['fs/guide']);
    const second = await page({ limit: 1, sort: [{ field: 'updatedAt', dir: 'desc' }], cursor: first.cursor });
    const third = await page({ limit: 1, sort: [{ field: 'updatedAt', dir: 'desc' }], cursor: second.cursor });
    expect([...second.items, ...third.items].map((c) => c.name)).toEqual(['fs/style', 'hub/memory-mine']);
    expect(third.cursor).toBeUndefined();
  });

  it('searches text through the one search, by words alone with no embedder, and says how each row was found', async () => {
    const { names, page } = await rig();
    const found = await page({ text: 'latin1' });
    // the guide by its Encodings section (past its own heading), my memory by its own text; never their memory
    expect(found.items.map((c) => c.name).sort()).toEqual(['fs/guide', 'hub/memory-mine']);
    const guide = found.items.find((c) => c.name === 'fs/guide');
    expect(guide?.found).toMatchObject({ matched: 'words', section: { title: 'Encodings', path: ['Reading', 'Encodings'] } });
    expect(guide?.found?.rank).toBeGreaterThan(0);
    // words alone measure no fit
    expect(guide?.found?.similarity).toBeUndefined();
    const mine = found.items.find((c): c is ContextListItem => c.name === 'hub/memory-mine');
    expect(mine?.found).toMatchObject({ matched: 'words' });
    expect(mine?.found?.section).toBeUndefined();
    // the list's filters narrow the search in the same query
    expect(await names({ text: 'latin1', filters: [{ field: 'origin', op: 'is', value: 'memory' }] })).toEqual(['hub/memory-mine']);
    expect(await names({ text: 'latin1', filters: [{ field: 'tags', op: 'is', value: 'howto' }] })).toEqual(['fs/guide']);
    expect(await names({ text: 'latin1', filters: [{ field: 'origin', op: 'is', value: 'resource' }] })).toEqual([]);
    // an item switched off is still listed, as the list without text lists it
    expect(await names({ text: 'house style' })).toEqual(['fs/style']);
    // pages by the search's offset
    const one = await page({ text: 'latin1', limit: 1 });
    expect(one.items).toHaveLength(1);
    expect(one.cursor).toBe('1');
    expect((await page({ text: 'latin1', limit: 1, cursor: one.cursor })).items.map((c) => c.name)).not.toContain(one.items[0]?.name);
  });

  it('says each index\'s scores on a found row, and takes the search options a list query has no room for', async () => {
    const { lists, page } = await rig();
    const found = await page({ text: 'latin1' });
    const guide = found.items.find((c) => c.name === 'fs/guide');
    // words alone: the fused rank and the words' place and BM25 score, no meaning
    expect(guide?.found?.scores?.combined).toBe(guide?.found?.rank);
    expect([typeof guide?.found?.scores?.words?.position, typeof guide?.found?.scores?.words?.score]).toEqual(['number', 'number']);
    expect(guide?.found?.scores?.meaning).toBeUndefined();
    // scopes and names go to the search; names narrow the list without text too
    const listed = async (query: ListQuery, search: Parameters<HubQuery['contexts']>[2]) => (await lists.contexts(query, viewer, search)).items.map((c) => c.name);
    expect(await listed({ text: 'latin1' }, { scopes: ['user'] })).toEqual(['hub/memory-mine']);
    expect(await listed({ text: 'latin1' }, { names: [QualifiedName.parse('fs/guide')] })).toEqual(['fs/guide']);
    expect(await listed({}, { names: [QualifiedName.parse('fs/style'), QualifiedName.parse('hub/memory-theirs')] })).toEqual(['fs/style']);
    // by meaning alone with no search model up the words still answer (no vector to compare), as before
    expect((await listed({ text: 'latin1' }, { match: 'semantic' })).sort()).toEqual(['fs/guide', 'hub/memory-mine']);
  });

  it('passes the search options to the one search and answers what its search decision left out, with each kept row\'s verdict', async () => {
    const store = await testStore();
    const catalog = new FixtureCatalog();
    const guide = { ...catalog.addContext('fs', { name: 'guide', description: 'How fs reads files' }), updatedAt: 3 };
    catalog.contexts.set(guide.name, guide);
    await store.table('context').put(guide);
    const asked: FnSearchQuery[] = [];
    const judged: Array<boolean | undefined> = [];
    let decision: SearchDecision = { by: 'none' };
    const decisions = { setting: () => Promise.resolve({ value: decision }) };
    const fns = { decisions, search: { search: (query: FnSearchQuery, asker: { decide?: boolean }): Promise<FnSearchPage> => {
      asked.push(query);
      judged.push(asker.decide);
      return Promise.resolve({
        items: [{ item: 'context', name: guide.name, system: guide.system, description: 'How fs reads files', available: true, rank: 1, decision: { by: 'decision', probability: 0.8 } }],
        filtered: [{ item: 'context', by: 'decision', dropped: [{ name: QualifiedName.parse('fs/style'), note: '20% likely' }] }],
      });
    } } };
    const lists = new HubQuery(listSources({ store, catalog, access: { scope: (actor) => Promise.resolve(openScope(actor)) }, fns }, queryEnv.parse()));
    const found = await lists.contexts({ text: 'files' }, viewer, { match: 'text', semanticOver: 'content', niches: ['developer'], scopes: [] });
    expect(asked[0]).toMatchObject({ text: 'files', items: ['context'], off: true, match: 'text', semanticOver: 'content', niches: ['developer'] });
    // a blank option is left out
    expect(asked[0]?.scopes).toBeUndefined();
    expect(found.items[0]?.found?.decision).toEqual({ by: 'decision', probability: 0.8 });
    expect(found.filtered).toEqual([{ item: 'context', by: 'decision', dropped: [{ name: 'fs/style', note: '20% likely' }] }]);
    // the admin's decision judges the list only when the person turned it on; the query never carries the switch
    expect(judged).toEqual([false]);
    await lists.contexts({ text: 'files' }, viewer, { decide: true });
    expect(judged.at(-1)).toBe(true);
    expect(asked.at(-1)).not.toHaveProperty('decide');
    // each page says whether a context decision is set, so the page can offer it
    expect(found.decision).toBeUndefined();
    decision = { by: 'llm', model: { model: { model: 'tiny' } } };
    expect((await lists.contexts({}, viewer, undefined)).decision).toBe('llm');
  });

  it('with text, a chosen sort still applies: the matches are sorted and paged by the database, each still saying how it was found', async () => {
    const { store, names, page } = await rig();
    const sql = vi.spyOn(store.lists, 'find');
    const oldest = { sort: [{ field: 'updatedAt', dir: 'asc' as const }] };
    // memory-mine (updated 1) before the guide (updated 3), whatever the search's own order
    expect(await names({ text: 'latin1', ...oldest })).toEqual(['hub/memory-mine', 'fs/guide']);
    expect(await names({ text: 'latin1', sort: [{ field: 'updatedAt', dir: 'desc' }] })).toEqual(['fs/guide', 'hub/memory-mine']);
    expect(await names({ text: 'latin1', sort: [{ field: 'name', dir: 'desc' }] })).toEqual(['hub/memory-mine', 'fs/guide']);
    // the sort and page went to the database with the matches' keys
    const keys: unknown = expect.arrayContaining(['fs/guide', 'hub/memory-mine']);
    expect(sql).toHaveBeenCalledWith(expect.objectContaining({ table: 'context', sort: oldest.sort, keys }));
    const first = await page({ text: 'latin1', limit: 1, ...oldest });
    expect(first.items.map((c) => c.name)).toEqual(['hub/memory-mine']);
    expect(first.items[0]?.found).toMatchObject({ matched: 'words' });
    expect(first.cursor).toBe('1');
    const second = await page({ text: 'latin1', limit: 1, cursor: first.cursor, ...oldest });
    expect(second.items.map((c) => c.name)).toEqual(['fs/guide']);
    expect(second.items[0]?.found?.section?.title).toBe('Encodings');
    expect(second.cursor).toBeUndefined();
    // the filters still narrow it, and nothing found is an empty page
    expect(await names({ text: 'latin1', filters: [{ field: 'origin', op: 'is', value: 'memory' }], ...oldest })).toEqual(['hub/memory-mine']);
    expect(await names({ text: 'zebra', ...oldest })).toEqual([]);
  });

  it('says on each row with metadata whether its text changed since the metadata was filled, listed or searched', async () => {
    const { store, page } = await rig();
    const guide = await store.table('context').get(QualifiedName.parse('fs/guide'));
    const style = await store.table('context').get(QualifiedName.parse('fs/style'));
    if (guide === undefined || style === undefined) throw new Error('no fixture');
    await store.table('context').put({ ...guide, metadata: { model: 'm', at: 1, contentHash: metadataHash(guide), fields: ['question'] } });
    await store.table('context').put({ ...style, metadata: { model: 'm', at: 1, contentHash: 'an older text', fields: ['question'] } });
    const stale = (items: readonly ContextListItem[]) => Object.fromEntries(items.map((c) => [c.name, c.metadataStale]));
    expect(stale((await page({})).items)).toEqual({ 'fs/guide': false, 'fs/style': true, 'hub/memory-mine': undefined });
    expect(stale((await page({ text: 'latin1' })).items)).toMatchObject({ 'fs/guide': false });
  });
});

describe('a list run whole in SQL (notifications)', () => {
  it('lists only the viewer\'s own, matches every word in kind, title or body in the database, and pages', async () => {
    const { store, lists } = await rig();
    const note = (id: string, user: typeof ME, title: string, body: string, createdAt: number) => store.table('notifications').insert({
      id: IDS.notification.parse(id), user, reason: 'message', title, body, link: { system: SystemName.parse('fs') }, read: false, pushed: false, createdAt,
    });
    await note('ntf_1', ME, 'Trip booked', 'Oslo on Friday', 1);
    await note('ntf_2', ME, 'Rent', 'Due on Friday', 2);
    await note('ntf_3', THEM, 'Their trip', 'Oslo on Friday', 3);
    const ids = async (query: ListQuery) => (await lists.page('notifications', query, viewer)).items.map((n) => n.id);
    const sql = vi.spyOn(store.lists, 'find');
    expect(await ids({})).toEqual(['ntf_2', 'ntf_1']);
    expect(await ids({ text: 'friday' })).toEqual(['ntf_2', 'ntf_1']);
    expect(await ids({ text: 'OSLO friday' })).toEqual(['ntf_1']);
    expect(await ids({ text: 'message rent' })).toEqual(['ntf_2']);
    expect(await ids({ text: 'oslo rent' })).toEqual([]);
    const wordsAsked: unknown = expect.objectContaining({ text: 'oslo rent' });
    expect(sql).toHaveBeenCalledWith(expect.objectContaining({ table: 'notifications', words: wordsAsked }));
    const first = await lists.page('notifications', { limit: 1 }, viewer);
    expect(first).toMatchObject({ items: [{ id: 'ntf_2' }], cursor: '1' });
    expect((await lists.page('notifications', { limit: 1, cursor: first.cursor }, viewer)).items.map((n) => n.id)).toEqual(['ntf_1']);
  });

  it('fills a page for a viewer who sees few rows of many in a few reads, never counting the whole match', async () => {
    const { store, lists } = await rig();
    const catalog = new FixtureCatalog();
    // 3 000 memories of someone else's, and a handful of mine among the oldest
    await store.table('context').putAll(Array.from({ length: 3_000 }, (_, i) => ({
      ...catalog.addContext('hub', { name: `theirs-${i}`, description: 'theirs' }), origin: { type: 'memory' as const, scope: { to: 'user' as const, user: THEM }, author: THEM }, updatedAt: 10_000 + i,
    })));
    const sql = vi.spyOn(store.lists, 'find');
    const page = await lists.page('contexts', { limit: 2, sort: [{ field: 'updatedAt', dir: 'desc' }] }, viewer);
    expect(page.items.map((c) => c.name)).toEqual(['fs/guide', 'fs/style']);
    // doubling chunks: 3, 6, 12 … up to 1 000 rows a read, so about a dozen reads for 3 000 rows, not a thousand
    expect(sql.mock.calls.length).toBeLessThan(12);
    expect(sql.mock.calls.every(([query]) => query.count === false)).toBe(true);
  });
});
