import { describe, expect, it } from 'vitest';
import { NO_STEP_LIMIT, stepsTaken, subagentSteps } from './agent.ts';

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
