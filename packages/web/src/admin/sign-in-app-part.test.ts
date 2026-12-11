/**
 * The `SignInApp` app part a system's config page draws: one provider's sign-in setting, saved on its own, and a
 * provider the hub doesn't sign in to said in words.
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { STORES } from '../state/stores.ts';
import { fakeStores } from '../test/fakes.ts';
import SignInAppPart from './components/SignInAppPart.vue';

afterEach(() => { document.body.innerHTML = ''; });

async function part(provider: string) {
  const fakes = fakeStores({ signedIn: true });
  const wrapper = mount(SignInAppPart, { props: { provider, testid: 'drive-sign-in-app' }, attachTo: document.body, global: { provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  return { wrapper, api: fakes.admin.api };
}

describe('the sign-in app part', () => {
  it('draws only its provider, says it saves on its own, and saves an own app', async () => {
    const { wrapper, api } = await part('github');
    expect(wrapper.find('[data-testid="drive-sign-in-app"]').attributes('data-provider')).toBe('github');
    expect(wrapper.text()).toContain('GitHub');
    expect(wrapper.findAll('.head')).toHaveLength(1);
    expect(wrapper.find('[data-testid="sign-in-app-shared"]').text()).toContain('Saved on its own');
    // fnloom.com can't sign in to GitHub here: the own app's form shows at once
    await wrapper.find('[data-testid="sign-in-app-client-id"] input').setValue('gh-client');
    await wrapper.find('[data-testid="sign-in-app-secret"] input').setValue('shh');
    await wrapper.find('[data-testid="sign-in-app-server"] input').setValue('https://git.example.com');
    await wrapper.find('[data-testid="sign-in-app-save"]').trigger('click');
    await flushPromises();
    expect(api.setSignInApp.calls).toEqual([[{ provider: 'github', clientId: 'gh-client', clientSecret: 'shh', baseUrl: 'https://git.example.com' }]]);
    expect(wrapper.text()).toContain('This hub’s own app');
    // the saved secret is kept sealed, as a config page's secret field: Set, with Replace and Clear
    expect(wrapper.find('[data-testid="sign-in-app-secret-state"]').text()).toBe('Set');
    expect(wrapper.find('[data-testid="sign-in-app-secret"]').exists()).toBe(false);
    await wrapper.find('[data-testid="sign-in-app-secret-replace"]').trigger('click');
    expect(wrapper.find('[data-testid="sign-in-app-secret-state"]').text()).toBe('Not set');
    await wrapper.find('[data-testid="sign-in-app-secret"] input').setValue('new');
    expect(wrapper.find('[data-testid="sign-in-app-secret-state"]').text()).toBe('New, unsaved');
    await wrapper.find('[data-testid="sign-in-app-secret-keep"]').trigger('click');
    expect(wrapper.find('[data-testid="sign-in-app-secret-state"]').text()).toBe('Set');
    wrapper.unmount();
  });

  it('says so when the hub doesn’t sign in to the provider', async () => {
    const { wrapper } = await part('dropbox');
    expect(wrapper.text()).toContain('doesn’t sign in to dropbox');
    wrapper.unmount();
  });
});
