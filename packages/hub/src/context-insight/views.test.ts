/**
 * The Context page's other views on a real store (`views.ts`): a vote on an answer reaches the items it loaded by name
 * and is refused for someone else's chat; Review's "looked at" for managers; health over items not yet placed in a
 * group and gaps grouped by topic; test questions saved, run (each compared with the one before) and removed; the
 * Contributors tab's measures by people and their agents; and a scope's items as a JSON lines dataset.
 */
import { describe, expect, it } from 'vitest';
import {
  ActorId, ContextChangeId, ContextFeedbackId, ContextProposalId, ContextTestId, ContextTraceId, QualifiedName, RunId, SessionId, TurnId, type ContextChangeRecord, type ContextGroupView,
  type ContextProposalRecord, type ContextRecord, type ContextTrace, FnSearchHit, type Session,
} from '@fnloom/core';
import { RecordingBus, memoryLog, testStore } from '../testing.ts';
import { LedgerSpend } from '../execution/spend.ts';
import { ALICE_INFO } from '../execution/testing.ts';
import { makeRun } from '../chat/testing.ts';
import { contextRecord } from '../contextor/testing.ts';
import type { HubStore } from '../store/index.ts';
import { openScope } from '../access/index.ts';
import { ContextInsight } from './index.ts';

const ADA = ActorId.parse('act_ada');
const BOB = ActorId.parse('act_bob');
const CAL = ActorId.parse('act_cal');
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 4, 12);
const TURN = TurnId.parse('trn_1');
const SESSION = SessionId.parse('ses_1');
const q = (name: string): QualifiedName => QualifiedName.parse(name);

const view = (id: string, level: ContextGroupView['level'], parent?: string): ContextGroupView => ({
  id, name: id, ...(parent === undefined ? {} : { parent }), owner: ADA, level, path: parent === undefined ? [id] : [parent, id], items: 0, proposals: 0, wellKnown: false,
});

const hit = (name: string): FnSearchHit => FnSearchHit.parse({ item: 'context', name: q(name), system: 'memory', description: `About ${name}.`, available: true });

async function rig(level: ContextGroupView['level'] = 'manage', options: { found?: string[] } = {}) {
  const store = await testStore();
  let n = 0;
  const groups = [view('shared', level), view('grp_hr', level, 'shared'), view('documents', 'view')];
  const insight = new ContextInsight({
    store, clock: () => NOW, log: memoryLog().log, bus: new RecordingBus(), days: 14, spend: () => new LedgerSpend(store), random: () => String(++n),
    owners: () => ({ tree: () => Promise.resolve({ groups }) }),
    catalog: () => ({ context: () => Promise.resolve(undefined) }), decider: () => ({ model: () => Promise.resolve({ problem: 'No decision model here.' }), ask: () => Promise.reject(new Error('none')) }),
    search: () => ({ search: () => Promise.resolve({ items: (options.found ?? []).map(hit) }) }), access: (actor) => Promise.resolve(openScope(actor)),
    llm: () => ({ chat: () => Promise.reject(new Error('unused')) }), explainModel: () => Promise.resolve(undefined),
  });
  return { store, insight };
}

async function turnIn(store: HubStore, owner: ActorId): Promise<void> {
  await store.table('turns').put({
    id: TURN, actor: owner, user: { ...ALICE_INFO, id: owner }, time: { now: 0, timeZone: 'UTC', local: '' }, status: 'done',
    limits: { priority: 'interactive', priorityFrom: { default: 'hub' }, turn: { cost: 1, time: 1 }, budgets: [] }, cost: 0, errors: 'feed-back', createdAt: 0,
  });
  const chat: Session = {
    id: SESSION, title: 'Plans', owner, agent: q('hub/chat'), participants: [{ actor: CAL, role: 'member', notify: 'all', joinedAt: 1 }], systems: 'all', tools: [], context: [], status: 'idle',
    transcript: [], createdAt: 1, updatedAt: 1, archived: false,
  };
  await store.table('sessions').put(chat);
  await store.table('runs').insert(makeRun({ id: RunId.parse('run_load'), fn: q('hub/ctx_load'), turn: TURN, actor: owner, session: SESSION, outcome: { status: 'done', result: { loaded: ['memory/pay', 'memory/leave'] } } }));
  await store.table('runs').insert(makeRun({ id: RunId.parse('run_other'), fn: q('fs/read'), turn: TURN, actor: owner, session: SESSION, outcome: { status: 'done', result: { loaded: ['memory/not-context'] } } }));
}

describe('votes on answers', () => {
  it('reach the items an answer loaded by name, for its chat’s owner and people, and no one else', async () => {
    const { store, insight } = await rig();
    await expect(insight.views.vote({ turn: TURN, vote: 'up' }, { actor: ADA, admin: false })).rejects.toMatchObject({ status: 404 });
    await turnIn(store, ADA);
    const up = await insight.views.vote({ turn: TURN, vote: 'up' }, { actor: ADA, admin: false });
    expect(up.items).toEqual(['memory/pay', 'memory/leave']);
    expect((await insight.usage.of([q('memory/pay')], 90))[0]).toMatchObject({ liked: 1 });
    // the same vote again counts once
    await insight.views.vote({ turn: TURN, vote: 'up' }, { actor: ADA, admin: false });
    expect((await insight.usage.of([q('memory/pay')], 90))[0]).toMatchObject({ liked: 1 });
    // someone in the chat may vote; someone else may not, unless an admin
    await expect(insight.views.vote({ turn: TURN, vote: 'down' }, { actor: CAL, admin: false })).resolves.toMatchObject({ items: ['memory/pay', 'memory/leave'] });
    await expect(insight.views.vote({ turn: TURN, vote: 'down' }, { actor: BOB, admin: false })).rejects.toMatchObject({ status: 404 });
    await expect(insight.views.vote({ turn: TURN, vote: 'down' }, { actor: BOB, admin: true })).resolves.toBeDefined();
  });

  it('are looked at in Review by a manager of a group the answer used, or an admin', async () => {
    const { store, insight } = await rig('view');
    await store.table('context').put({ ...contextRecord(q('memory/pay')), group: 'grp_hr' });
    await store.table('contextFeedback').put({ id: ContextFeedbackId.parse('cfb_1'), turn: TURN, by: ADA, vote: 'down', items: [q('memory/pay'), q('memory/gone')], at: NOW });
    expect(await insight.views.reviewed(ContextFeedbackId.parse('cfb_none'), { actor: ADA, admin: false })).toEqual({ ok: false });
    await expect(insight.views.reviewed(ContextFeedbackId.parse('cfb_1'), { actor: BOB, admin: false })).rejects.toMatchObject({ status: 403 });
    expect(await insight.views.reviewed(ContextFeedbackId.parse('cfb_1'), { actor: BOB, admin: true })).toEqual({ ok: true });
    expect((await store.table('contextFeedback').get(ContextFeedbackId.parse('cfb_1')))?.reviewed).toBe(true);
    const managed = await rig('manage');
    await managed.store.table('context').put({ ...contextRecord(q('memory/pay')), group: 'grp_hr' });
    await managed.store.table('contextFeedback').put({ id: ContextFeedbackId.parse('cfb_2'), turn: TURN, by: ADA, vote: 'down', items: [q('memory/pay')], at: NOW });
    expect(await managed.insight.views.reviewed(ContextFeedbackId.parse('cfb_2'), { actor: BOB, admin: false })).toEqual({ ok: true });
    // open ones only: the looked-at vote is left out
    expect((await managed.insight.views.feedback({ open: true }, { actor: BOB, admin: false })).items).toEqual([]);
  });
});

describe('health', () => {
  it('counts items not yet placed in a group with the placed ones, and groups the questions that found nothing by topic', async () => {
    const { store, insight } = await rig();
    // an everyone memory with no group yet lives in shared; one placed in grp_hr is past its date
    const loose: ContextRecord = { ...contextRecord(q('memory/loose'), { origin: { type: 'memory', scope: { to: 'everyone' }, author: ADA } }), updatedAt: NOW - 200 * DAY, wantsMetadata: true };
    await store.table('context').putAll([loose, { ...contextRecord(q('memory/pay')), group: 'grp_hr', updatedAt: NOW - DAY, validUntil: NOW - 1 }]);
    await insight.usage.bump('loaded', [q('memory/loose')]);
    const trace = (id: string, text: string | undefined, fields: Partial<ContextTrace> = {}): ContextTrace => ({
      id: ContextTraceId.parse(id), kind: 'search', status: 'done', by: ADA, ...(text === undefined ? {} : { text }), nodes: [], calls: [], cost: 0, tokens: 0, ms: 0, at: NOW - 10, until: NOW + DAY, ...fields,
    });
    await store.table('contextTraces').putAll([
      trace('ctr_1', 'Where do visitors park?', { group: 'shared' }),
      trace('ctr_2', 'visitors park where', { group: 'grp_hr', at: NOW - 5 }),
      trace('ctr_3', 'Where do visitors park?', { group: 'shared', at: NOW - 20 }),
      trace('ctr_4', 'holiday pay', { group: 'shared', nodes: [{ id: 'n', name: q('memory/pay'), depth: 0, via: 'start', loaded: true }] }),
      trace('ctr_5', '   ', { group: 'shared' }),
      trace('ctr_6', 'an', { group: 'shared' }),
      trace('ctr_7', 'printer toner', {}),
    ]);
    const health = await insight.views.health({ group: 'shared' }, { actor: ADA, admin: false });
    expect(health).toMatchObject({ items: 2, due: 1, old: 1, unused: 1, newest: NOW - DAY, oldest: NOW - 200 * DAY });
    expect(health.gaps.map((gap) => [gap.topic, gap.count, gap.questions])).toEqual([['park visitors', 3, ['Where do visitors park?', 'visitors park where']], ['an', 1, ['an']]]);
    expect(health.gaps[0]).toMatchObject({ lastAt: NOW - 5, traces: ['ctr_1', 'ctr_2', 'ctr_3'] });
    // every group (an admin's): also the questions asked for no group
    const all = await insight.views.health({}, { actor: ADA, admin: true });
    expect(all.gaps.map((gap) => gap.topic)).toContain('printer toner');
    // an empty scope has no newest or oldest
    const empty = await rig();
    expect(await empty.insight.views.health({ group: 'grp_hr' }, { actor: ADA, admin: false })).toMatchObject({ items: 0, unused: 0 });
    expect((await empty.insight.views.health({ group: 'grp_hr' }, { actor: ADA, admin: false })).newest).toBeUndefined();
  });
});

describe('test questions', () => {
  it('are saved by someone who can add, run against what they expect (each run kept with the one before), and removed', async () => {
    const { store, insight } = await rig('manage', { found: ['memory/pay', 'memory/leave'] });
    await expect(insight.views.saveTest({ group: 'nowhere', question: 'x', expected: [q('memory/pay')] }, { actor: ADA, admin: false })).rejects.toMatchObject({ status: 404 });
    const pay = await insight.views.saveTest({ group: 'shared', question: '  What is holiday pay?  ', expected: [q('memory/pay'), q('memory/pay')] }, { actor: ADA, admin: false });
    expect(pay).toMatchObject({ group: 'shared', question: 'What is holiday pay?', expected: ['memory/pay'], by: ADA, createdAt: NOW });
    const edited = await insight.views.saveTest({ id: pay.id, group: 'shared', question: 'Holiday pay?', expected: [q('memory/pay')] }, { actor: BOB, admin: false });
    expect(edited).toMatchObject({ id: pay.id, question: 'Holiday pay?', by: ADA });
    const crawl = await insight.views.saveTest({ group: 'grp_hr', question: 'Sick leave?', expected: [q('memory/sick')], crawl: true }, { actor: ADA, admin: false });
    expect((await insight.views.tests({ group: 'shared' }, { actor: ADA, admin: false })).tests.map((one) => one.id)).toEqual([pay.id, crawl.id]);

    const first = await insight.views.runTests({ group: 'shared' }, { actor: ADA, admin: false }, new AbortController().signal);
    expect(first.tests.map((one) => [one.question, one.last?.passed, one.last?.missing])).toEqual([['Holiday pay?', true, []], ['Sick leave?', false, ['memory/sick']]]);
    expect(first.tests[0]?.last?.found).toEqual(['memory/pay', 'memory/leave']);
    expect(first.tests[0]?.before).toBeUndefined();
    // the crawl needs a decision model there is none of: the run failed, so it did not pass
    expect((await store.table('contextTraces').get(ContextTraceId.parse(first.tests[1]?.last?.trace ?? 'ctr_x')))?.status).toBe('failed');
    const again = await insight.views.runTests({ group: 'shared', ids: [pay.id] }, { actor: ADA, admin: false }, new AbortController().signal);
    expect(again.tests).toHaveLength(1);
    expect(again.tests[0]?.before).toEqual(first.tests[0]?.last);

    expect(await insight.views.removeTest(ContextTestId.parse('ctq_none'), { actor: ADA, admin: false })).toEqual({ removed: false });
    expect(await insight.views.removeTest(pay.id, { actor: ADA, admin: false })).toEqual({ removed: true });
  });

  it('are refused to someone who only views, and removed only by a manager or whoever saved them', async () => {
    const viewer = await rig('view');
    await expect(viewer.insight.views.saveTest({ group: 'shared', question: 'x', expected: [q('memory/pay')] }, { actor: BOB, admin: false })).rejects.toMatchObject({ status: 403 });
    const adder = await rig('add');
    const saved = await adder.insight.views.saveTest({ group: 'shared', question: 'x', expected: [q('memory/pay')] }, { actor: ADA, admin: false });
    await expect(adder.insight.views.removeTest(saved.id, { actor: BOB, admin: false })).rejects.toMatchObject({ status: 403 });
    expect(await adder.insight.views.removeTest(saved.id, { actor: ADA, admin: false })).toEqual({ removed: true });
  });
});

describe('the Contributors tab and the dataset', () => {
  let changes = 0;
  const change = (name: string, action: ContextChangeRecord['action'], by: ActorId, at: number, run?: string): ContextChangeRecord => ({
    id: ContextChangeId.parse(`cch_${String(++changes)}`), name: q(name), action, by, number: changes, at, group: 'shared', ...(run === undefined ? {} : { run: RunId.parse(run) }),
  });
  const proposal = (id: string, fields: Partial<ContextProposalRecord>): ContextProposalRecord => ({
    id: ContextProposalId.parse(id), kind: 'edit', status: 'open', group: 'shared', items: [q('memory/pay')], changes: [], by: BOB, reason: 'r', createdAt: NOW - DAY, ...fields,
  });

  it('counts what people and their agents added and edited, their proposals, problems found in what they made, uses and survival', async () => {
    const { store, insight } = await rig();
    const loose: ContextRecord = { ...contextRecord(q('memory/loose'), { origin: { type: 'memory', scope: { to: 'everyone' }, author: BOB } }), status: 'hidden' };
    await store.table('context').putAll([{ ...contextRecord(q('memory/pay')), group: 'shared' }, { ...contextRecord(q('memory/agent')), group: 'grp_hr' }, loose]);
    await store.table('contextChanges').putAll([
      change('memory/pay', 'create', ADA, NOW - 100 * DAY), change('memory/pay', 'import', BOB, NOW - 120 * DAY),
      change('memory/agent', 'create', ADA, NOW - 40 * DAY, 'run_1'), change('memory/loose', 'create', BOB, NOW - 10 * DAY),
      change('memory/pay', 'edit', ADA, NOW - DAY), change('memory/agent', 'merge', ADA, NOW - DAY, 'run_2'), change('memory/loose', 'split', BOB, NOW - DAY),
    ]);
    await store.table('contextProposals').putAll([
      proposal('cpr_1', { status: 'accepted', kind: 'contradiction', items: [q('memory/pay'), q('memory/agent')] }),
      proposal('cpr_2', { status: 'rejected', run: RunId.parse('run_3'), sweep: true, items: [q('memory/unknown')] }),
      proposal('cpr_3', {}),
    ]);
    await insight.usage.bump('loaded', [q('memory/pay')]);
    const { rows } = await insight.views.contributors({ group: 'shared', days: 30 }, { actor: ADA, admin: false });
    const byKey = Object.fromEntries(rows.map((one) => [`${one.actor}:${one.agent ? 'agent' : 'person'}`, one]));
    expect(byKey[`${BOB}:person`]).toMatchObject({ added: 2, edited: 0, proposals: { made: 2, accepted: 1 }, acceptance: 1 });
    expect(byKey[`${BOB}:agent`]).toMatchObject({ proposals: { made: 1, rejected: 1 }, acceptance: 0 });
    // the pay item's first create or import is Bob's (older than Ada's create): its use and the contradiction found in it are his
    expect(byKey[`${BOB}:person`]?.usage).toBe(1);
    expect(byKey[`${BOB}:person`]?.problems).toBe(1);
    expect(byKey[`${ADA}:agent`]).toMatchObject({ edited: 1, problems: 1, survival30: 1 });
    expect(byKey[`${ADA}:agent`]?.survival90).toBeUndefined();
    expect(byKey[`${ADA}:person`]).toMatchObject({ edited: 1 });
    // a viewer is refused
    const viewer = await rig('view');
    await expect(viewer.insight.views.contributors({ group: 'shared', days: 30 }, { actor: BOB, admin: false })).rejects.toMatchObject({ status: 403, code: 'NO_MANAGE' });
  });

  it('exports a scope’s active items as JSON lines', async () => {
    const { store, insight } = await rig();
    expect(await insight.views.dataset({ group: 'grp_hr' }, { actor: ADA, admin: false })).toEqual({ jsonl: '', items: 0 });
    await store.table('context').putAll([
      { ...contextRecord(q('memory/pay'), { title: 'Pay', question: 'How much?', when: 'asked', content: 'Twice a month.', tags: ['hr'] }), group: 'grp_hr', updatedAt: 5 },
      { ...contextRecord(q('memory/old')), group: 'grp_hr', status: 'hidden' },
      { ...contextRecord(q('memory/bare')), group: 'grp_hr', updatedAt: 6 },
    ]);
    const out = await insight.views.dataset({ group: 'shared' }, { actor: ADA, admin: false });
    expect(out.items).toBe(2);
    const lines = out.jsonl.trimEnd().split('\n').map((line): unknown => JSON.parse(line));
    expect(lines).toContainEqual({ name: 'memory/pay', group: 'grp_hr', title: 'Pay', question: 'How much?', when: 'asked', text: 'Twice a month.', tags: ['hr'], updatedAt: 5 });
    expect(lines).toContainEqual({ name: 'memory/bare', group: 'grp_hr', title: 'About memory/bare.', question: null, when: null, text: 'About memory/bare.', tags: [], updatedAt: 6 });
    expect(out.jsonl.endsWith('\n')).toBe(true);
  });
});
