import {
  ActorId, BudgetId, LedgerId, mintId, RunId, SessionId, SystemName, TurnId, type BudgetRule, type ResolvedLimits, type Run, type Turn,
} from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ReadCountingStore, RecordingBus, testStore } from '../testing.ts';
import type { CallSite } from './index.ts';
import { coversSite, HubLedger, TURN_CAP } from './ledger.ts';
import { budgetLabel, hubWorkSpend, LedgerSpend } from './spend.ts';
import { ALICE_INFO, testSettings } from './testing.ts';

const ADA = ALICE_INFO.id;
const BOB = ActorId.parse('act_bob');
const ENG = ActorId.parse('act_eng');
const SES = SessionId.parse('ses_1');
const RUN = RunId.parse('run_1');
const TRN = TurnId.parse('trn_1');

function limits(budgets: BudgetRule[], turnCost = 1): ResolvedLimits {
  return { priority: 'interactive', priorityFrom: { default: 'hub' }, turn: { cost: turnCost, time: 60_000 }, budgets: budgets.map((b) => ({ rule: b.id, scope: b.target, remaining: b.maxCost })) };
}

async function world(rules: BudgetRule[] = []) {
  const store = await testStore();
  const time = { now: 10_000_000 };
  let n = 0;
  const bus = new RecordingBus();
  const ledger = new HubLedger({ store, bus, clock: () => time.now, random: () => `${++n}`, settings: testSettings() }, new LedgerSpend(store));
  const turn: Turn = {
    id: TRN, session: SES, actor: ADA, user: ALICE_INFO, time: { now: 0, timeZone: 'UTC', local: '' }, status: 'running', limits: limits(rules), cost: 0, errors: 'feed-back', createdAt: 0,
  };
  await store.table('turns').insert(turn);
  const run: Run = {
    id: RUN, fn: 'tools/helper', fnVersion: 'v1', kind: 'hub/llm', system: SystemName.parse('hub'),
    root: RUN, turn: TRN, session: SES, key: 'k', actor: ADA, caller: ADA, args: {}, status: 'running', allowed: { cancel: true, pause: false, background: false },
    cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 0,
  };
  await store.table('runs').insert(run);
  for (const rule of rules) await store.table('budgets').insert(rule);
  return { store, time, ledger, bus };
}

let n = 0;
const budget = (target: BudgetRule['target'], values: Partial<BudgetRule> = {}): BudgetRule => ({
  id: BudgetId.parse(`bgt_${++n}`), target, period: 'all-time', maxCost: 1, onLimit: 'refuse', setBy: ADA, ...values,
});
/** Where the test's calls are made. */
const SITE: CallSite = { fn: 'tools/helper', model: 'm', system: SystemName.parse('tools') };
const line = (cost: number, at: number, extra: { actor?: ActorId; session?: SessionId } = {}) => ({
  cost, at, tokens: 1, actor: extra.actor ?? ADA, fn: 'fs/read' as const, run: RUN, ...(extra.session === undefined ? {} : { session: extra.session }),
});

describe('the ledger', () => {
  it('holds estimates against the turn cap, so concurrent calls see each other, and settles the real cost', async () => {
    const { store, ledger } = await world();
    const first = await ledger.reserve({ limits: limits([], 1), estimate: 0.6, run: RUN, site: SITE });
    expect(first.ok).toBe(true);
    const second = await ledger.reserve({ limits: limits([], 1), estimate: 0.6, run: RUN, site: SITE });
    expect(second).toMatchObject({ ok: false, budget: TURN_CAP });
    if (!first.ok) throw new Error('refused');
    await ledger.settle(first.reservation, { cost: 0.1, tokens: 30, actor: ADA, fn: 'tools/helper', run: RUN, model: 'm' });
    expect((await store.table('turns').get(TRN))?.cost).toBeCloseTo(0.1);
    expect((await store.table('reservations').get(first.reservation))?.settled?.cost).toBeCloseTo(0.1);
    expect((await ledger.reserve({ limits: limits([], 1), estimate: 0.6, run: RUN, site: SITE })).ok).toBe(true);
  });

  it('checks reservations made at the same moment one after another, so together they never pass a budget', async () => {
    const total = budget({ scope: 'session', session: SES }, { maxCost: 1 });
    const { ledger } = await world([total]);
    const answers = await Promise.all([0.6, 0.6, 0.6].map((estimate) => ledger.reserve({ limits: limits([total], 10), estimate, run: RUN, site: SITE })));
    expect(answers.map((a) => a.ok)).toEqual([true, false, false]);
  });

  it('records a reservation settled twice only once', async () => {
    const { store, ledger } = await world();
    const held = await ledger.reserve({ limits: limits([], 1), estimate: 0.1, run: RUN, site: SITE });
    if (!held.ok) throw new Error('refused');
    const entry = { cost: 0.05, tokens: 3, actor: ADA, fn: 'tools/helper' as const, run: RUN, model: 'm' };
    await ledger.settle(held.reservation, entry);
    await ledger.settle(held.reservation, entry);
    expect((await store.table('ledger').find({ limit: 10 })).items).toHaveLength(1);
    expect((await store.table('turns').get(TRN))?.cost).toBeCloseTo(0.05);
  });

  it('allows a small overrun past a budget, never a large one', async () => {
    const total = budget({ scope: 'session', session: SES }, { maxCost: 1 });
    const { ledger } = await world([total]);
    expect((await ledger.reserve({ limits: limits([total], 10), estimate: 1.04, run: RUN, site: SITE })).ok).toBe(true);
    const refused = await ledger.reserve({ limits: limits([total], 10), estimate: 0.5, run: RUN, site: SITE });
    if (refused.ok) throw new Error('expected a refusal');
    expect(refused.budget).toBe(total.id);
    expect(refused.reason).toContain('session total');
  });

  it('asks a call to wait when a full window budget says wait, and refuses when an all-time one is full', async () => {
    const windowed = budget({ scope: 'user', user: ADA }, { maxCost: 0.5, period: { window: 60_000 }, onLimit: 'wait' });
    const { store, ledger, time } = await world([windowed]);
    await store.table('ledger').insert({ ...line(0.5, time.now - 1_000), id: LedgerId.parse('led_a') });
    expect(await ledger.reserve({ limits: limits([windowed]), estimate: 0.1, run: RUN, site: SITE })).toMatchObject({ ok: false, wait: 60_000 });
    time.now += 120_000;
    expect((await ledger.reserve({ limits: limits([windowed]), estimate: 0.1, run: RUN, site: SITE })).ok).toBe(true);
  });

  it('records system-reported costs and reports what is left, with what limits it', async () => {
    const total = budget({ scope: 'hub' }, { maxCost: 2 });
    const { ledger } = await world([total]);
    await ledger.record({ cost: 1.8, tokens: 0, actor: ADA, fn: 'fs/read', run: RUN, system: SystemName.parse('fs') });
    const left = await ledger.remaining(limits([total], 10), { turn: TRN, actor: ADA });
    expect(left.cost).toBeCloseTo(0.2);
    expect(left.limitedBy).toBe('hub budget');
    expect(await ledger.remaining(limits([], 0.5), { turn: TRN, actor: ADA })).toEqual({ cost: 0, limitedBy: 'this message' });
  });
});

describe('system, fn and model budgets', () => {
  const site = { system: SystemName.parse('tools'), fn: 'tools/helper' as const, model: 'm' };

  it('cover a call when its site matches, and nothing else does', () => {
    expect(coversSite({ scope: 'system', system: SystemName.parse('tools') }, site)).toBe(true);
    expect(coversSite({ scope: 'system', system: SystemName.parse('fs') }, site)).toBe(false);
    expect(coversSite({ scope: 'system', system: SystemName.parse('tools') }, { fn: site.fn, model: 'm' })).toBe(false);
    expect(coversSite({ scope: 'fn', fn: 'tools/helper' }, site)).toBe(true);
    expect(coversSite({ scope: 'fn', fn: 'tools/other' }, site)).toBe(false);
    expect(coversSite({ scope: 'model', model: 'm' }, site)).toBe(true);
    expect(coversSite({ scope: 'model', model: 'n' }, site)).toBe(false);
    expect(coversSite({ scope: 'hub' }, site)).toBe(false);
  });

  it.each([
    ['model', { scope: 'model', model: 'm' }, 'm budget'],
    ['fn', { scope: 'fn', fn: 'tools/helper' }, 'tools/helper budget'],
    ['system', { scope: 'system', system: SystemName.parse('tools') }, 'tools budget'],
  ] as const)('a used-up %s budget refuses a call it covers, though the turn’s limits don’t name it', async (_name, target, label) => {
    const rule = budget(target, { maxCost: 1 });
    const { store, ledger } = await world([rule]);
    await store.table('ledger').insert({ id: LedgerId.parse('led_spent'), at: 0, cost: 1, tokens: 1, actor: BOB, run: RUN, ...site });
    const refused = await ledger.reserve({ limits: limits([], 10), estimate: 0.5, run: RUN, site });
    expect(refused).toMatchObject({ ok: false, budget: rule.id });
    if (refused.ok) throw new Error('expected a refusal');
    expect(refused.reason).toContain(label);
    // a call made elsewhere is not covered
    expect((await ledger.reserve({ limits: limits([], 10), estimate: 0.5, run: RUN, site: { fn: 'fs/read', model: 'other' } })).ok).toBe(true);
  });

  it('a covering budget holds what open calls reserved, so calls at once can’t pass it together', async () => {
    const rule = budget({ scope: 'model', model: 'm' }, { maxCost: 1 });
    const { ledger } = await world([rule]);
    const answers = await Promise.all([0.6, 0.6].map((estimate) => ledger.reserve({ limits: limits([], 10), estimate, run: RUN, site })));
    expect(answers.map((a) => a.ok)).toEqual([true, false]);
  });

  it('a full window model budget that says wait asks the call to wait until it frees up', async () => {
    const rule = budget({ scope: 'model', model: 'm' }, { maxCost: 0.5, period: { window: 60_000 }, onLimit: 'wait' });
    const { store, ledger, time } = await world([rule]);
    await store.table('ledger').insert({ id: LedgerId.parse('led_w'), at: time.now - 1_000, cost: 0.5, tokens: 1, actor: ADA, run: RUN, ...site });
    expect(await ledger.reserve({ limits: limits([], 10), estimate: 0.1, run: RUN, site })).toMatchObject({ ok: false, budget: rule.id, wait: 60_000 });
    time.now += 120_000;
    expect((await ledger.reserve({ limits: limits([], 10), estimate: 0.1, run: RUN, site })).ok).toBe(true);
  });

  it('per-turn rules at these scopes are not counted as running totals', async () => {
    const rule = budget({ scope: 'fn', fn: 'tools/helper' }, { maxCost: 0, period: 'per-turn' });
    const { ledger } = await world([rule]);
    expect((await ledger.reserve({ limits: limits([], 10), estimate: 0.5, run: RUN, site })).ok).toBe(true);
  });
});

describe('a budget that asks', () => {
  it('holds the call, asks for a raise, and lets it through once the budget is raised', async () => {
    const rule = budget({ scope: 'user', user: ADA }, { maxCost: 1, onLimit: 'ask' });
    const { store, ledger, bus } = await world([rule]);
    await store.table('ledger').insert({ ...line(1, 0), id: LedgerId.parse('led_ask') });
    const held = await ledger.reserve({ limits: limits([rule], 10), estimate: 0.5, run: RUN, site: SITE });
    expect(held).toMatchObject({ ok: false, budget: rule.id, wait: testSettings().execution.FNLOOM_BUDGET_RECHECK });
    expect(bus.of('budget.reached')).toEqual([{ budget: rule, run: RUN, reason: 'the your budget of $1.00 is used up', session: 'ses_1' }]);
    await store.table('budgets').update(rule.id, { maxCost: 5 });
    expect((await ledger.reserve({ limits: limits([rule], 10), estimate: 0.5, run: RUN, site: SITE })).ok).toBe(true);
  });

  it('a full all-time budget that says wait refuses, since it never frees up', async () => {
    const rule = budget({ scope: 'user', user: ADA }, { maxCost: 1, onLimit: 'wait' });
    const { store, ledger } = await world([rule]);
    await store.table('ledger').insert({ ...line(1, 0), id: LedgerId.parse('led_all') });
    const refused = await ledger.reserve({ limits: limits([rule], 10), estimate: 0.5, run: RUN, site: SITE });
    expect(refused).toEqual({ ok: false, budget: rule.id, limit: 'cost', reason: 'the your budget of $1.00 is used up' });
  });
});

describe('spend', () => {
  it('counts a window, a pooled group and an each-member allowance from the ledger', async () => {
    const store = await testStore();
    await store.table('memberships').insert({ group: ENG, user: ADA, addedBy: ADA, addedAt: 0 });
    await store.table('memberships').insert({ group: ENG, user: BOB, addedBy: ADA, addedAt: 0 });
    const entries = [line(1, 100), line(2, 900), line(4, 950, { actor: BOB }), line(8, 990, { actor: ActorId.parse('act_cy'), session: SES })];
    let i = 0;
    for (const entry of entries) await store.table('ledger').insert({ ...entry, id: LedgerId.parse(`led_${++i}`) });
    const spend = new LedgerSpend(store);
    const now = 1_000;
    expect(await spend.spent(budget({ scope: 'hub' }), { now })).toBe(15);
    expect(await spend.spent(budget({ scope: 'hub' }, { period: { window: 500 } }), { now })).toBe(14);
    expect(await spend.spent(budget({ scope: 'user', user: ADA }), { now })).toBe(3);
    expect(await spend.spent(budget({ scope: 'group', group: ENG }, { share: 'pooled' }), { now })).toBe(7);
    expect(await spend.spent(budget({ scope: 'group', group: ENG }, { share: 'each' }), { actor: BOB, now })).toBe(4);
    expect(await spend.spent(budget({ scope: 'group', group: ENG }, { share: 'each' }), { now })).toBe(0);
    expect(await spend.spent(budget({ scope: 'session', session: SES }), { now })).toBe(8);
    expect(await spend.spent(budget({ scope: 'hub' }, { period: 'per-turn' }), { now })).toBe(0);
    // a pooled group with no members counts nothing
    expect(await spend.spent(budget({ scope: 'group', group: ActorId.parse('act_empty') }, { share: 'pooled' }), { now })).toBe(0);
  });

  it('labels budgets the way the chat shows them', () => {
    expect(budgetLabel({ scope: 'session', session: SES })).toBe('session total');
    expect(budgetLabel({ scope: 'group', group: ENG }, 'each')).toBe('group allowance');
    expect(budgetLabel({ scope: 'model', model: 'x' })).toBe('x budget');
  });
});

/** Asymmetric matchers, typed as what they stand for. */
const says = (text: string): unknown => expect.stringContaining(text);
const aNumber: unknown = expect.any(Number);
const near = (value: number, digits: number): unknown => expect.closeTo(value, digits);

describe('token and call limits', () => {
  it('holds a budget\'s maxTokens on the estimate and settles the real tokens', async () => {
    const tokens = budget({ scope: 'session', session: SES }, { maxCost: 100, maxTokens: 1_000, onLimit: 'refuse' });
    const { ledger } = await world([tokens]);
    const first = await ledger.reserve({ limits: limits([tokens], 10), estimate: 0.001, tokens: 700, run: RUN, site: SITE });
    expect(first.ok).toBe(true);
    // the first call's 700 held tokens leave no room for 400 more
    expect(await ledger.reserve({ limits: limits([tokens], 10), estimate: 0.001, tokens: 400, run: RUN, site: SITE }))
      .toMatchObject({ ok: false, budget: tokens.id, reason: says('1,000 tokens') });
    if (!first.ok) throw new Error('refused');
    // it really used 100: room again
    await ledger.settle(first.reservation, { cost: 0.001, tokens: 100, actor: ADA, fn: 'tools/helper', run: RUN, model: 'm', session: SES });
    expect((await ledger.reserve({ limits: limits([tokens], 10), estimate: 0.001, tokens: 400, run: RUN, site: SITE })).ok).toBe(true);
  });

  it('counts a budget\'s maxCalls as calls held and settled, and waits for its window when the rule says wait', async () => {
    const calls = budget({ scope: 'model', model: 'm' }, { maxCost: 100, maxCalls: 2, period: { window: 60_000 }, onLimit: 'wait' });
    const { ledger, time } = await world([calls]);
    const one = await ledger.reserve({ limits: limits([], 10), estimate: 0.001, run: RUN, site: SITE });
    const two = await ledger.reserve({ limits: limits([], 10), estimate: 0.001, run: RUN, site: SITE });
    expect([one.ok, two.ok]).toEqual([true, true]);
    const third = await ledger.reserve({ limits: limits([], 10), estimate: 0.001, run: RUN, site: SITE });
    expect(third).toMatchObject({ ok: false, budget: calls.id, wait: aNumber, reason: says('2 calls') });
    for (const held of [one, two]) {
      if (!held.ok) throw new Error('refused');
      await ledger.settle(held.reservation, { cost: 0.001, tokens: 1, actor: ADA, fn: 'tools/helper', run: RUN, model: 'm' });
    }
    expect((await ledger.reserve({ limits: limits([], 10), estimate: 0.001, run: RUN, site: SITE })).ok).toBe(false);
    // the window moves on: the two calls no longer count
    time.now += 61_000;
    expect((await ledger.reserve({ limits: limits([], 10), estimate: 0.001, run: RUN, site: SITE })).ok).toBe(true);
  });

  it('caps a turn\'s tokens and calls when a per-turn budget says', async () => {
    const { ledger } = await world();
    const capped: ResolvedLimits = { ...limits([], 10), turn: { cost: 10, time: 60_000, tokens: 500, calls: 1 } };
    const first = await ledger.reserve({ limits: capped, estimate: 0.001, tokens: 100, run: RUN, site: SITE });
    expect(first.ok).toBe(true);
    expect(await ledger.reserve({ limits: capped, estimate: 0.001, tokens: 100, run: RUN, site: SITE })).toMatchObject({ ok: false, budget: TURN_CAP, limit: 'calls', reason: says('1 calls') });
    expect(await ledger.reserve({ limits: { ...capped, turn: { ...capped.turn, calls: 5 } }, estimate: 0.001, tokens: 450, run: RUN, site: SITE }))
      .toMatchObject({ ok: false, budget: TURN_CAP, limit: 'tokens', reason: says('500 tokens') });
  });

  it('refuses a chat turn\'s first call over its per-turn token cap: only a subagent\'s first call is let through', async () => {
    const { ledger } = await world();
    const capped: ResolvedLimits = { ...limits([], 10), turn: { cost: 10, time: 60_000, tokens: 500 } };
    expect(await ledger.reserve({ limits: capped, estimate: 0.001, tokens: 900, run: RUN, site: SITE })).toMatchObject({ ok: false, budget: TURN_CAP, limit: 'tokens' });
  });
});

describe('a subagent\'s turn under the calling turn', () => {
  const SUB_TURN = TurnId.parse('trn_sub');
  const SUB_RUN = RunId.parse('run_sub');

  /** The world, with a subagent's turn (under the test's turn) and its agent run. */
  async function withSubagent(rules: BudgetRule[] = []) {
    const made = await world(rules);
    const parent = await made.store.table('turns').get(TRN);
    const parentRun = await made.store.table('runs').get(RUN);
    if (parent === undefined || parentRun === undefined) throw new Error('no world');
    await made.store.table('turns').insert({ ...parent, id: SUB_TURN, parentTurn: TRN, session: SessionId.parse('ses_sub') });
    await made.store.table('runs').insert({ ...parentRun, id: SUB_RUN, root: RUN, parent: RUN, turn: SUB_TURN, session: SessionId.parse('ses_sub') });
    return made;
  }

  it('gives a subagent caps of its own: its spend adds to the calling turn\'s cost, but not against that turn\'s caps', async () => {
    const { ledger, store } = await withSubagent();
    const capped: ResolvedLimits = { ...limits([], 0.01), turn: { cost: 0.01, time: 60_000, tokens: 500, calls: 2 } };
    await store.table('turns').update(TRN, { limits: capped });
    const own: ResolvedLimits = { ...limits([], 10), turn: { cost: 10, time: 60_000 } };
    // the subagent spends past everything its caller's turn has: on its own cap, that is fine
    for (let call = 0; call < 3; call += 1) {
      const held = await ledger.reserve({ limits: own, estimate: 0.02, tokens: 50, run: SUB_RUN, site: SITE });
      if (!held.ok) throw new Error(`refused: ${held.reason}`);
      await ledger.settle(held.reservation, { cost: 0.02, tokens: 450, actor: ADA, fn: 'tools/helper', run: SUB_RUN, model: 'm' });
    }
    // its spend reached the calling turn's cost (the chat's totals) ...
    expect((await store.table('turns').get(TRN))?.cost).toBeCloseTo(0.06);
    // ... but the caller keeps all of its own cap
    expect(await ledger.remaining(capped, { turn: TRN, actor: ADA })).toMatchObject({ cost: 0.01, tokens: 500, calls: 2 });
    expect((await ledger.reserve({ limits: capped, estimate: 0.001, tokens: 100, run: RUN, site: SITE })).ok).toBe(true);
  });

  it('lets a subagent make its first model call however low its token cap, then holds it to the cap', async () => {
    const { ledger } = await withSubagent();
    // the chat gave it 1,800 tokens; its own instructions are more than that
    const own: ResolvedLimits = { ...limits([], 10), turn: { cost: 0.5, time: 60_000, tokens: 1_800 } };
    const first = await ledger.reserve({ limits: own, estimate: 0.001, tokens: 3_000, run: SUB_RUN, site: SITE });
    if (!first.ok) throw new Error(`refused: ${first.reason}`);
    await ledger.settle(first.reservation, { cost: 0.001, tokens: 3_200, actor: ADA, fn: 'tools/helper', run: SUB_RUN, model: 'm' });
    // its next call goes over: refused for its tokens, not its spend
    expect(await ledger.reserve({ limits: own, estimate: 0.001, tokens: 3_500, run: SUB_RUN, site: SITE }))
      .toMatchObject({ ok: false, budget: TURN_CAP, limit: 'tokens', reason: says('1,800 tokens') });
  });

  it('never lets a call checked while another settles see neither its hold nor its cost', async () => {
    const { ledger } = await world();
    const first = await ledger.reserve({ limits: limits([], 1), estimate: 0.6, run: RUN, site: SITE });
    if (!first.ok) throw new Error('refused');
    const settling = ledger.settle(first.reservation, { cost: 0.6, tokens: 1, actor: ADA, fn: 'tools/helper', run: RUN, model: 'm' });
    const second = ledger.reserve({ limits: limits([], 1), estimate: 0.6, run: RUN, site: SITE });
    await settling;
    expect(await second).toMatchObject({ ok: false, budget: TURN_CAP });
  });

  it('writes a settled call whole or not at all, so a failed write can be settled again', async () => {
    const { store, ledger } = await world();
    const held = await ledger.reserve({ limits: limits([], 1), estimate: 0.1, run: RUN, site: SITE });
    if (!held.ok) throw new Error('refused');
    // a line the ledger refuses (no whole number of tokens) fails part way through the write
    await expect(ledger.settle(held.reservation, { cost: 0.05, tokens: 1.5, actor: ADA, fn: 'tools/helper', run: RUN, model: 'm' })).rejects.toThrow();
    expect((await store.table('reservations').get(held.reservation))?.settled).toBeUndefined();
    await ledger.settle(held.reservation, { cost: 0.05, tokens: 2, actor: ADA, fn: 'tools/helper', run: RUN, model: 'm' });
    expect((await store.table('ledger').find({ limit: 10 })).items).toHaveLength(1);
    expect((await store.table('turns').get(TRN))?.cost).toBeCloseTo(0.05);
  });

  it('holds shares with no attribution against no context budget, since they write no context spend', async () => {
    const group = budget({ scope: 'contextGroup', group: 'shared' }, { maxCost: 0.01 });
    const { ledger } = await world([group]);
    const site: CallSite = { ...SITE, shares: [{ group: 'shared', weight: 1 }] };
    expect((await ledger.reserve({ limits: limits([], 10), estimate: 0.5, run: RUN, site })).ok).toBe(true);
  });

  it('reads the budgets once while none is written, and again after one is', async () => {
    const base = await testStore();
    const store = new ReadCountingStore(base);
    const rule = budget({ scope: 'model', model: 'm' }, { maxCost: 10 });
    const made = await world([rule]);
    const ledger = new HubLedger({ store, bus: new RecordingBus(), clock: () => 10_000_000, random: () => mintId('ledger'), settings: testSettings() }, new LedgerSpend(store));
    for (const row of await made.store.table('turns').find({ limit: 10 }).then((page) => page.items)) await base.table('turns').insert(row);
    for (const row of await made.store.table('runs').find({ limit: 10 }).then((page) => page.items)) await base.table('runs').insert(row);
    await base.table('budgets').insert(rule);
    for (let i = 0; i < 3; i++) expect((await ledger.reserve({ limits: limits([], 10), estimate: 0.01, run: RUN, site: SITE })).ok).toBe(true);
    expect(store.read('budgets')).toBe(1);
    await base.table('budgets').update(rule.id, { maxCost: 0 });
    expect((await ledger.reserve({ limits: limits([], 10), estimate: 0.01, run: RUN, site: SITE })).ok).toBe(false);
  });
});

describe('the hub\'s own work', () => {
  it('adds up its spend by purpose, most first, over the last day and 30 days, leaving runs’ lines out', async () => {
    const { store } = await world();
    const now = 10_000_000_000;
    const work = (id: string, purpose: string, cost: number, at: number) => ({ id: LedgerId.parse(id), cost, at, tokens: 1, actor: ADA, purpose, model: 'm' });
    await store.table('ledger').putAll([
      work('led_a', 'search', 0.01, now - 1_000), work('led_b', 'search', 0.02, now - 2 * 86_400_000), work('led_c', 'index', 0.05, now - 3_000),
      work('led_old', 'index', 9, now - 40 * 86_400_000), { ...line(1, now - 1_000), id: LedgerId.parse('led_run') },
    ]);
    expect(await hubWorkSpend(store, now)).toEqual({
      day: [{ purpose: 'index', cost: 0.05, calls: 1 }, { purpose: 'search', cost: 0.01, calls: 1 }],
      month: [{ purpose: 'index', cost: 0.05, calls: 1 }, { purpose: 'search', cost: near(0.03, 6), calls: 2 }],
    });
  });

  const work = (actor: ActorId = ADA, purpose = 'search') => ({ work: { purpose, actor }, estimate: 0.01, tokens: 10, model: 'm' });

  it('is refused by the hub budget before its call, and by the hub-work budget', async () => {
    const hub = budget({ scope: 'hub' }, { maxCost: 0.005 });
    const { ledger } = await world([hub]);
    expect(await ledger.reserveWork(work())).toMatchObject({ ok: false, budget: hub.id, reason: says('hub budget') });
    const { ledger: other } = await world([budget({ scope: 'work' }, { maxCost: 0.005 })]);
    expect(await other.reserveWork(work())).toMatchObject({ ok: false, reason: says('hub work budget') });
  });

  it('counts against the person it serves (theirs and their groups\'), not someone else', async () => {
    const ada = budget({ scope: 'user', user: ADA }, { maxCost: 0.015 });
    const team = budget({ scope: 'group', group: ENG }, { maxCost: 0.015, share: 'pooled' });
    const { ledger, store } = await world([ada, team]);
    await store.table('memberships').insert({ group: ENG, user: BOB, addedBy: ADA, addedAt: 0 });
    const held = await ledger.reserveWork(work(ADA));
    if (!held.ok) throw new Error('refused');
    await ledger.settle(held.reservation, { cost: 0.01, tokens: 10, actor: ADA, purpose: 'search', model: 'm' });
    expect(await ledger.reserveWork(work(ADA))).toMatchObject({ ok: false, budget: ada.id });
    const bob = await ledger.reserveWork(work(BOB));
    expect(bob.ok).toBe(true);
    expect(await ledger.reserveWork(work(BOB))).toMatchObject({ ok: false, budget: team.id });
  });

  it('settles as a ledger line with its purpose and no run, which the hub, hub-work and person budgets count', async () => {
    const hub = budget({ scope: 'hub' }, { maxCost: 1 });
    const hubWork = budget({ scope: 'work' }, { maxCost: 1 });
    const ada = budget({ scope: 'user', user: ADA }, { maxCost: 1 });
    const { ledger, store } = await world([hub, hubWork, ada]);
    await store.table('ledger').insert({ ...line(0.2, 0), id: LedgerId.parse('led_run') });
    const held = await ledger.reserveWork(work(ADA, 'dictation'));
    if (!held.ok) throw new Error('refused');
    await ledger.settle(held.reservation, { cost: 0.03, tokens: 12, actor: ADA, purpose: 'dictation', model: 'm' });
    const lines = (await store.table('ledger').find({ limit: 10 })).items;
    expect(lines.find((l) => l.purpose === 'dictation')).toMatchObject({ cost: 0.03, tokens: 12, actor: ADA, model: 'm' });
    expect(lines.find((l) => l.purpose === 'dictation')?.run).toBeUndefined();
    const now = 10_000_000;
    expect(await ledger.spent(hub, { now })).toBeCloseTo(0.23);
    expect(await ledger.spent(hubWork, { now })).toBeCloseTo(0.03);
    expect(await ledger.used(ada, { now })).toEqual({ cost: near(0.23, 5), tokens: 13, calls: 2 });
    // no turn is charged for it
    expect((await store.table('turns').get(TRN))?.cost).toBe(0);
  });

  it('on a budget that asks, falls back (waits) while the admins are asked, with no run', async () => {
    const asks = budget({ scope: 'hub' }, { maxCost: 0.005, onLimit: 'ask', period: { window: 60_000 } });
    const { ledger, bus } = await world([asks]);
    expect(await ledger.reserveWork(work())).toMatchObject({ ok: false, wait: aNumber });
    expect(bus.of('budget.reached')).toEqual([{ budget: asks, purpose: 'search', reason: 'the hub budget of $0.005 is used up' }]);
  });
});
