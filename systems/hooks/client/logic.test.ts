/**
 * The hooks pages' logic: a hook in words, its badge, and the fns' outputs read with the contract's shapes; and
 * the config page's limits set or left out, with the problems to fix before saving.
 */
import { Json } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { hooksProblems, withKeep, withLimit } from './config.ts';
import { eventWords, firingsOf, listOf, statusOf, hookWords } from './logic.ts';

const view = { hook: 'hooks/done_tasks', title: '', events: ['tasks/task.state_changed', '*/mail.received'], when: 'only when done', target: 'hooks/notify', notify: 'failed', mode: 'each' } as const;

describe('the hook pages', () => {
  it('say a hook in words, and its status', () => {
    expect(eventWords('tasks/*')).toBe('anything from tasks');
    const [first] = listOf(Json.parse({ items: [view] }));
    if (first === undefined) throw new Error('not read');
    expect(hookWords(first)).toBe('When tasks: task state changed or any system: mail received, only when done: runs hooks/notify.');
    expect(listOf(Json.parse({ items: [{ ...view, stale: 'Its event changed.' }] })).map(statusOf)[0]).toEqual({ label: 'Needs a look', tone: 'warn' });
    expect(listOf(Json.parse({ items: [{ ...view, paused: {} }] })).map(statusOf)[0]?.label).toBe('Paused');
  });

  it('read firings with their times as the wire sends them', () => {
    expect(firingsOf({ items: [{ hook: 'hooks/x', version: 1, event: 'evt_1', key: 'k', at: '2026-12-14T09:00:00.000Z', status: 'ran', manual: false }] })[0]?.at).toBe(Date.parse('2026-12-14T09:00:00.000Z'));
  });
});

describe('the hooks config page', () => {
  it('sets a limit or leaves it out for its default, and says what to fix', () => {
    expect(withLimit({}, 'maxDepth', 3)).toEqual({ maxDepth: 3 });
    expect(withLimit({ maxDepth: 3 }, 'maxDepth', undefined)).toEqual({});
    expect(withKeep({}, { days: 10 })).toEqual({ keep: { days: 10, failedDays: 90, skipped: 100 } });
    expect(hooksProblems({ maxDepth: 11, parallel: 0, spendPerDay: -1 })).toEqual({ maxDepth: ['A whole number from 1 to 10.'], parallel: ['A whole number, 1 or more.'], spendPerDay: ['Give an amount of 0 or more.'] });
  });
});
