/**
 * The context insight endpoints: each runs the insight service as the signed-in person (an admin or not), and a saved
 * trace is only shown to who may read it: its author, a person in its chat, a manager of its group, or an admin.
 */
import { describe, expect, it } from 'vitest';
import {
  ContextFeedbackId, ContextTestId, ContextTraceId, mintId, QualifiedName, SessionId, type ActorId, type ContextCostsView, type ContextGroupView, type ContextHealthView, type ContextTestRecord, type ContextTrace, type ContextTraceSummary, type ContextTracesPage, type Tokens,
} from '@fnloom/core';
import { ScryptHasher } from '../hash.ts';
import { fake, rig, severalPeople, testSettings, webRig, type Fakes } from '../testing/rig.ts';
import type { ContextInsight } from '../../context-insight/index.ts';

type Insight = ContextInsight;

const trace = (id: string, by: ActorId, fields: Partial<ContextTrace> = {}): ContextTrace => ({
  id: ContextTraceId.parse(id), kind: 'search', status: 'done', by, nodes: [], calls: [], cost: 0, tokens: 0, ms: 1, at: 1, until: 2, ...fields,
});

const summary = (one: ContextTrace): ContextTraceSummary => ({
  id: one.id, kind: one.kind, status: one.status, by: one.by, group: one.group, session: one.session, cost: one.cost, tokens: one.tokens, ms: one.ms, at: one.at, hits: 0, kept: 0, loaded: 0,
});

const group = (id: string, owner: ActorId, level: ContextGroupView['level']): ContextGroupView => ({ id, name: id, owner, level, path: [id], items: 0, proposals: 0, wellKnown: false });

/** A hub for several people with these fakes, its admin and a member signed in. */
async function people(fakes: Fakes) {
  const r = await rig(fakes, testSettings(), { capabilities: severalPeople() });
  const web = await webRig(r);
  const adminTokens = await web.admin();
  const id = mintId('actor');
  await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
  await r.store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
  const member: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });
  return { r, web, admin: web.as(adminTokens), adminId: adminTokens.user.id, member: web.as(member), memberId: id };
}

describe('the context insight endpoints', () => {
  it('pass each call to the insight service as the person who asked', async () => {
    const calls: unknown[][] = [];
    const seen = <T>(name: string, value: T) => (...args: unknown[]): Promise<T> => {
      // the abort signal a long run gets is not compared, only that there is one
      calls.push([name, ...args.map((arg) => (arg instanceof AbortSignal ? 'signal' : arg))]);
      return Promise.resolve(value);
    };
    const done = trace('ctr_test', mintId('actor'));
    const tests = { tests: [] };
    const budget = { removed: true };
    const costs: ContextCostsView = {
      from: 1, to: 2, total: 0.5, previous: 0, calls: 3, computeMs: 9, stack: 'op', series: [], keys: [],
      by: { op: [], source: [], owner: [], group: [], model: [], actor: [] }, top: { items: [], files: [], sources: [] }, perUseful: [], budgets: [], receipts: [],
    };
    const health: ContextHealthView = { items: 4, due: 1, old: 0, stale: 2, unused: 0, gaps: [], crossSource: [] };
    const saved: ContextTestRecord = { id: ContextTestId.parse('ctq_1'), group: 'g1', question: 'where?', expected: [QualifiedName.parse('hub/notes')], by: mintId('actor'), createdAt: 1 };
    const insight: Partial<Insight> = {
      tracer: fake<Insight['tracer']>('tracer', { test: seen('test', done) }),
      costs: fake<Insight['costs']>('costs', { view: seen('costs', costs) }),
      activity: fake<Insight['activity']>('activity', { view: seen('activity', { entries: [], more: false }) }),
      usage: fake<Insight['usage']>('usage', { of: seen('usage', []) }),
      views: fake<Insight['views']>('views', {
        health: seen('health', health),
        vote: seen('vote', { id: ContextFeedbackId.parse('cfb_1'), items: [] }),
        feedback: seen('feedback', { items: [] }),
        reviewed: seen('reviewed', { ok: true }),
        tests: seen('tests', tests),
        saveTest: seen('saveTest', saved),
        removeTest: seen('removeTest', { removed: true }),
        runTests: seen('runTests', tests),
        contributors: seen('contributors', { rows: [], from: 1, to: 2 }),
        dataset: seen('dataset', { jsonl: '', items: 0 }),
      }),
      budgets: fake<Insight['budgets']>('budgets', {
        set: seen('set', budget), clear: seen('clear', budget), prefs: seen('prefs', { justThisGroup: true }), setPrefs: seen('setPrefs', { justThisGroup: false }),
      }),
    };
    const { web, admin, adminId, member, memberId } = await people({ resources: { insight } });
    const asAdmin = { actor: adminId, admin: true };
    const asMember = { actor: memberId, admin: false };
    const name = QualifiedName.parse('hub/notes');

    expect(await web.client.call('traceContext', { text: 'pets' }, member)).toMatchObject({ id: 'ctr_test' });
    expect(await web.client.call('contextCosts', { group: 'g1' }, admin)).toEqual(costs);
    expect(await web.client.call('contextActivity', {}, member)).toEqual({ entries: [], more: false });
    expect(await web.client.call('contextHealth', {}, admin)).toEqual(health);
    expect(await web.client.call('contextUsage', { names: [name] }, member)).toEqual({ items: [] });
    expect(await web.client.call('voteAnswer', { turn: 'trn_1', vote: 'down' }, member)).toEqual({ id: 'cfb_1', items: [] });
    expect(await web.client.call('contextFeedback', { open: true }, admin)).toEqual({ items: [] });
    expect(await web.client.call('feedbackReviewed', { id: 'cfb_9' }, admin)).toEqual({ ok: true });
    expect(await web.client.call('contextTests', { group: 'g1' }, member)).toEqual(tests);
    expect(await web.client.call('saveContextTest', { group: 'g1', question: 'where?', expected: [name] }, member)).toEqual(saved);
    expect(await web.client.call('removeContextTest', { id: 'ctq_2' }, member)).toEqual({ removed: true });
    expect(await web.client.call('runContextTests', { ids: ['ctq_3'] }, admin)).toEqual(tests);
    expect(await web.client.call('contextContributors', {}, member)).toEqual({ rows: [], from: 1, to: 2 });
    expect(await web.client.call('exportContextDataset', { group: 'g1' }, admin)).toEqual({ jsonl: '', items: 0 });
    expect(await web.client.call('setContextBudget', { group: 'g1', maxCost: 5 }, admin)).toEqual(budget);
    expect(await web.client.call('clearContextBudget', { group: 'g1' }, admin)).toEqual(budget);
    expect(await web.client.call('contextPrefs', {}, member)).toEqual({ justThisGroup: true });
    expect(await web.client.call('setContextPrefs', { justThisGroup: false }, member)).toEqual({ justThisGroup: false });

    const byName = new Map(calls.map(([key, ...rest]) => [key, rest]));
    expect(byName.get('test')).toEqual([expect.objectContaining({ text: 'pets' }), asMember, 'signal']);
    expect(byName.get('costs')).toEqual([expect.objectContaining({ group: 'g1' }), asAdmin]);
    expect(byName.get('activity')?.[1]).toEqual(asMember);
    expect(byName.get('health')?.[1]).toEqual(asAdmin);
    // usage takes the names and the window (90 days unless asked), not the person
    expect(byName.get('usage')).toEqual([[name], 90]);
    expect(byName.get('vote')).toEqual([{ turn: 'trn_1', vote: 'down' }, asMember]);
    expect(byName.get('feedback')?.[1]).toEqual(asAdmin);
    expect(byName.get('reviewed')).toEqual(['cfb_9', asAdmin]);
    expect(byName.get('tests')?.[1]).toEqual(asMember);
    expect(byName.get('saveTest')).toEqual([expect.objectContaining({ group: 'g1', question: 'where?' }), asMember]);
    expect(byName.get('removeTest')).toEqual(['ctq_2', asMember]);
    expect(byName.get('runTests')).toEqual([{ ids: ['ctq_3'] }, asAdmin, 'signal']);
    expect(byName.get('contributors')?.[1]).toEqual(asMember);
    expect(byName.get('dataset')).toEqual([{ group: 'g1' }, asAdmin]);
    expect(byName.get('set')).toEqual([expect.objectContaining({ group: 'g1', maxCost: 5 }), asAdmin]);
    expect(byName.get('clear')).toEqual([{ group: 'g1' }, asAdmin]);
    // a person's page choices are kept by their id alone
    expect(byName.get('prefs')).toEqual([memberId]);
    expect(byName.get('setPrefs')).toEqual([{ justThisGroup: false }, memberId]);
  });

  it('shows a saved trace to its author, its chat, its group’s managers and admins, and to no one else', async () => {
    const tree: ContextGroupView[] = [];
    const { r, web, admin, member, memberId, adminId } = await people({
      resources: { owners: { tree: () => Promise.resolve({ groups: tree }) } },
    });
    const traces = r.store.table('contextTraces');
    const stranger = mintId('actor');
    tree.push(group('managed', adminId, 'manage'), group('viewed', adminId, 'view'));
    await traces.insert(trace('ctr_mine', memberId));
    await traces.insert(trace('ctr_other', stranger));
    await traces.insert(trace('ctr_chat', stranger, { session: SessionId.parse('ses_shared') }));
    await traces.insert(trace('ctr_lonely', stranger, { session: SessionId.parse('ses_gone') }));
    await traces.insert(trace('ctr_managed', stranger, { group: 'managed' }));
    await traces.insert(trace('ctr_viewed', stranger, { group: 'viewed' }));
    await traces.insert(trace('ctr_hidden', stranger, { group: 'unknown' }));
    await r.store.table('sessions').insert({
      id: SessionId.parse('ses_shared'), title: 'Shared', owner: stranger, agent: QualifiedName.parse('hub/chat'), participants: [{ actor: memberId, role: 'member', notify: 'all', joinedAt: 1 }],
      systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 1, updatedAt: 1, archived: false,
    });

    const read = (id: string, as = member) => web.client.call('contextTrace', { id: ContextTraceId.parse(id) }, as);
    expect((await read('ctr_mine')).id).toBe('ctr_mine');
    expect((await read('ctr_chat')).id).toBe('ctr_chat');
    expect((await read('ctr_managed')).id).toBe('ctr_managed');
    for (const id of ['ctr_other', 'ctr_lonely', 'ctr_viewed', 'ctr_hidden', 'ctr_missing']) {
      await expect(read(id)).rejects.toMatchObject({ status: 404 });
    }
    // an admin reads any
    expect((await read('ctr_other', admin)).id).toBe('ctr_other');
  });

  it('lists only the traces a person may read, reading each chat and the managed groups once', async () => {
    const stranger = mintId('actor');
    let treeReads = 0;
    const candidates: ContextTrace[] = [];
    const { r, web, admin, member, memberId, adminId } = await people({
      resources: {
        owners: { tree: () => { treeReads += 1; return Promise.resolve({ groups: [group('managed', adminId, 'manage'), group('viewed', adminId, 'add')] }); } },
        insight: {
          tracer: fake<Insight['tracer']>('tracer', {
            list: async (_query, _who, may) => {
              const items = [];
              for (const one of candidates) { if (await may(one)) items.push({ ...summary(one) }); }
              return { items };
            },
          }),
        },
      },
    });
    await r.store.table('sessions').insert({
      id: SessionId.parse('ses_owned'), title: 'Owned', owner: memberId, agent: QualifiedName.parse('hub/chat'), participants: [],
      systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 1, updatedAt: 1, archived: false,
    });
    candidates.push(
      trace('ctr_mine', memberId),
      trace('ctr_chat1', stranger, { session: SessionId.parse('ses_owned') }),
      trace('ctr_chat2', stranger, { session: SessionId.parse('ses_owned') }),
      trace('ctr_nochat', stranger, { session: SessionId.parse('ses_none') }),
      trace('ctr_nogroup', stranger),
      trace('ctr_managed', stranger, { group: 'managed' }),
      trace('ctr_viewed', stranger, { group: 'viewed' }),
      trace('ctr_nochat_managed', stranger, { session: SessionId.parse('ses_none'), group: 'managed' }),
    );
    const ids = (page: ContextTracesPage) => page.items.map((one) => one.id);
    expect(ids(await web.client.call('contextTraces', {}, member))).toEqual(['ctr_mine', 'ctr_chat1', 'ctr_chat2', 'ctr_managed', 'ctr_nochat_managed']);
    // the managed groups came from one read of the tree
    expect(treeReads).toBe(1);
    expect(ids(await web.client.call('contextTraces', {}, admin))).toHaveLength(candidates.length);
    expect(treeReads).toBe(1);
  });
});
