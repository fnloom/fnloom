/**
 * A context group's budget, set by the group's managers from its Costs tab (not only admins): one rule per group
 * (`LimitScope` `contextGroup`), a rolling window, and what happens on reaching it. It may never be above a budget that
 * already covers the group's work: the hub's, the hub work's, or a group above it. Every change is told as an
 * auditable `permission.changed` (`context-budget`).
 *
 * Also the person's Context page choices ("Just this group"), kept on the hub as a per-person setting
 * (`actorSettings`, `hub/context-page`), so they follow the person to every device.
 */
import { reject } from '@ayepi/core';
import {
  ContextBudgetSetArgs, ContextPagePrefs, formatCost, Json, mintId, QualifiedName, type BudgetRule, type ContextBudgetClearArgs, type ContextBudgetResult, type IdRandom,
} from '@fnloom/core';
import type { Logger } from '@ayepi/log';
import type { EventBus } from '../bus.ts';
import type { ContextOwnership } from '../context-owners/service.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { viewScope, type Viewer } from './scope.ts';
import { subtreeOf } from './trace.ts';

const DAY = 86_400_000;

/** The per-person setting the Context page's choices are kept in. */
export const CONTEXT_PAGE_SETTING = QualifiedName.parse('hub/context-page');

/** What a group's budget is checked against and recorded with. */
export interface BudgetsDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  readonly random?: IdRandom | undefined;
  readonly bus: Pick<EventBus, 'publish'>;
  readonly owners: () => Pick<ContextOwnership, 'tree'>;
}

/** Money in words. */
const dollars = (usd: number): string => formatCost(usd);

/**
 * The most a budget lets through over a window of `window` ms: all of it for one that never starts again or whose own
 * window is as long or longer; for a shorter window, its limit once for every one of its windows the longer one spans
 * (a budget of $1 a day allows $30 over 30 days, and any amount over all time).
 */
export function allowedOver(rule: Pick<BudgetRule, 'maxCost' | 'period'>, window: number): number {
  if (rule.period === 'all-time' || rule.period === 'per-turn' || rule.period.window >= window) return rule.maxCost;
  if (!Number.isFinite(window)) return Number.POSITIVE_INFINITY;
  return rule.maxCost * Math.ceil(window / rule.period.window);
}

/** A budget's period in words: "over 30 days", "in all". */
function periodWords(rule: Pick<BudgetRule, 'period'>): string {
  if (rule.period === 'all-time') return 'in all';
  if (rule.period === 'per-turn') return 'a turn';
  const days = rule.period.window / DAY;
  if (Number.isInteger(days)) return `over ${String(days)} ${days === 1 ? 'day' : 'days'}`;
  const hours = Math.max(1, Math.round(rule.period.window / 3_600_000));
  return `over ${String(hours)} ${hours === 1 ? 'hour' : 'hours'}`;
}

/** Sets and clears groups' budgets, and keeps people's Context page choices. */
export class ContextBudgets {
  readonly #deps: BudgetsDeps;

  constructor(deps: BudgetsDeps) {
    this.#deps = deps;
  }

  /**
   * A manager's budget for their group; refused (409) above a budget that already covers it, compared like for like
   * (`allowedOver`: what the other budget lets through over this one's window). Budgets of groups under it that the new
   * one wouldn't let through are lowered to fit, each told as a change.
   */
  async set(input: ContextBudgetSetArgs, who: Viewer): Promise<ContextBudgetResult> {
    const args = ContextBudgetSetArgs.parse(input);
    const scope = await viewScope(this.#deps.owners(), { group: args.group }, who);
    if (!scope.manages || scope.group === undefined) throw reject(403, 'NO_MANAGE', `only a manager of ${scope.label(args.group)} can set its budget`);
    const budgets = await allRows(this.#deps.store.table('budgets'));
    const window = args.days * DAY;
    // the groups above it, nearest first
    const above: string[] = [];
    for (let id = scope.group.parent; id !== undefined; id = scope.tree.find((one) => one.id === id)?.parent) above.push(id);
    const ceilings = budgets
      .filter((rule) => rule.period !== 'per-turn' && (rule.target.scope === 'hub' || rule.target.scope === 'work' || (rule.target.scope === 'contextGroup' && above.includes(rule.target.group))))
      .map((rule) => ({ rule, allows: allowedOver(rule, window) }));
    const lowest = ceilings.sort((a, b) => a.allows - b.allows)[0];
    if (lowest !== undefined && args.maxCost > lowest.allows + 1e-9) {
      const { rule } = lowest;
      const name = rule.target.scope === 'contextGroup' ? `the ${scope.label(rule.target.group)} group's budget` : rule.target.scope === 'work' ? 'the hub work budget' : 'the hub budget';
      const spread = lowest.allows === rule.maxCost ? '' : ` (at most ${dollars(lowest.allows)} over ${String(args.days)} days)`;
      throw reject(409, 'OVER_BUDGET', `${dollars(args.maxCost)} is more than ${name} of ${dollars(rule.maxCost)} ${periodWords(rule)}${spread}, which this group's work counts against too. Set ${dollars(lowest.allows)} or less.`);
    }
    const was = budgets.find((rule) => rule.target.scope === 'contextGroup' && rule.target.group === args.group);
    const rule: BudgetRule = {
      id: was?.id ?? mintId('budget', this.#deps.random), target: { scope: 'contextGroup', group: args.group }, period: { window }, maxCost: args.maxCost,
      onLimit: args.onLimit, setBy: who.actor,
    };
    await this.#deps.store.table('budgets').put(rule);
    this.#deps.log.info('context.budget.set', { group: args.group, maxCost: args.maxCost, days: args.days, by: who.actor });
    this.#deps.bus.publish('permission.changed', { by: who.actor, change: { kind: 'context-budget', group: args.group, action: 'set', maxCost: args.maxCost, days: args.days } });
    // the groups under it whose budgets this one wouldn't let through: lowered to what it allows over their windows
    const under = subtreeOf(args.group, scope.tree);
    const lowered: Array<{ group: string; maxCost: number }> = [];
    for (const child of budgets) {
      if (child.target.scope !== 'contextGroup' || child.target.group === args.group || !under.has(child.target.group) || child.period === 'per-turn') continue;
      const childWindow = child.period === 'all-time' ? Number.POSITIVE_INFINITY : child.period.window;
      const allows = allowedOver(rule, childWindow);
      if (child.maxCost <= allows + 1e-9) continue;
      await this.#deps.store.table('budgets').put({ ...child, maxCost: allows, setBy: who.actor });
      lowered.push({ group: child.target.group, maxCost: allows });
      this.#deps.log.info('context.budget.lowered', { group: child.target.group, from: child.maxCost, maxCost: allows, under: args.group, by: who.actor });
      const days = Number.isFinite(childWindow) ? Math.round(childWindow / DAY) : undefined;
      this.#deps.bus.publish('permission.changed', { by: who.actor, change: { kind: 'context-budget', group: child.target.group, action: 'set', maxCost: allows, ...(days === undefined ? {} : { days }) } });
    }
    return { rule, ...(lowered.length === 0 ? {} : { lowered }) };
  }

  /** Remove a group's budget (its managers). */
  async clear(args: ContextBudgetClearArgs, who: Viewer): Promise<ContextBudgetResult> {
    const scope = await viewScope(this.#deps.owners(), { group: args.group }, who);
    if (!scope.manages) throw reject(403, 'NO_MANAGE', `only a manager of ${scope.label(args.group)} can clear its budget`);
    const table = this.#deps.store.table('budgets');
    const rules = (await allRows(table)).filter((rule) => rule.target.scope === 'contextGroup' && rule.target.group === args.group);
    for (const rule of rules) await table.remove(rule.id);
    if (rules.length > 0) {
      this.#deps.log.info('context.budget.cleared', { group: args.group, by: who.actor });
      this.#deps.bus.publish('permission.changed', { by: who.actor, change: { kind: 'context-budget', group: args.group, action: 'cleared' } });
    }
    return { removed: rules.length > 0 };
  }

  /** A person's Context page choices, off until they choose. */
  async prefs(actor: Viewer['actor']): Promise<ContextPagePrefs> {
    const row = await this.#deps.store.table('actorSettings').get({ setting: CONTEXT_PAGE_SETTING, actor });
    const read = ContextPagePrefs.safeParse(row?.value);
    return read.success ? read.data : { justThisGroup: false };
  }

  async setPrefs(prefs: ContextPagePrefs, actor: Viewer['actor']): Promise<ContextPagePrefs> {
    const value = ContextPagePrefs.parse(prefs);
    await this.#deps.store.table('actorSettings').put({ setting: CONTEXT_PAGE_SETTING, actor, value: Json.parse(value), setBy: actor, updatedAt: this.#deps.clock() });
    return value;
  }
}
