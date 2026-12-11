/**
 * The input config page: a limit out of range in words, and the page: a first run hands nothing back (the page saves
 * its empty config as it stands), and a limit typed is handed back (blank goes back to the machine's).
 */
import type { SystemClient } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { input, type InputContract } from '../shared/index.ts';
import { inputProblems, type InputConfigValue } from './config.ts';
import InputConfig from './InputConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

describe('the input config logic', () => {
  it('takes from 1 to 100 questions', () => {
    expect(inputProblems({})).toEqual({});
    expect(inputProblems({ maxFields: 12 })).toEqual({});
    expect(inputProblems({ maxFields: 0 })['maxFields']?.[0]).toContain('at least one');
    expect(inputProblems({ maxFields: 500 })['maxFields']?.[0]).toContain('At most 100');
  });
});

function page(config: InputConfigValue | undefined) {
  const changes: InputConfigValue[] = [];
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'input', page: 'config' });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the page sends nothing
  const system = { send: {} } as unknown as SystemClient<InputContract['defs']>;
  const held: { setProps?: (props: { config: InputConfigValue }) => Promise<void> } = {};
  const wrapper = mount(InputConfig, {
    props: { config, type: input.defs.config, validate: () => Promise.resolve([]), system, change: (value: InputConfigValue) => { changes.push(value); void held.setProps?.({ config: value }); } },
    global: { provide },
  });
  held.setProps = (next) => wrapper.setProps(next);
  return { wrapper, changes };
}

describe('the input config page', () => {
  it('saves a first run as it stands, and hands back a limit typed', async () => {
    const first = page(undefined);
    await flushPromises();
    expect(first.wrapper.find('[data-testid="config-start"]').text()).toContain('nothing to set up');
    expect(first.changes).toEqual([]);
    const { wrapper, changes } = page({});
    await wrapper.find('[data-testid="input-max-fields"] input').setValue('12');
    expect(changes.at(-1)).toEqual({ maxFields: 12 });
    await wrapper.find('[data-testid="input-max-fields"] input').setValue('');
    expect(changes.at(-1)).toEqual({});
  });
});
