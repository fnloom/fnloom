import { describe, expect, it } from 'vitest';
import {
  durationWords, effectiveLimits, effectiveLimitText, LIMIT_FIELDS, LIMIT_INFO, LIMIT_KINDS, LIMITS_DEFAULT, limitActions, limitFromWords, limitHitFrom, subagentLimitsSentence, limitHit, LimitHit, LimitSettings, limitValueText, limitWords, withinCeiling, type LimitAction,
} from './limits.ts';
import { FnError } from './run.ts';

/** The actions that change a limit or open where it is set: every kind must have one. */
const CHANGES: readonly LimitAction[] = ['change', 'open', 'continue', 'resume', 'rerun'];

describe('limits that are hit', () => {
  it('gives every kind of limit a way to change it: a limit with no "change this" action doesn\'t ship', () => {
    for (const kind of LIMIT_KINDS) {
      const info = LIMIT_INFO[kind];
      expect(info, kind).toBeDefined();
      expect(info.label.length, kind).toBeGreaterThan(0);
      expect(info.actions.some((action) => CHANGES.includes(action)), `${kind} has no action that changes it`).toBe(true);
      // the person who may change it is always offered something, and one who may not can ask
      expect(limitActions({ kind, changeBy: info.changeBy }, true).length, kind).toBeGreaterThan(0);
      expect(limitActions({ kind, changeBy: info.changeBy }, false), kind).toEqual(['request']);
    }
    // no kind without facts, and no facts without a kind
    expect(Object.keys(LIMIT_INFO).sort()).toEqual([...LIMIT_KINDS].sort());
  });

  it('says a limit in words, as the stop notice names it', () => {
    expect(limitWords({ kind: 'turn-time', value: 600_000, unit: 'ms' })).toBe('turn time (10 min)');
    expect(limitWords({ kind: 'subagent-cost', value: 2, unit: 'usd' })).toBe('subagent spend ($2.00)');
    expect(limitWords({ kind: 'turn-steps', value: 24, unit: 'steps' })).toBe('steps per turn (24 steps)');
    expect(limitValueText(0.5, 'usd')).toBe('$0.50');
    // a provider's limit, whose value isn't known where it is hit, is named alone
    expect(limitWords({ kind: 'rate-limit', value: 0, unit: 'calls' })).toBe('model rate limit');
    expect(limitValueText(50_000, 'tokens')).toBe('50,000 tokens');
    expect(durationWords(500)).toBe('500 ms');
    expect(durationWords(45_000)).toBe('45 s');
    expect(durationWords(5_400_000)).toBe('1 h 30 min');
    expect(durationWords(7_200_000)).toBe('2 h');
  });

  it('fills a hit from its kind, and rides on a run\'s error', () => {
    const hit = limitHit('turn-time', 600_000, { where: { place: 'turn', turn: 'trn_a' } });
    expect(hit).toEqual({ kind: 'turn-time', value: 600_000, unit: 'ms', scope: 'turn', changeBy: 'person', where: { place: 'turn', turn: 'trn_a' } });
    expect(LimitHit.parse(hit)).toEqual(hit);
    expect(FnError.parse({ class: 'fatal', message: 'The turn ran out of time.', code: 'timeout', limit: hit }).limit).toEqual(hit);
  });
});

describe('limit settings', () => {
  it('has no built-in ceiling, and the env vars\' defaults for a subagent\'s time and spend, with no step limit', () => {
    expect(LimitSettings.parse(LIMITS_DEFAULT)).toEqual(LIMITS_DEFAULT);
    const effective = effectiveLimits(LIMITS_DEFAULT);
    for (const field of LIMIT_FIELDS) {
      expect(effective.subagent.ceilings[field], field).toEqual({ from: 'none' });
      expect(effective.turn.ceilings[field], field).toEqual({ from: 'none' });
    }
    expect(effective.subagent.defaults.time).toEqual({ value: 30 * 60_000, from: 'env', setting: 'FNLOOM_SUBAGENT_TIME' });
    expect(effective.subagent.defaults.cost).toEqual({ value: 2, from: 'env', setting: 'FNLOOM_SUBAGENT_COST' });
    expect(effective.subagent.defaults.steps).toEqual({ from: 'none' });
    expect(effective.turn.defaults.cost).toEqual({ value: 0.5, from: 'env', setting: 'FNLOOM_TURN_COST' });
    // no week cap: any time an admin wants, and longer
    expect(LimitSettings.parse({ turn: { ceilings: { time: 30 * 86_400_000 } }, subagent: { defaults: {}, ceilings: {} } }).turn.ceilings.time).toBe(30 * 86_400_000);
  });

  it('says each limit in force with where it comes from', () => {
    const effective = effectiveLimits({ turn: { ceilings: {} }, subagent: { defaults: { cost: 3 }, ceilings: { time: 24 * 3_600_000 } } });
    expect(effectiveLimitText(effective.subagent.defaults.time, 'ms')).toBe('30 min (default, FNLOOM_SUBAGENT_TIME)');
    expect(effectiveLimitText(effective.subagent.defaults.cost, 'usd')).toBe('$3.00 (set by an admin)');
    expect(effectiveLimitText(effective.subagent.ceilings.time, 'ms', true)).toBe('24 h (admin ceiling)');
    expect(effectiveLimitText(effective.subagent.ceilings.cost, 'usd', true)).toBe('no ceiling');
    expect(limitFromWords('chat')).toBe('set for this chat');
    expect(limitHitFrom({ kind: 'turn-time', from: 'env' })).toBe('default, FNLOOM_TURN_TIME');
    expect(subagentLimitsSentence(effectiveLimits(LIMITS_DEFAULT).subagent)).toBe("By default it gets 30 min, $2.00 and no step limit (the hub's defaults). There is no ceiling: ask for what the job needs.");
    expect(subagentLimitsSentence(effective.subagent)).toBe("By default it gets 30 min, $3.00 and no step limit (the hub's defaults). An admin set these ceilings: 24 h; anything else has no ceiling.");
  });

  it('holds what was asked to its ceiling, and says when it lowered it', () => {
    expect(withinCeiling(5, 2, 25)).toEqual({ value: 5 });
    expect(withinCeiling(undefined, 2, 25)).toEqual({ value: 2 });
    expect(withinCeiling(50, 2, 25)).toEqual({ value: 25, lowered: 50 });
    // a default over the ceiling is held to it too, without a note (nobody asked for it)
    expect(withinCeiling(undefined, 30, 25)).toEqual({ value: 25 });
    // no request and no default: no limit at all
    expect(withinCeiling(undefined, undefined, 1_000)).toEqual({ value: undefined });
    expect(withinCeiling(5_000, undefined, undefined)).toEqual({ value: 5_000 });
  });
});
