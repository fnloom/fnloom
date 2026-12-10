/**
 * A limit that was hit, as the chat offers to change it (`core/limits.ts`): its value in the unit a person types
 * (minutes, dollars, steps), the "more" a one-click carry-on gives, the words of its buttons, and where an admin
 * changes a limit set elsewhere (a budget, a system's setting, the models).
 */
import { formatCost, limitInfo, limitValueText, limitWords, SystemName, type LimitHit, type LimitKind, type LimitSettings, type LimitUnit } from '@fnloom/core';
import type { RouteLocationRaw } from 'vue-router';
import { links } from '../../app/routes.ts';

/** What a person chose for a limit: the new value (in the limit's own unit), for how long, and whether to carry on now. */
export interface LimitChoice {
  readonly value: number;
  readonly for: 'once' | 'always';
  readonly carryOn: boolean;
}

/** How a limit's value is typed: the scale from its stored unit, the word beside the box, and the smallest step. */
export interface LimitInput {
  readonly scale: number;
  readonly suffix: string;
  readonly step: number;
  readonly min: number;
}

/** How a unit is typed in the limit dialog: time in minutes, spend in dollars, the rest as counts. */
export function limitInput(unit: LimitUnit): LimitInput {
  switch (unit) {
    case 'ms': return { scale: 60_000, suffix: 'min', step: 1, min: 1 };
    case 'usd': return { scale: 1, suffix: '$', step: 0.25, min: 0.01 };
    case 'steps': return { scale: 1, suffix: 'steps', step: 1, min: 1 };
    case 'tokens': return { scale: 1, suffix: 'tokens', step: 1_000, min: 1 };
    case 'calls': return { scale: 1, suffix: 'calls', step: 1, min: 1 };
    case 'results': return { scale: 1, suffix: 'results', step: 10, min: 1 };
    case 'levels': return { scale: 1, suffix: 'levels', step: 1, min: 1 };
    case 'failures': return { scale: 1, suffix: 'in a row', step: 1, min: 1 };
  }
}

/**
 * What "Continue with more" asks for in one click: ten more minutes (or double a shorter time), a dollar more (or
 * double a bigger spend), half again as many steps (at least ten), double anything else; never past the ceiling.
 */
export function moreOf(hit: Pick<LimitHit, 'value' | 'unit' | 'max'>): number {
  const { value, unit } = hit;
  const more = unit === 'ms' ? value + Math.max(600_000, value)
    : unit === 'usd' ? value + Math.max(1, value)
      : unit === 'steps' ? value + Math.max(10, Math.ceil(value / 2))
        : value * 2;
  return hit.max === undefined ? more : Math.min(more, hit.max);
}

/** What a quick raise adds, in words, for the buttons on a working card or the status bar: "+10 min", "+$1.00" (formatCost). */
export function bumpLabel(unit: LimitUnit, by: number): string {
  return unit === 'ms' ? `+${limitValueText(by, 'ms')}` : unit === 'usd' ? `+${formatCost(by)}` : `+${limitValueText(by, unit)}`;
}

/** The main button's words: what carrying on gives. */
export function carryOnLabel(kind: LimitKind): string {
  const unit = limitInfo(kind).unit;
  const what = unit === 'ms' ? 'more time' : unit === 'usd' ? 'more to spend' : unit === 'steps' ? 'more steps' : unit === 'tokens' ? 'more tokens' : unit === 'calls' ? 'more calls' : '';
  return what === '' ? 'Continue' : `Continue with ${what}`;
}

/** The stop line: "Stopped: turn time (10 min)", and while a call waited for approval, said so. */
export function stoppedLine(hit: LimitHit): string {
  return `Stopped: ${limitWords(hit)}${hit.waiting === true ? ', while a call waited for approval' : ''}`;
}

/** Who may change a limit, for a person who can't. */
export function changerLine(hit: LimitHit): string {
  return hit.changeBy === 'admin' ? 'An admin can change this limit.' : 'The chat\'s owner or an admin can change this limit.';
}

/** Whether a limit can be changed right here (a small dialog), rather than only on its own page. */
export function changedHere(kind: LimitKind): boolean {
  return limitInfo(kind).actions.includes('change') || limitInfo(kind).actions.includes('continue') || limitInfo(kind).actions.includes('resume');
}

/** The page a limit set elsewhere is changed on (for an admin), or undefined when it is changed here. */
export function limitPage(hit: LimitHit): RouteLocationRaw | undefined {
  switch (hit.where.place) {
    case 'admin-limits': return links.limits();
    case 'admin-models': return links.models('models');
    case 'admin-providers': return links.models();
    case 'system-config': {
      const system = SystemName.safeParse(hit.where.system);
      return system.success ? links.system(system.data, 'config') : links.systems();
    }
    case 'agent': return links.fns();
    case 'turn': case 'subagent': case 'chat': case 'compaction': return undefined;
  }
}

/**
 * A hit with the most the person may raise it to, for the dialog's range: the admin's ceiling for a turn's or a
 * subagent's limit (none for an admin, who may go past it), else what the hub said.
 */
export function withCeiling(hit: LimitHit, settings: LimitSettings, admin: boolean): LimitHit {
  if (admin) {
    const { max: _max, ...open } = hit;
    return open;
  }
  const turn = settings.turn.ceilings;
  const sub = settings.subagent.ceilings;
  const max = hit.kind === 'turn-time' ? turn.time : hit.kind === 'turn-cost' ? turn.cost : hit.kind === 'turn-steps' ? turn.steps
    : hit.kind === 'subagent-time' ? sub.time : hit.kind === 'subagent-cost' ? sub.cost : hit.kind === 'subagent-steps' ? sub.steps : hit.max;
  return max === undefined ? hit : { ...hit, max };
}

/** Whether a person may change a limit: one a person changes, in their own chat (`sends`: they own it), or any for an admin. */
export function mayChangeLimit(hit: Pick<LimitHit, 'changeBy'>, who: { admin: boolean; sends: boolean }): boolean {
  return who.admin || (hit.changeBy === 'person' && who.sends);
}
