/** A run's progress: merging its reports, and reading it as an MCP progress report. */
import { describe, expect, it } from 'vitest';
import { mcpProgress, mergeProgress } from './run.ts';

describe('run progress', () => {
  it('merges reports: a fraction replaces the last, a step joins the others', () => {
    const steps = mergeProgress(mergeProgress(undefined, { step: 'a', status: 'done' }), { step: 'b', status: 'active', detail: 'half' });
    expect(steps).toEqual({ steps: { a: { status: 'done' }, b: { status: 'active', detail: 'half' } } });
    expect(mergeProgress(steps, { fraction: 0.3, message: 'm' })).toEqual({ fraction: 0.3, message: 'm' });
    expect(mergeProgress({ fraction: 0.3 }, { step: 'a', status: 'active' })).toEqual({ steps: { a: { status: 'active' } } });
  });

  it('reads as an MCP progress report: a fraction, steps, or waiting for approval', () => {
    expect(mcpProgress(undefined)).toBeUndefined();
    expect(mcpProgress(undefined, 'running')).toBeUndefined();
    expect(mcpProgress(undefined, 'awaiting-approval')).toEqual({ progress: 0, message: 'Waiting for approval in the hub.' });
    expect(mcpProgress({ fraction: 0.25 })).toEqual({ progress: 0.25, total: 1 });
    expect(mcpProgress({ fraction: 0.5, message: 'copying' })).toEqual({ progress: 0.5, total: 1, message: 'copying' });
    expect(mcpProgress({ steps: { read: { status: 'done' }, write: { status: 'active', detail: 'a.txt' }, send: { status: 'active' }, tidy: { status: 'pending' } } }))
      .toEqual({ progress: 1.5, message: 'write: a.txt; send' });
    expect(mcpProgress({ steps: { read: { status: 'done' }, write: { status: 'skipped' }, last: { status: 'failed' } } })).toEqual({ progress: 3 });
  });
});
