import { RunId } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { DeadlineTimers, TIMER_STEP_MAX } from './deadlines.ts';
import { awaitingReply, providerLimitOf, NO_STEP_LIMIT, stepsTaken, subagentBrief, subagentSteps, wrapUpMargin, wrapUpNote } from './agent.ts';

describe('steps', () => {
  it('counts rounds of fn calls since the agent started or was continued, not its answers sent back or a call\'s retries', () => {
    expect(stepsTaken({ iteration: 5 })).toBe(5);
    expect(stepsTaken({ iteration: 9, from: 5 })).toBe(4);
    // two answers that didn't fit and went back to it are not steps
    expect(stepsTaken({ iteration: 9, from: 5, refusals: 2 })).toBe(2);
  });

  it('gives a subagent its own step limit, or none, never its agent\'s per-message one', () => {
    const limits = { maxSpend: 1, timeout: 60_000, depth: 0 };
    expect(subagentSteps({ limits })).toBe(NO_STEP_LIMIT);
    expect(subagentSteps({ limits: { ...limits, maxSteps: 300 } })).toBe(300);
    expect(subagentSteps({ maxSteps: 12, limits })).toBe(12);
  });
});

describe('a subagent near its limits', () => {
  it('is told a minute before its time runs out (a fifth of it when it has under five minutes)', () => {
    expect(wrapUpMargin(600_000)).toBe(60_000);
    expect(wrapUpMargin(120_000)).toBe(24_000);
    expect(wrapUpNote({ kind: 'subagent-time', left: 45_000 })).toMatch(/^<limit_warning>about 45 s of your time is left\. Stop calling fns now/);
    expect(wrapUpNote({ kind: 'subagent-steps', left: 2 })).toContain('you have 2 steps left');
    expect(wrapUpNote({ kind: 'subagent-cost', left: 0.3 })).toContain('about $0.30 of your spending left');
  });

  it('reads its limits and how to report when blocked with each message it is handed', () => {
    const brief = subagentBrief({ limits: { maxSpend: 2, timeout: 1_800_000, depth: 0 } });
    expect(brief).toContain('30 min of time, $2.00 to spend, no step limit');
    expect(brief).toContain('answer right away with what you found so far and exactly what blocked you');
    expect(awaitingReply({ fn: 'fs/bash', createdAt: 0 }, 150_000)).toMatch(/^fs\/bash is still waiting for the person's approval \(3 min so far\)/);
  });
});

describe('a provider\'s limit', () => {
  it('is read from its error, so the stop names it', () => {
    expect(providerLimitOf('400: This model\'s maximum context length is 128000 tokens')).toBe('context-window');
    expect(providerLimitOf('prompt is too long: 210000 tokens > 200000 maximum')).toBe('context-window');
    expect(providerLimitOf('max_tokens reached')).toBe('output-tokens');
    expect(providerLimitOf('402 Payment Required: insufficient credits')).toBe('provider-spend');
    expect(providerLimitOf('429 Too Many Requests')).toBe('rate-limit');
    expect(providerLimitOf('socket hang up')).toBeUndefined();
  });
});

describe('a far deadline', () => {
  it('is armed in steps a timer can wait, and fires once at its time', () => {
    vi.useFakeTimers();
    try {
      const timers = new DeadlineTimers(() => Date.now());
      let fired = 0;
      timers.arm(RunId.parse('run_far'), Date.now() + TIMER_STEP_MAX + 5_000, () => { fired += 1; });
      vi.advanceTimersByTime(TIMER_STEP_MAX);
      expect(fired).toBe(0);
      expect(timers.armed(RunId.parse('run_far'))).toBe(true);
      vi.advanceTimersByTime(5_000);
      expect(fired).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
