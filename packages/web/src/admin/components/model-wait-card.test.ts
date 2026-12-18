/**
 * Settings › Hub › Waiting on models: blank fields use the hub's defaults (shown under each), 0 turns a wait off, a
 * value out of range is refused, and saving keeps only the fields set.
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { STORES } from '../../state/stores.ts';
import { fakeStores } from '../../test/fakes.ts';
import ModelWaitCard from './ModelWaitCard.vue';

const mounted: { unmount: () => void }[] = [];
afterEach(() => { for (const card of mounted.splice(0)) { card.unmount(); } document.body.innerHTML = ''; });

async function card() {
  const fakes = fakeStores({ signedIn: true });
  const view = mount(ModelWaitCard, { attachTo: document.body, global: { provide: { [STORES]: fakes.stores } } });
  mounted.push(view);
  await flushPromises();
  return { view, fakes };
}

describe('the model wait card', () => {
  it('shows the defaults, refuses a value out of range, and saves only the fields set', async () => {
    const { view, fakes } = await card();
    expect(view.text()).toContain('Default: 120 s.');
    expect(view.text()).toContain('Default: 1 try.');
    const save = view.get('[data-testid=save-model-wait]');
    expect(save.attributes('disabled')).toBeDefined();
    await view.get('[data-testid=model-wait-first] input').setValue('99999');
    expect(view.text()).toContain('A whole number from 0 to 3600, or blank for the default.');
    expect(save.attributes('disabled')).toBeDefined();
    await view.get('[data-testid=model-wait-first] input').setValue('45');
    await view.get('[data-testid=model-wait-gap] input').setValue('0');
    expect(save.attributes('disabled')).toBeUndefined();
    await save.trigger('click');
    await flushPromises();
    const saved = fakes.stores.admin.modelWait.setting.value.value;
    expect(saved?.value).toEqual({ firstToken: 45, gap: 0 });
    expect(saved?.effective).toMatchObject({ firstToken: 45, gap: 0, retries: 1, note: 15 });
  });
});
