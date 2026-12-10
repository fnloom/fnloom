/**
 * Settings › Hub: "Show people which model a chat uses": the admin chooses everyone, everyone but chosen people and
 * groups (with a picker for them), or admins only, and the hub keeps the choice.
 */
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { STORES } from '../state/stores.ts';
import { fakeStores } from '../test/fakes.ts';
import ModelVisibilityCard from './ModelVisibilityCard.vue';

const mounted: { unmount: () => void }[] = [];
afterEach(() => { for (const one of mounted.splice(0)) { one.unmount(); } document.body.innerHTML = ''; });

describe('the model visibility card', () => {
  it('saves who sees model names, and asks for the people and groups to hide them from', async () => {
    const fakes = fakeStores({ signedIn: true });
    const view = mount(ModelVisibilityCard, { attachTo: document.body, global: { stubs: { RouterLink: RouterLinkStub }, provide: { [STORES]: fakes.stores } } });
    mounted.push(view);
    await flushPromises();
    expect(view.get<HTMLSelectElement>('[data-testid=model-visibility] select').element.value).toBe('everyone');
    expect(view.find('[data-testid=model-visibility-except]').exists()).toBe(false);
    await view.get('[data-testid=model-visibility] select').setValue('admins');
    await flushPromises();
    expect(fakes.api.modelVisibility.setModelVisibility.calls.at(-1)?.[0]).toEqual({ value: { who: 'admins', except: [] } });
    await view.get('[data-testid=model-visibility] select').setValue('except');
    await flushPromises();
    expect(fakes.api.modelVisibility.setModelVisibility.calls.at(-1)?.[0]).toEqual({ value: { who: 'except', except: [] } });
    expect(view.find('[data-testid=model-visibility-except]').exists()).toBe(true);
  });
});
