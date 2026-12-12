/**
 * The code system's config page: limits left to the machine are dropped from the config, a run shorter than a tenth
 * of a second is refused, a test run is said in words, and the page asks code for the machine's limits, shows a first
 * run that there is nothing to set up, and sends a test run with the limits it holds.
 */
import type { Delivery } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { code } from '../shared/index.ts';
import { codeProblems, trialOutcome, withLimits, type CodeConfigValue } from './config.ts';
import CodeConfigPage from './CodeConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

describe('the code config’s logic', () => {
  it('keeps only the limits that are set', () => {
    expect(withLimits({}, { timeout: 5_000 })).toEqual({ limits: { timeout: 5_000 } });
    expect(withLimits({ limits: { timeout: 5_000 } }, { timeout: undefined })).toEqual({});
  });

  it('refuses a run shorter than a tenth of a second', () => {
    expect(codeProblems({ limits: { timeout: 50 } })['limits.timeout']).toEqual(['Give a run at least a tenth of a second.']);
    expect(codeProblems({ limits: { timeout: 100, maxCalls: 0 } })).toEqual({});
  });

  it('says what a test run found', () => {
    expect(trialOutcome({ ok: true, ms: 2.5, result: '{"total":108.25}' })).toMatchObject({ ok: true, title: 'It ran in 2.5 ms' });
    expect(trialOutcome({ ok: false, problem: 'The program ran past 100 ms.' })).toEqual({ ok: false, title: 'The test program didn’t run', detail: 'The program ran past 100 ms.' });
  });
});

function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

function page(config: CodeConfigValue | undefined) {
  const changes: CodeConfigValue[] = [];
  const send = {
    program_defaults: vi.fn((_input: unknown) => answered({ timeout: 45_000, maxCalls: 20, maxComplexity: 800 })),
    try_program: vi.fn((_input: unknown) => answered({ ok: true, ms: 1, result: '{"total":108.25,"note":"100 at 8.25%"}' })),
  };
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'code', page: 'config' });
  const run = new Proxy({}, { get: () => () => Promise.reject(new Error('no runs here')) });
  const wrapper = mount(CodeConfigPage, {
    props: {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in for the system client: the page only sends its checks
      config, type: code.defs.config, validate: () => Promise.resolve([]), system: { online: true, send, run } as never,
      change: (value: CodeConfigValue) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes, send };
}

describe('the code config page', () => {
  it('says there is nothing to set up, and shows the machine’s limits', async () => {
    const { wrapper } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('nothing to set up');
    expect(wrapper.find('[data-testid="code-timeout"]').text()).toContain('45 seconds');
    expect(wrapper.text()).toContain('complexity over 800');
  });

  it('sends a test run with the limits it holds', async () => {
    const { wrapper, send } = page({ limits: { maxCalls: 5 } });
    await wrapper.find('[data-testid="code-trial"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(send.try_program).toHaveBeenCalledWith({ limits: { maxCalls: 5 } });
    expect(wrapper.find('[data-testid="config-check-outcome"]').text()).toContain('It ran in 1 ms');
  });
});
