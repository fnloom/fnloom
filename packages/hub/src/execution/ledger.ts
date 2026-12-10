/**
 * The spend ledger. Before an LLM call the hub holds an estimate against every budget that applies to the turn and
 * against the turn's own cap; after it, the real cost is settled as a ledger line. A budget refuses a call that would
 * take it over by more than the allowed overrun (estimates are rough, so a small overrun beats blocking), or asks it
 * to wait for its window when its rule says so. A budget whose rule says `ask` holds the call the same way and
 * announces `budget.reached`, so an admin is asked to raise it; the call goes ahead once it is raised (or its window
 * frees up). Besides the budgets a turn's limits name, every system, fn and model budget that covers a call's site
 * counts. Every line also adds to its turn's cost.
 *
 * A budget's `maxTokens` and `maxCalls` hold the same way as its `maxCost`: a call holds its estimated tokens and one
 * call, and settles what it really used. The hub's own work (no run: search decisions and embeddings, suggestions,
 * dictation, indexing) is held too (`reserveWork`), against the hub budget, the hub-work budget, the budgets of the
 * person it serves (their own and their groups') and the model's, and settled as a ledger line with its `purpose` and
 * no run. On an `ask` its features fall back while the admins are asked (once per budget per window).
 */
import {
  formatCost,
  BudgetId, mintId, type ActorId, type AttributionShare, type BudgetRule, type LedgerEntry, type LimitScope, type ReservationId, type ResolvedLimits, type Turn, type TurnId, type Usd,
} from '@fnloom/core';
import type { SiteAttribution } from '../models/index.ts';
import { contextReach, coversContext, groupReader, type ContextReach } from '../context-costs/scope.ts';
import { isAttributed, writeContextSpend } from '../context-costs/spend.ts';
import type { CallSite, Ledger } from './index.ts';
import { allRows } from '../store/rows.ts';
import { selectOf, type HubStore } from '../store/index.ts';
import { BUDGETS_GENERATION } from '../store/hub-meta.ts';
import type { ExecutionBase } from './ports.ts';
import { budgetLabel, NO_USE, TURN_LABEL, type SpendReader, type SpendUse } from './spend.ts';

/** The id that stands for a turn's own cap (the lowest per-turn budget, or the hub default) in refusals. */
export const TURN_CAP = BudgetId.parse('bgt_turn');

/** How many turns up a cost is added (a subagent's turn, the turn that started it, …): a guard against a broken chain. */
const MAX_TURN_CHAIN = 16;

/**
 * Whether a system, fn, model or context budget covers a call made at a site (`reach`: the context groups and sources
 * its attribution names). The levels of a turn are resolved with its limits.
 */
export function coversSite(target: LimitScope, site: CallSite, reach?: ContextReach): boolean {
  switch (target.scope) {
    case 'system': return site.system !== undefined && target.system === site.system;
    case 'fn': return target.fn === site.fn;
    case 'model': return target.model === site.model;
    case 'contextGroup': case 'source': return coversContext(target, reach);
    case 'hub': case 'work': case 'group': case 'user': case 'session': case 'turn': return false;
  }
}

/** Whether a window or all-time budget counts a call of the hub's own work done for `actor` (in `groups`) on `model`. */
export function coversWork(target: LimitScope, work: { actor: ActorId; groups: ReadonlySet<ActorId>; model: string; reach?: ContextReach | undefined }): boolean {
  switch (target.scope) {
    case 'hub': case 'work': return true;
    case 'user': return target.user === work.actor;
    case 'group': return work.groups.has(target.group);
    case 'model': return target.model === work.model;
    case 'contextGroup': case 'source': return coversContext(target, work.reach);
    case 'session': case 'turn': case 'system': case 'fn': return false;
  }
}

/** What a call holds against a budget's use: its estimated cost and tokens, and itself. */
interface Want {
  readonly estimate: Usd;
  readonly tokens: number;
}

/** Which of a budget's limits a use plus a call would go over (the cost one first), or undefined when none. */
export function overLimit(rule: Pick<BudgetRule, 'maxCost' | 'maxTokens' | 'maxCalls'>, used: SpendUse, want: Want, overrun: number): 'cost' | 'tokens' | 'calls' | undefined {
  if (used.cost + want.estimate > rule.maxCost * overrun) return 'cost';
  if (rule.maxTokens !== undefined && used.tokens + want.tokens > rule.maxTokens * overrun) return 'tokens';
  // a call is whole: no overrun
  if (rule.maxCalls !== undefined && used.calls + 1 > rule.maxCalls) return 'calls';
  return undefined;
}

/** A budget's limit in words, for its refusal ("$2.00", "50,000 tokens", "100 calls"). */
function limitText(rule: Pick<BudgetRule, 'maxCost' | 'maxTokens' | 'maxCalls'>, over: 'cost' | 'tokens' | 'calls'): string {
  switch (over) {
    case 'cost': return formatCost(rule.maxCost);
    case 'tokens': return `${(rule.maxTokens ?? 0).toLocaleString('en-US')} tokens`;
    case 'calls': return `${(rule.maxCalls ?? 0).toLocaleString('en-US')} calls`;
  }
}

/** The ledger's dependencies. */
export type LedgerDeps = Pick<ExecutionBase, 'store' | 'clock' | 'random' | 'settings' | 'bus'>;

/** An estimate held until its call settles: its cost and tokens, and one call. */
interface Hold {
  readonly budgets: readonly BudgetId[];
  /** The turns it is for: its own and, for a subagent's, every turn above it; empty for the hub's own work. */
  readonly turns: readonly TurnId[];
  readonly estimate: Usd;
  readonly tokens: number;
}

/** A refusal from `reserve`. */
type Refused = { ok: false; wait?: number; reason: string; budget: BudgetId };

/**
 * The ledger on the hub store. Open holds are kept in memory too, and reservations are checked one at a time, so
 * concurrent calls see each other's holds.
 */
export class HubLedger implements Ledger {
  readonly #deps: LedgerDeps;
  readonly #spend: SpendReader;
  readonly #holds = new Map<ReservationId, Hold>();
  /** The last reservation being checked; the next one starts after it. */
  #checking: Promise<unknown> = Promise.resolve();
  /** Every budget as last read, kept while the budgets' generation stays the same (`BUDGETS_GENERATION`). */
  #budgets: { readonly generation: string; readonly rules: readonly BudgetRule[] } | undefined;

  constructor(deps: LedgerDeps, spend: SpendReader) {
    this.#deps = deps;
    this.#spend = spend;
  }

  spent(rule: BudgetRule, input: { actor?: ActorId | undefined; now: number }): Promise<Usd> {
    return this.#spend.spent(rule, input);
  }

  used(rule: BudgetRule, input: { actor?: ActorId | undefined; now: number }): Promise<SpendUse> {
    return this.#spend.used(rule, input);
  }

  reserve(input: Parameters<Ledger['reserve']>[0]): ReturnType<Ledger['reserve']> {
    const checked = this.#checking.then(() => this.#reserve(input));
    this.#checking = checked.catch(() => undefined);
    return checked;
  }

  async #reserve(input: Parameters<Ledger['reserve']>[0]): ReturnType<Ledger['reserve']> {
    const { store, clock } = this.#deps;
    const run = await store.table('runs').get(input.run);
    if (run === undefined) throw new Error(`no run ${input.run} to reserve budget for`);
    const now = clock();
    const want: Want = { estimate: input.estimate, tokens: input.tokens ?? 0 };
    const cap = await this.#turnCap(run.turn, input.limits.turn, want);
    if (cap !== undefined) return cap;
    // a subagent's call also holds against every turn above it (the turn that started it, and so on), so subagents
    // working side by side never spend more together than their caller's turn may
    const above = await this.#turnsAbove(run.turn);
    for (const turn of above) {
      const over = await this.#turnCap(turn.id, turn.limits.turn, want);
      if (over !== undefined) return over;
    }
    const rules = await this.#rules(input.limits, input.site, await this.#reach(input.site));
    const refused = await this.#check(rules, run.actor, want, now, (rule, reason) => {
      this.#deps.bus.publish('budget.reached', { budget: rule, run: run.id, reason, session: run.session });
    });
    return refused ?? this.#hold(rules, [run.turn, ...above.map((turn) => turn.id)], want, now);
  }

  reserveWork(input: Parameters<Ledger['reserveWork']>[0]): ReturnType<Ledger['reserveWork']> {
    const checked = this.#checking.then(() => this.#reserveWork(input));
    this.#checking = checked.catch(() => undefined);
    return checked;
  }

  async #reserveWork(input: Parameters<Ledger['reserveWork']>[0]): ReturnType<Ledger['reserveWork']> {
    const now = this.#deps.clock();
    const want: Want = { estimate: input.estimate, tokens: input.tokens ?? 0 };
    const groups = new Set((await allRows(this.#deps.store.table('memberships'), { where: { user: input.work.actor } })).map((m) => m.group));
    const reach = await this.#reach(input.work);
    const rules = (await this.#allBudgets())
      .filter((rule) => rule.period !== 'per-turn' && coversWork(rule.target, { actor: input.work.actor, groups, model: input.model, reach }));
    // a budget that asks has the admins asked to raise it (`budget.reached` with no run); the work falls back meanwhile
    const refused = await this.#check(rules, input.work.actor, want, now, (rule, reason) => {
      this.#deps.bus.publish('budget.reached', { budget: rule, purpose: input.work.purpose, reason });
    });
    return refused ?? this.#hold(rules, [], want, now);
  }

  /** The turn's own cap: refused when the call's cost, tokens or the turn's calls would go over it. */
  async #turnCap(turn: TurnId, cap: ResolvedLimits['turn'], want: Want): Promise<Refused | undefined> {
    const overrun = 1 + this.#deps.settings.execution.FNLOOM_BUDGET_OVERRUN;
    const used = await this.#turnUsed(turn, cap.tokens !== undefined || cap.calls !== undefined);
    const over = overLimit({ maxCost: cap.cost, maxTokens: cap.tokens, maxCalls: cap.calls }, used, want, overrun);
    if (over === undefined) return undefined;
    return { ok: false, budget: TURN_CAP, reason: `this message's budget of ${limitText({ maxCost: cap.cost, maxTokens: cap.tokens, maxCalls: cap.calls }, over)} is used up` };
  }

  /**
   * The first budget a call would take over its cost, tokens or calls, as its rule says to answer: refused, waiting
   * for its window (`FNLOOM_BUDGET_RECHECK`), or waiting while someone is asked (`ask`, when given).
   */
  async #check(rules: readonly BudgetRule[], actor: ActorId, want: Want, now: number, ask: ((rule: BudgetRule, reason: string) => void) | undefined): Promise<Refused | undefined> {
    const { settings } = this.#deps;
    const overrun = 1 + settings.execution.FNLOOM_BUDGET_OVERRUN;
    for (const rule of rules) {
      const over = overLimit(rule, await this.#counted(rule, actor, now), want, overrun);
      if (over === undefined) continue;
      const reason = `the ${budgetLabel(rule.target, rule.share)} of ${limitText(rule, over)} is used up`;
      const refuse = { ok: false, budget: rule.id, reason } as const;
      const wait = { ...refuse, wait: settings.execution.FNLOOM_BUDGET_RECHECK };
      switch (rule.onLimit) {
        case 'refuse': return refuse;
        // an all-time budget never frees up by itself, so waiting on it would never end
        case 'wait': return rule.period === 'all-time' ? refuse : wait;
        case 'ask':
          ask?.(rule, reason);
          return wait;
      }
    }
    return undefined;
  }

  /** Hold a call's estimate against its budgets. */
  async #hold(rules: readonly BudgetRule[], turns: readonly TurnId[], want: Want, now: number): Promise<{ ok: true; reservation: ReservationId }> {
    const id = mintId('reservation', this.#deps.random);
    const budgets = rules.map((r) => r.id);
    this.#holds.set(id, { budgets, turns, estimate: want.estimate, tokens: want.tokens });
    await this.#deps.store.table('reservations').insert({ id, budgets, estimate: want.estimate, ...(want.tokens > 0 ? { tokens: want.tokens } : {}), createdAt: now });
    return { ok: true, reservation: id };
  }

  /**
   * The context groups (with those above them) and sources a call's attribution reaches; none without one. Shares
   * without an attribution reach nothing: such a line writes no context spend (`isAttributed`), so holding it against
   * a context budget would count what is never charged.
   */
  async #reach(site: SiteAttribution): Promise<ContextReach | undefined> {
    if (site.attribution === undefined) return undefined;
    // only the named groups and those above them are read from the tree
    const named = [site.attribution.group, ...(site.shares ?? []).map((share) => share.group)].filter((group): group is string => group !== undefined);
    return contextReach(site.attribution, site.shares, await groupReader(this.#deps.store, named));
  }

  async settle(reservation: ReservationId, entry: Omit<LedgerEntry, 'id' | 'at'>, shares?: readonly AttributionShare[]): Promise<void> {
    const { store, clock } = this.#deps;
    try {
      // the reservation marked settled, its line, its context spend and its turns' cost: one transaction, so a failure
      // part way leaves the reservation open (settling it again records it once), never a cost half written
      await store.tx(async (tx) => {
        const held = await tx.table('reservations').get(reservation);
        if (held === undefined) throw new Error(`no reservation ${reservation}`);
        if (held.settled !== undefined) return;
        await tx.table('reservations').update(held.id, { settled: { cost: entry.cost, at: clock() } });
        await this.#write(tx, entry, shares);
      });
    } finally {
      // the hold goes only once what it stood for is written (or failed): a reservation checked meanwhile counts one
      // or the other, never neither
      this.#holds.delete(reservation);
    }
  }

  async record(entry: Omit<LedgerEntry, 'id' | 'at'>, shares?: readonly AttributionShare[]): Promise<void> {
    await this.#deps.store.tx((tx) => this.#write(tx, entry, shares));
  }

  /**
   * Write a line with everything it adds to, in the caller's transaction: its context spend (shares, the day's rollup
   * and its receipt) and the cost of its turn and every turn above it. Transactions run one at a time on every driver,
   * so the turns' read-then-write never loses a cost added at the same moment.
   */
  async #write(store: HubStore, entry: Omit<LedgerEntry, 'id' | 'at'>, shares?: readonly AttributionShare[]): Promise<void> {
    // an A/B compare variant's spend is its chat's, so the chat's budget counts every variant
    const chat = entry.session === undefined ? undefined : (await store.table('sessions').get(entry.session))?.forkOf;
    const line = await store.table('ledger').insert({ ...entry, ...(chat === undefined ? {} : { session: chat }), id: mintId('ledger', this.#deps.random), at: this.#deps.clock() });
    // context work: its shares, the day's rollup and its receipt (`context-costs/spend.ts`)
    if (isAttributed(line)) await writeContextSpend(store, line, shares);
    // the hub's own work has no turn to add to
    if (entry.cost === 0 || entry.run === undefined) return;
    const run = await store.table('runs').get(entry.run);
    if (run === undefined) return;
    // a subagent's turn adds to the turn that started it too (and so on up), so that turn's cap counts its spend
    let id: TurnId | undefined = run.turn;
    for (let depth = 0; id !== undefined && depth < MAX_TURN_CHAIN; depth++) {
      const turn = await store.table('turns').get(id);
      if (turn === undefined) break;
      await store.table('turns').update(turn.id, { cost: turn.cost + entry.cost });
      id = turn.parentTurn;
    }
  }

  async remaining(limits: ResolvedLimits, who?: { turn: TurnId; actor: ActorId }): Promise<{ cost: Usd; limitedBy: string; tokens?: number; calls?: number }> {
    const now = this.#deps.clock();
    const counts = who === undefined ? {} : await this.#countsLeft(who.turn, limits.turn);
    let cost = limits.turn.cost - (who === undefined ? 0 : await this.#turnSpent(who.turn));
    let limitedBy = TURN_LABEL;
    for (const rule of await this.#rules(limits)) {
      const left = rule.maxCost - (await this.#counted(rule, who?.actor, now)).cost;
      if (left < cost) {
        cost = left;
        limitedBy = budgetLabel(rule.target, rule.share);
      }
    }
    return { cost: Math.max(0, cost), limitedBy, ...counts };
  }

  /**
   * What a turn's token and call caps have left, the lowest over the turn and every turn above it (a subagent's calls
   * count against its caller's caps too); a cap none of them has is left out.
   */
  async #countsLeft(turn: TurnId, cap: ResolvedLimits['turn']): Promise<{ tokens?: number; calls?: number }> {
    const chain = [{ id: turn, cap }, ...(await this.#turnsAbove(turn)).map((one) => ({ id: one.id, cap: one.limits.turn }))];
    let tokens: number | undefined;
    let calls: number | undefined;
    for (const one of chain) {
      if (one.cap.tokens === undefined && one.cap.calls === undefined) continue;
      const used = await this.#turnUsed(one.id, true);
      if (one.cap.tokens !== undefined) tokens = Math.min(tokens ?? Number.POSITIVE_INFINITY, Math.max(0, one.cap.tokens - used.tokens));
      if (one.cap.calls !== undefined) calls = Math.min(calls ?? Number.POSITIVE_INFINITY, Math.max(0, one.cap.calls - used.calls));
    }
    return { ...(tokens === undefined ? {} : { tokens }), ...(calls === undefined ? {} : { calls }) };
  }

  /** The turns above a subagent's turn, nearest first (`Turn.parentTurn`); none for any other turn. */
  async #turnsAbove(id: TurnId): Promise<Turn[]> {
    const turns: Turn[] = [];
    let next = (await this.#deps.store.table('turns').get(id))?.parentTurn;
    for (let depth = 0; next !== undefined && depth < MAX_TURN_CHAIN; depth++) {
      const turn = await this.#deps.store.table('turns').get(next);
      if (turn === undefined) break;
      turns.push(turn);
      next = turn.parentTurn;
    }
    return turns;
  }

  /** What a turn has spent and holds. */
  async #turnSpent(turn: TurnId): Promise<Usd> {
    return (await this.#turnUsed(turn, false)).cost;
  }

  /** The turns of a turn's subagents, and of theirs (`Turn.parentTurn`, by its index), nearest first. */
  async #turnsBelow(id: TurnId): Promise<TurnId[]> {
    const found: TurnId[] = [];
    let level: TurnId[] = [id];
    for (let depth = 0; level.length > 0 && depth < MAX_TURN_CHAIN; depth++) {
      const next = (await allRows(this.#deps.store.table('turns'), { where: { parentTurn: { in: level } } }))
        .map((turn) => turn.id).filter((child) => child !== id && !found.includes(child));
      found.push(...next);
      level = next;
    }
    return found;
  }

  /**
   * What a turn has used and holds: its cost, and with `counts` (a per-turn token or call cap applies) its tokens and
   * model calls, from the ledger lines of its runs and its subagents' runs (their turns sit under it), so subagents
   * never use more of the calling turn's tokens or calls than it may. Holds count once: a subagent's name every turn
   * above it.
   */
  async #turnUsed(turn: TurnId, counts: boolean): Promise<SpendUse> {
    const row = await this.#deps.store.table('turns').get(turn);
    const held = this.#heldUse((hold) => hold.turns.includes(turn));
    let tokens = 0;
    let calls = 0;
    if (counts) {
      const turns = [turn, ...await this.#turnsBelow(turn)];
      // added up by the database, never line by line; the turns' runs found in the same statement
      const [total] = await this.#deps.store.table('ledger').totals({ where: { run: selectOf('runs', 'id', { turn: { in: turns } }) }, sum: ['tokens'] });
      tokens = total?.sums['tokens'] ?? 0;
      calls = total?.count ?? 0;
    }
    return { cost: (row?.cost ?? 0) + held.cost, tokens: tokens + held.tokens, calls: calls + held.calls };
  }

  /** What a budget counts: settled use in its period plus what open calls hold against it. */
  async #counted(rule: BudgetRule, actor: ActorId | undefined, now: number): Promise<SpendUse> {
    const used = await this.#spend.used(rule, { actor, now });
    const held = this.#heldUse((hold) => hold.budgets.includes(rule.id));
    return { cost: used.cost + held.cost, tokens: used.tokens + held.tokens, calls: used.calls + held.calls };
  }

  #heldUse(applies: (hold: Hold) => boolean): SpendUse {
    let use: SpendUse = NO_USE;
    for (const hold of this.#holds.values()) {
      if (applies(hold)) use = { cost: use.cost + hold.estimate, tokens: use.tokens + hold.tokens, calls: use.calls + 1 };
    }
    return use;
  }

  /**
   * The window and all-time budgets a turn's limits name, as stored now (a rule removed since no longer counts), and
   * with a call site, every window and all-time budget that covers it.
   */
  async #rules(limits: ResolvedLimits, site?: CallSite, reach?: ContextReach): Promise<BudgetRule[]> {
    const table = this.#deps.store.table('budgets');
    const named = (await Promise.all(limits.budgets.map((b) => table.get(b.rule)))).filter((r): r is BudgetRule => r !== undefined);
    if (site === undefined) return named;
    const ids = new Set(named.map((r) => r.id));
    const covering = (await this.#allBudgets()).filter((r) => r.period !== 'per-turn' && !ids.has(r.id) && coversSite(r.target, site, reach));
    return [...named, ...covering];
  }

  /**
   * Every budget, read again only when one was written since (`BUDGETS_GENERATION`, set in the write's transaction by
   * any hub process on the database): a call reads one `_hub` row instead of the whole table. A store without
   * bookkeeping reads the table each time.
   */
  async #allBudgets(): Promise<readonly BudgetRule[]> {
    const { store } = this.#deps;
    const generation = store.meta === undefined ? undefined : (await store.meta.get(BUDGETS_GENERATION)) ?? '';
    const kept = this.#budgets;
    if (generation !== undefined && kept?.generation === generation) return kept.rules;
    const rules = await allRows(store.table('budgets'));
    if (generation !== undefined) this.#budgets = { generation, rules };
    return rules;
  }
}
