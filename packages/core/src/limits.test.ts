import { describe, expect, it } from 'vitest';
import {
  durationWords, LIMIT_INFO, LIMIT_KINDS, LIMITS_DEFAULT, limitActions, limitHit, LimitHit, LimitSettings, limitValueText, limitWords, withinCeiling, type LimitAction,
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
  it('defaults to hours and tens of dollars for subagents, and no step limit unless set', () => {
    expect(LimitSettings.parse(LIMITS_DEFAULT)).toEqual(LIMITS_DEFAULT);
    expect(LIMITS_DEFAULT.subagent.defaults.steps).toBeUndefined();
    expect(LIMITS_DEFAULT.subagent.ceilings.time).toBeGreaterThanOrEqual(3_600_000);
    expect(LIMITS_DEFAULT.subagent.ceilings.cost).toBeGreaterThanOrEqual(10);
    expect(LIMITS_DEFAULT.subagent.ceilings.steps).toBeGreaterThanOrEqual(1_000);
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
