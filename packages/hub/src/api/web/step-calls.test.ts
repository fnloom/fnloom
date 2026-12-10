/** A run's model calls as the tree shows them: tries folded into the call that tried the step again, in start order. */
import { LlmInteraction, RunId, TurnId, type LlmInteractionId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { stepCalls } from './runs.ts';

const call = (id: string, iteration: number, startedAt: number, status: LlmInteraction['status'], cost = 0): LlmInteraction => LlmInteraction.parse({
  id: `llm_${id}`, turn: TurnId.parse('trn_1'), run: RunId.parse('run_1'), iteration, provider: 'p', model: 'm', request: { messages: [] }, cost, status, priority: 'interactive',
  queuedAt: 0, startedAt, ...(status === 'failed' ? { error: `${id} failed` } : {}),
});
const ids = (rows: ReturnType<typeof stepCalls>): string[][] => rows.map((row) => [row.id, ...(row.attempts ?? []).map((one) => one.id)].map((id: LlmInteractionId) => id.slice(4)));

describe('a run’s model calls in the tree', () => {
  it('fold failed tries into the call that tried again, by start time whatever order they came in', () => {
    const rows = stepCalls([call('done', 0, 30, 'done', 0.01), call('first', 0, 10, 'failed'), call('second', 0, 20, 'failed', 0.001)]);
    expect(ids(rows)).toEqual([['done', 'first', 'second']]);
    expect(rows[0]).toMatchObject({ status: 'done', cost: 0.011 });
  });

  it('keep a call that answered as its own row, even in the same step (core asking again after bad args)', () => {
    expect(ids(stepCalls([call('ask', 0, 10, 'done', 0.01), call('again', 0, 20, 'done', 0.01), call('next', 1, 30, 'done')]))).toEqual([['ask'], ['again'], ['next']]);
  });

  it('leave a step that never answered as its last failed or stopped try, with the ones before it', () => {
    const rows = stepCalls([call('a', 2, 10, 'failed'), call('b', 2, 20, 'aborted')]);
    expect(ids(rows)).toEqual([['b', 'a']]);
    expect(rows[0]?.status).toBe('aborted');
  });
});
