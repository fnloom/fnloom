/**
 * A limit that was hit, as the chat offers to change it (`core/limits.ts`): its value in the unit a person types
 * (minutes, dollars, steps), the "more" a one-click carry-on gives, the words of its buttons, and where an admin
 * changes a limit set elsewhere (a budget, a system's setting, the models).
 */
import {
  formatCost, LIMIT_ENV, limitFromWords, limitHitFrom, limitInfo, limitValueText, SystemName, type EffectiveLimits, type LimitFrom, type LimitHit, type LimitKind, type LimitUnit,
} from '@fnloom/core';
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

/**
 * A hit limit in words with where its value came from: "turn time (10 min; default, FNLOOM_TURN_TIME)"; a limit whose
 * value isn't known (a provider's) is named alone.
 */
export function limitWithSource(hit: LimitHit): string {
  const label = limitInfo(hit.kind).label;
  if (hit.value <= 0) { return label; }
  const from = limitHitFrom(hit);
  return `${label} (${limitValueText(hit.value, hit.unit)}${from === undefined ? '' : `; ${from}`})`;
}

/** The stop line: "Stopped: turn time (10 min; default, FNLOOM_TURN_TIME)", and while a call waited for approval, said so. */
export function stoppedLine(hit: LimitHit): string {
  return `Stopped: ${limitWithSource(hit)}${hit.waiting === true ? ', while a call waited for approval' : ''}`;
}

/** A turn's or subagent's limit with where it came from: "30 min (default, FNLOOM_SUBAGENT_TIME)", "10 h (asked for)". */
export function limitFromText(value: number, unit: LimitUnit, from: LimitFrom | undefined, setting?: string): string {
  const text = limitValueText(value, unit);
  return from === undefined ? text : `${text} (${limitFromWords(from, from === 'env' ? setting : undefined)})`;
}

/** The env var a turn's or subagent's time or spend default comes from. */
export function envSettingOf(of: 'turn' | 'subagent', field: 'time' | 'cost' | 'steps'): string | undefined {
  return field === 'steps' ? undefined : LIMIT_ENV[of][field];
}

/** The ceiling over a limit, in words, for its dialog: "up to 24 h (admin ceiling)" or "no ceiling". */
export function ceilingText(max: number | undefined, unit: LimitUnit): string {
  return max === undefined ? 'no ceiling' : `up to ${limitValueText(max, unit)} (admin ceiling)`;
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

/** The admin-ceiling field a turn's or subagent's limit kind is held to. */
const CEILING_OF: Partial<Record<LimitKind, ['turn' | 'subagent', 'time' | 'cost' | 'steps' | 'tokens' | 'calls']>> = {
  'turn-time': ['turn', 'time'], 'turn-cost': ['turn', 'cost'], 'turn-steps': ['turn', 'steps'],
  'subagent-time': ['subagent', 'time'], 'subagent-cost': ['subagent', 'cost'], 'subagent-steps': ['subagent', 'steps'],
  'subagent-tokens': ['subagent', 'tokens'], 'subagent-calls': ['subagent', 'calls'],
};

/**
 * A hit with the most the person may raise it to, for the dialog's range: for a turn's or a subagent's limit, the
 * ceiling an admin set (none out of the box, and none for an admin, who may go past it); else what the hub said.
 */
export function withCeiling(hit: LimitHit, limits: EffectiveLimits, admin: boolean): LimitHit {
  const { max: _max, ...open } = hit;
  if (admin) { return open; }
  const of = CEILING_OF[hit.kind];
  if (of === undefined) { return hit; }
  const max = limits[of[0]].ceilings[of[1]].value;
  return max === undefined ? open : { ...open, max };
}

/** Whether a person may change a limit: one a person changes, in their own chat (`sends`: they own it), or any for an admin. */
export function mayChangeLimit(hit: Pick<LimitHit, 'changeBy'>, who: { admin: boolean; sends: boolean }): boolean {
  return who.admin || (hit.changeBy === 'person' && who.sends);
}
