/**
 * Context statuses in search and in what models see: a normal search finds items in use and
 * those pending removal; `returnNotApplicable` adds ruled-out questions; `statuses` picks others for a person; an open
 * plan question is never found; a model never gets a hidden, pending-approval or unanswered not-applicable item. A hit
 * for an answered question carries its question and its answer in short.
 */
import { ActorId, contextOff, modelSeesContext, type ContextRecord, type FnSearchQuery } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { openScope } from '../access/index.ts';
import { FixtureCatalog } from '../chat/testing.ts';
import { withImports } from '../contextor/brought.ts';
import { contextIndexItems } from '../index/indexer.ts';
import { wordsFnSearch, wordsIndex } from '../index/testing.ts';
import { testStore } from '../testing.ts';

const ME = ActorId.parse('act_me');
const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

async function rig() {
  const store = await testStore();
  const catalog = new FixtureCatalog();
  const add = (name: string, extra: Partial<ContextRecord>, content: string, question?: string): ContextRecord => ({
    ...catalog.addContext('fs', { name, description: `Rota note ${name}`, content, ...(question === undefined ? {} : { question }) }), ...extra,
  });
  const records: ContextRecord[] = [
    add('on', {}, 'Rota: Sam this week.\nMore lines after.', 'Who is on the rota this week?'),
    add('leaving', { status: 'pending_removal' }, 'Rota leaving soon.'),
    add('hidden', { status: 'hidden' }, 'Rota hidden away.'),
    add('waiting', { status: 'pending_approval' }, 'Rota waiting for approval.'),
    add('ruled-out', { status: 'not_applicable', statusReason: 'You chose weekly for "How often?"' }, 'Rota monthly, decided against.'),
    add('ruled-out-open', { status: 'not_applicable' }, ''),
    add('open', { status: 'pending_plan' }, ''),
    // in a context group that is turned off
    add('group-off', { groupOff: true }, 'Rota of a group turned off.'),
  ];
  for (const record of records) { catalog.contexts.set(record.name, record); await store.table('context').put(record); }
  await wordsIndex(store, records.flatMap((record) => contextIndexItems(record.name, record.decl, record.system)));
  const words = wordsFnSearch(store, catalog);
  stops.push(words.stop);
  const names = async (query: Omit<FnSearchQuery, 'items'>, forModel = false) => (await words.search.search(
    { ...query, items: ['context'] }, { actor: ME, access: openScope(ME), ...(forModel ? { forModel: true } : {}) },
  )).items.map((hit) => hit.name).sort();
  return { store, catalog, records, words, names };
}

describe('context statuses in search', () => {
  it('finds items in use and pending removal by default, never an open plan question', async () => {
    const { names } = await rig();
    expect(await names({ text: 'rota' })).toEqual(['fs/leaving', 'fs/on']);
    expect(await names({ text: 'rota', returnNotApplicable: true })).toEqual(['fs/leaving', 'fs/on', 'fs/ruled-out', 'fs/ruled-out-open']);
    expect(await names({ text: 'rota', statuses: ['hidden', 'pending_approval'] })).toEqual(['fs/hidden', 'fs/waiting']);
    // the context page's list (`off`) shows every status but an open plan question
    expect(await names({ text: 'rota', off: true })).not.toContain('fs/open');
  });

  it('never gives a model a hidden, waiting or unanswered ruled-out item, whatever it asks', async () => {
    const { names } = await rig();
    expect(await names({ text: 'rota', returnNotApplicable: true }, true)).toEqual(['fs/leaving', 'fs/on', 'fs/ruled-out']);
    expect(await names({ text: 'rota', statuses: ['hidden', 'pending_approval'] }, true)).toEqual([]);
  });

  it('says a hit\'s question, its answer in short, and its status when it isn\'t active', async () => {
    const { words } = await rig();
    const page = await words.search.search({ text: 'rota', items: ['context'], returnNotApplicable: true }, { actor: ME, access: openScope(ME) });
    expect(page.items.find((hit) => hit.name === 'fs/on')).toMatchObject({ question: 'Who is on the rota this week?', answer: 'Rota: Sam this week.' });
    expect(page.items.find((hit) => hit.name === 'fs/leaving')).toMatchObject({ status: 'pending_removal' });
    expect(page.items.find((hit) => hit.name === 'fs/ruled-out')).toMatchObject({ status: 'not_applicable', statusReason: 'You chose weekly for "How often?"' });
  });
});

describe('a group turned off', () => {
  it('keeps its items out of every search and from models, whatever the query asks; the context page still lists them', async () => {
    const { names } = await rig();
    expect(await names({ text: 'rota', returnNotApplicable: true })).not.toContain('fs/group-off');
    expect(await names({ text: 'rota', statuses: ['active'] }, true)).not.toContain('fs/group-off');
    expect(await names({ text: 'rota', off: true })).toContain('fs/group-off');
  });
});

describe('context statuses in what models see', () => {
  it('chooses only items in use, and loads by name only what a model may see', async () => {
    const { records, catalog } = await rig();
    const byName = new Map(records.map((record) => [record.name, record]));
    const off = (name: string) => { const record = byName.get(`fs/${name}`); return record === undefined ? undefined : contextOff(record); };
    expect(['on', 'leaving', 'hidden', 'waiting', 'ruled-out', 'open'].map(off)).toEqual([false, false, true, true, true, true]);
    const sees = (name: string) => { const record = byName.get(`fs/${name}`); return record === undefined ? undefined : modelSeesContext(record); };
    expect(['on', 'leaving', 'hidden', 'waiting', 'ruled-out', 'ruled-out-open', 'open'].map(sees)).toEqual([true, true, false, false, true, false, false]);
    // loading by name: a ruled-out item with an answer comes, the rest are left out
    expect(await withImports(catalog, ['fs/on', 'fs/ruled-out', 'fs/hidden', 'fs/ruled-out-open', 'fs/open'])).toEqual(['fs/on', 'fs/ruled-out']);
  });
});
