/**
 * The `staged` status everywhere: context a plan's research staged is never found by a search (not even the Context
 * list's `off`), never chosen, crawled, loaded, injected or read by a model, never in the metadata job, the
 * duplicate check, Review or an export; only a person's search within its plan (`plan`) and the Context list's own
 * "Staged by a plan" filter find it. Its people-only notes are never in its index items or any view of the record.
 */
import {
  ActorId, contextOff, ContextNotes, mintId, modelSeesContext, personGroupId, QualifiedName, SystemName, type ContextRecord, type FnSearchQuery, type RunId,
} from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { openScope } from '../access/index.ts';
import { listInjections } from '../catalog/injections.ts';
import { FixtureCatalog } from '../chat/testing.ts';
import { withImports } from '../contextor/brought.ts';
import { contextIndexItems } from '../index/indexer.ts';
import { wordsFnSearch, wordsIndex } from '../index/testing.ts';
import { contextWork, needsCheck, needsMetadata, reviewKinds } from '../questions/pending.ts';
import { ALICE, resourcesRig } from '../resources/testing.ts';
import { testStore } from '../testing.ts';

const ME = ActorId.parse('act_me');
const PLAN = mintId('run');
const OTHER_PLAN = mintId('run');
const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

/** A plan origin for a staged item. */
const planOrigin = (plan: RunId): ContextRecord['origin'] => ({ type: 'plan', plan, research: mintId('run'), sources: [{ type: 'person', by: ME, at: 1 }] });

async function rig() {
  const store = await testStore();
  const catalog = new FixtureCatalog();
  const add = (name: string, extra: Partial<ContextRecord>, content: string): ContextRecord => ({
    ...catalog.addContext('fs', { name, description: `Rota note ${name}`, content, question: `Who is on rota ${name}?` }), ...extra,
  });
  const base: ContextRecord[] = [
    add('on', { group: 'shared' }, 'Rota: Sam this week.'),
    add('mine', { group: personGroupId(ME) }, 'Rota: my own note.'),
    add('staged', { status: 'staged', origin: planOrigin(PLAN), group: 'shared' }, 'Rota found by research.'),
    add('staged-other', { status: 'staged', origin: planOrigin(OTHER_PLAN) }, 'Rota found by another plan.'),
    add('linked', {}, 'Rota the plan relies on.'),
    add('discarded', {}, 'Rota the plan discarded.'),
  ];
  // even an item that says to inject itself (a plan never writes one) stays out while staged
  const records = base.map((record) => (record.name === 'fs/staged' ? { ...record, decl: { ...record.decl, inject: { into: [QualifiedName.parse('hub/chat')], order: 50, requires: [] } } } : record));
  for (const record of records) { catalog.contexts.set(record.name, record); await store.table('context').put(record); }
  await store.table('planLinks').putAll([
    { plan: PLAN, item: QualifiedName.parse('fs/staged'), role: 'staged', at: 1, by: ME },
    { plan: PLAN, item: QualifiedName.parse('fs/linked'), role: 'existing', at: 1, by: ME },
    { plan: PLAN, item: QualifiedName.parse('fs/discarded'), role: 'discarded', at: 1, by: ME },
    { plan: OTHER_PLAN, item: QualifiedName.parse('fs/staged-other'), role: 'staged', at: 1, by: ME },
  ]);
  // staged items are indexed (the uniqueness check finds other plans' staged items), so only the rules keep them out
  await wordsIndex(store, records.flatMap((record) => contextIndexItems(record.name, record.decl, record.system)));
  const words = wordsFnSearch(store, catalog);
  stops.push(words.stop);
  const names = async (query: Omit<FnSearchQuery, 'items'>, forModel = false) => (await words.search.search(
    { ...query, items: ['context'] }, { actor: ME, access: openScope(ME), ...(forModel ? { forModel: true } : {}) },
  )).items.map((hit) => hit.name).sort();
  return { store, catalog, records, names };
}

describe('a staged item in search', () => {
  it('is never found by a normal search, any statuses, not-applicable answers, or the Context list\'s off', async () => {
    const { names } = await rig();
    const queries: Array<Omit<FnSearchQuery, 'items'>> = [{ text: 'rota' }, { text: 'rota', returnNotApplicable: true }, { text: 'rota', statuses: ['hidden', 'pending_approval', 'not_applicable'] }, { text: 'rota', off: true }, { off: true }];
    for (const query of queries) {
      const found = await names(query);
      expect(found).not.toContain('fs/staged');
      expect(found).not.toContain('fs/staged-other');
    }
  });

  it('is found by the Context list asking for staged items, and by a person\'s search within its plan', async () => {
    const { names } = await rig();
    expect(await names({ off: true, filters: [{ field: 'status', op: 'is', value: 'staged' }] })).toEqual(['fs/staged', 'fs/staged-other']);
    expect(await names({ text: 'rota', plan: PLAN })).toEqual(['fs/linked', 'fs/staged']);
    expect(await names({ plan: PLAN })).toEqual(['fs/linked', 'fs/staged']);
    expect(await names({ text: 'rota', plan: OTHER_PLAN })).toEqual(['fs/staged-other']);
    expect(await names({ text: 'rota', plan: mintId('run') })).toEqual([]);
  });

  it('is never given to a model, even within its plan', async () => {
    const { names } = await rig();
    expect(await names({ text: 'rota', plan: PLAN }, true)).toEqual(['fs/linked']);
    expect(await names({ off: true, filters: [{ field: 'status', op: 'is', value: 'staged' }] }, true)).toEqual([]);
  });

  it('narrows to groups and the groups under them', async () => {
    const { names } = await rig();
    expect(await names({ text: 'rota', groups: ['shared'] })).toEqual(['fs/on']);
    expect(await names({ text: 'rota', groups: ['people'] })).toEqual(['fs/mine']);
  });
});

describe('a staged item for models and the background jobs', () => {
  it('is off for choosing, crawling and loading, and injected nowhere', async () => {
    const { records, catalog, store } = await rig();
    const staged = records.find((record) => record.name === 'fs/staged');
    if (staged === undefined) throw new Error('no staged item');
    // the contextor chooses and crawls only what is on (`contextOff`); ctx_get and ctx_load read what a model may see
    expect(contextOff(staged)).toBe(true);
    expect(modelSeesContext(staged)).toBe(false);
    expect(await withImports(catalog, ['fs/on', 'fs/staged'])).toEqual(['fs/on']);
    expect((await listInjections(store, { context: staged.name })).every((injection) => injection.off)).toBe(true);
  });

  it('is never in the metadata job, the duplicate check or Review, even when flagged', async () => {
    const { records } = await rig();
    const staged = records.find((record) => record.name === 'fs/staged');
    if (staged === undefined) throw new Error('no staged item');
    const flagged: ContextRecord = { ...staged, duplicate: { of: QualifiedName.parse('fs/on'), reason: 'Same', at: 1 }, contradiction: { of: QualifiedName.parse('fs/on'), reason: 'Differs', at: 1 } };
    expect([needsMetadata(flagged), needsCheck(flagged), reviewKinds(flagged)]).toEqual([false, false, []]);
    expect(contextWork(flagged)).toEqual({ wantsMetadata: false, wantsCheck: false, inReview: false });
  });
});

describe('a staged item and the hub\'s views', () => {
  const SECRET = 'PEOPLE-ONLY-NOTE-7f3a';

  async function staged() {
    const r = await resourcesRig({ owners: true });
    const name = QualifiedName.parse('hub/plan.s-1a2b3c4d');
    const group = personGroupId(ALICE);
    const record: ContextRecord = {
      name, system: SystemName.parse('hub'), owner: ALICE, group, createdBy: ALICE, origin: { type: 'plan', plan: PLAN, research: mintId('run'), sources: [{ type: 'person', by: ALICE, at: 1 }] },
      decl: { name: 'plan.s-1a2b3c4d', title: 'Export limit', description: 'Export limit', content: 'At most 10,000 rows.', question: 'How many rows can an export hold?', imports: [], fns: [], suggestFns: [], suggest: 'none', visible: 'both', tags: [] },
      status: 'staged', mentions: { context: [], fns: [] }, stale: false, updatedAt: 1, duplicate: { of: QualifiedName.parse('hub/other'), reason: 'x', at: 1 },
    };
    await r.owners.persist(record, 'create', { by: ALICE });
    const notes = ContextNotes.parse({
      v: 1, question: { why: SECRET }, staged: { quotes: [SECRET], check: { class: 'new', matches: [], by: 'decide', model: 'm', at: 1, contentHash: 'h' } }, updatedAt: 1, by: ALICE,
    });
    await r.store.table('contextNotes').put({ name, plan: PLAN, notes, updatedAt: 1 });
    return { ...r, name, group, record };
  }

  it('is never in Review or a group\'s export', async () => {
    const r = await staged();
    const page = await r.questions.review.review({}, { actor: ALICE, admin: true });
    expect(page.items.map((entry) => entry.item.name)).not.toContain(r.name);
    const exported = await r.folders.export({ group: r.group }, { actor: ALICE });
    expect(exported.files.map((file) => file.text).join('\n')).not.toContain('At most 10,000 rows.');
  });

  it('keeps its notes out of its index items and every view of the record, staged or approved', async () => {
    const r = await staged();
    for (const status of ['staged', 'active'] as const) {
      const now = await r.store.table('context').get(r.name);
      if (now === undefined) throw new Error('gone');
      if (now.status !== status) await r.store.table('context').put({ ...now, status });
      const record = await r.store.table('context').get(r.name);
      const views: ReadonlyArray<readonly [string, unknown]> = [
        ['index items', contextIndexItems(r.name, record?.decl ?? now.decl, now.system)],
        ['indexed', [...r.indexer.items.values()]],
        ['record', record],
        ['item view', await r.context.item(r.name, { actor: ALICE })],
        ['metadata view', await r.questions.review.metadata(r.name, { actor: ALICE, admin: true })],
        ['history', await r.owners.historyPage({ name: r.name }, { actor: ALICE })],
      ];
      for (const [what, view] of views) expect(JSON.stringify(view), `${what} (${status})`).not.toContain(SECRET);
    }
  });
});
