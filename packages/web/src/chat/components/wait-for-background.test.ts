/** "Wait for these": the Background strip's switch, the held message's bar, and the mark on a held message. */
import { QualifiedName, RunId, type ChatMessage } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { message, run, T0 } from '../test/fakes.ts';
import type { RunView } from '../logic/runs.ts';
import BackgroundStrip from './BackgroundStrip.vue';
import WaitingMessageBar from './WaitingMessageBar.vue';
import UserMessage from './UserMessage.vue';

afterEach(() => { document.body.innerHTML = ''; });

const A = RunId.parse('run_a');
const B = RunId.parse('run_b');
const byId = (...runs: RunView[]): ReadonlyMap<RunId, RunView> => new Map(runs.map((r) => [r.id, r]));

describe('BackgroundStrip: Wait for these', () => {
  it('offers the switch only when asked, and flips it', async () => {
    const runs = [run({ id: 'run_a', fn: 'hub/plan', status: 'running', background: true, startedAt: T0 - 5_000 })];
    expect(mount(BackgroundStrip, { props: { runs, now: T0 } }).find('[data-testid=background-wait]').exists()).toBe(false);
    const strip = mount(BackgroundStrip, { props: { runs, now: T0, wait: false } });
    const button = strip.get('[data-testid=background-wait]');
    expect(button.text()).toBe('Wait for these');
    expect(button.attributes('aria-pressed')).toBe('false');
    await button.trigger('click');
    expect(strip.emitted('update:wait')).toEqual([[true]]);
    await strip.setProps({ wait: true });
    expect(strip.get('[data-testid=background-wait]').text()).toBe('Next message waits');
    expect(strip.get('[data-testid=background-wait]').attributes('aria-pressed')).toBe('true');
    await strip.get('[data-testid=background-wait]').trigger('click');
    expect(strip.emitted('update:wait')?.[1]).toEqual([false]);
  });

  it('keeps the switch on a phone where several runs fold to one chip', () => {
    const runs = [
      run({ id: 'run_a', fn: 'hub/plan', status: 'running', background: true }), run({ id: 'run_b', fn: 'hub/subagent', status: 'running', background: true }),
    ];
    const phone = mount(BackgroundStrip, { props: { runs, now: T0, compact: true, wait: true } });
    expect(phone.get('[data-testid=background-folded]').text()).toContain('2 running');
    expect(phone.get('[data-testid=background-wait]').text()).toBe('Next message waits');
  });
});

describe('WaitingMessageBar', () => {
  const held = (runs: RunId[] = [A, B]): ChatMessage => message({ parts: [{ type: 'text', text: 'Then email it to Bo' }], hold: { runs, state: 'waiting' } });

  it('says how many runs it still waits for, and which, with the message', () => {
    const bar = mount(WaitingMessageBar, { props: { message: held(), runs: byId(run({ id: 'run_a', fn: 'hub/plan', status: 'running' }), run({ id: 'run_b', fn: 'fs/bash', status: 'done' })) } });
    expect(bar.get('[data-testid=waiting-message]').attributes('role')).toBe('status');
    expect(bar.text()).toContain('Waiting for 1 background run, then sending…');
    expect(bar.text()).toContain('Plan');
    expect(bar.text()).not.toContain('Bash');
    expect(bar.text()).toContain('“Then email it to Bo”');
  });

  it('counts a run the chat doesn\'t know as still going, and says when all have ended', async () => {
    const bar = mount(WaitingMessageBar, { props: { message: held(), runs: byId() } });
    expect(bar.text()).toContain('Waiting for 2 background runs, then sending…');
    await bar.setProps({ runs: byId(run({ id: 'run_a', fn: QualifiedName.parse('hub/plan'), status: 'done' }), run({ id: 'run_b', fn: 'fs/bash', status: 'failed' })) });
    expect(bar.text()).toContain('The background work has finished; sending…');
  });

  it('sends now or cancels, and holds both while one is under way', async () => {
    const bar = mount(WaitingMessageBar, { props: { message: held([A]), runs: byId() } });
    await bar.get('[data-testid=waiting-now]').trigger('click');
    await bar.get('[data-testid=waiting-cancel]').trigger('click');
    expect(bar.emitted('now')).toHaveLength(1);
    expect(bar.emitted('cancel')).toHaveLength(1);
    await bar.setProps({ busy: true });
    expect(bar.get('[data-testid=waiting-now]').attributes('disabled')).toBeDefined();
    expect(bar.get('[data-testid=waiting-cancel]').attributes('disabled')).toBeDefined();
  });
});

describe('UserMessage: a held message', () => {
  const props = { mine: true, authorName: 'You', now: T0, commandName: (c: QualifiedName) => c, suggestions: { context: [], fns: [] }, actions: [] };

  it('is marked while it waits, and once called off says the AI never read it', async () => {
    const view = mount(UserMessage, { props: { ...props, message: message({ hold: { runs: [A], state: 'waiting' } }) } });
    expect(view.get('[data-testid=message-waiting]').text()).toBe('Waiting');
    await view.setProps({ message: message({ hold: { runs: [A], state: 'cancelled', at: T0 } }) });
    expect(view.find('[data-testid=message-waiting]').exists()).toBe(false);
    expect(view.get('[data-testid=message-waiting-cancelled]').text()).toBe('Not sent');
    await view.setProps({ message: message({ hold: { runs: [A], state: 'sent', at: T0 } }) });
    expect(view.find('[data-testid=message-waiting-cancelled]').exists()).toBe(false);
  });
});
