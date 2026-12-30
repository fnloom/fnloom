/**
 * Settings › Hub's sign-in apps: each provider through fnloom.com or the hub's own app (its id, secret and redirect URL),
 * why fnloom.com can't be used when it can't, and the warning that switching asks people to sign in again.
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { STORES } from '../state/stores.ts';
import { fakeStores } from '../test/fakes.ts';
import SignInAppsCard from './components/SignInAppsCard.vue';

afterEach(() => { document.body.innerHTML = ''; });

async function card() {
  const fakes = fakeStores({ signedIn: true });
  const wrapper = mount(SignInAppsCard, { attachTo: document.body, global: { provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  return { wrapper, api: fakes.admin.api };
}

const inProvider = (provider: string, selector: string): HTMLElement | null => document.querySelector(`[data-provider="${provider}"] ${selector}`);
function type(provider: string, testid: string, value: string): void {
  const input = inProvider(provider, `[data-testid="${testid}"] input`);
  if (input instanceof HTMLInputElement) { input.value = value; input.dispatchEvent(new Event('input')); }
}

describe('the sign-in apps card', () => {
  it('lists each provider with how it signs in, and says why fnloom.com can’t be used', async () => {
    const { wrapper } = await card();
    expect([...document.querySelectorAll('[data-testid="sign-in-app"]')].map((one) => one.getAttribute('data-provider'))).toEqual(['google', 'github', 'microsoft', 'zendesk']);
    expect(inProvider('google', '.head')?.textContent).toContain('Through fnloom.com');
    expect(inProvider('google', '[data-testid="sign-in-app-fnloom"]')).toHaveProperty('checked', true);
    expect(document.body.textContent).toContain('(recommended)');
    expect(inProvider('github', '[data-testid="sign-in-app-fnloom"]')).toHaveProperty('disabled', true);
    expect(inProvider('github', '[data-testid="sign-in-app-why"]')?.textContent).toContain('can’t sign in with the scopes');
    // GitHub can only use its own app: its form shows, with a self-hosted server's address
    expect(inProvider('github', '[data-testid="sign-in-app-redirect"]')?.textContent).toBe('https://hub.example.com/connect/callback');
    expect(inProvider('github', '[data-testid="sign-in-app-server"]')).not.toBeNull();
    wrapper.unmount();
  });

  it('switches to the hub’s own app, warning that people sign in again, and back to fnloom.com', async () => {
    const { wrapper, api } = await card();
    inProvider('google', '[data-testid="sign-in-app-own"]')?.click();
    await flushPromises();
    expect(inProvider('google', '[data-testid="sign-in-app-switch"]')?.textContent).toContain('asks 1 person to sign in to Google again');
    expect(inProvider('google', '[data-testid="sign-in-app-server"]')).toBeNull();
    expect(document.body.textContent).toContain('Make an OAuth client in the Google Cloud console');
    inProvider('google', '[data-testid="sign-in-app-save"]')?.click();
    await flushPromises();
    expect(document.body.textContent).toContain('Enter the app’s client id and secret.');
    expect(api.setSignInApp.calls).toEqual([]);
    type('google', 'sign-in-app-client-id', 'client-123');
    type('google', 'sign-in-app-secret', 'shh');
    await flushPromises();
    inProvider('google', '[data-testid="sign-in-app-save"]')?.click();
    await flushPromises();
    expect(api.setSignInApp.calls).toEqual([[{ provider: 'google', clientId: 'client-123', clientSecret: 'shh' }]]);
    expect(inProvider('google', '.head')?.textContent).toContain('This hub’s own app');

    inProvider('google', '[data-testid="sign-in-app-fnloom"]')?.click();
    await flushPromises();
    inProvider('google', '[data-testid="sign-in-app-save"]')?.click();
    await flushPromises();
    expect(api.clearSignInApp.calls).toEqual([[{ provider: 'google' }]]);
    expect(inProvider('google', '.head')?.textContent).toContain('Through fnloom.com');
    wrapper.unmount();
  });

  it('offers Zendesk only its own app, which needs the company\'s Zendesk address', async () => {
    const { wrapper, api } = await card();
    expect(inProvider('zendesk', '[data-testid="sign-in-app-fnloom"]')).toBeNull();
    expect(inProvider('zendesk', '[data-testid="sign-in-app-server"]')?.textContent).toContain('Your Zendesk address');
    type('zendesk', 'sign-in-app-client-id', 'fnloom_acme');
    type('zendesk', 'sign-in-app-secret', 'shh');
    await flushPromises();
    inProvider('zendesk', '[data-testid="sign-in-app-save"]')?.click();
    await flushPromises();
    expect(document.body.textContent).toContain('Enter your Zendesk address');
    expect(api.setSignInApp.calls).toEqual([]);
    type('zendesk', 'sign-in-app-server', 'https://acme.zendesk.com');
    await flushPromises();
    inProvider('zendesk', '[data-testid="sign-in-app-save"]')?.click();
    await flushPromises();
    expect(api.setSignInApp.calls).toEqual([[{ provider: 'zendesk', clientId: 'fnloom_acme', clientSecret: 'shh', baseUrl: 'https://acme.zendesk.com' }]]);
    wrapper.unmount();
  });

  it('takes a Microsoft app’s directory (tenant), common unless the admin says otherwise, and only for Microsoft', async () => {
    const { wrapper, api } = await card();
    inProvider('microsoft', '[data-testid="sign-in-app-own"]')?.click();
    await flushPromises();
    expect(inProvider('google', '[data-testid="sign-in-app-tenant"]')).toBeNull();
    const tenant = inProvider('microsoft', '[data-testid="sign-in-app-tenant"] input');
    expect(tenant).toHaveProperty('value', 'common');
    expect(inProvider('microsoft', '[data-testid="sign-in-app-tenant"]')?.textContent).toContain('organizations');
    type('microsoft', 'sign-in-app-client-id', 'entra-app');
    type('microsoft', 'sign-in-app-secret', 'shh');
    type('microsoft', 'sign-in-app-tenant', 'contoso.onmicrosoft.com/x');
    await flushPromises();
    inProvider('microsoft', '[data-testid="sign-in-app-save"]')?.click();
    await flushPromises();
    expect(document.body.textContent).toContain('The directory is common, organizations, consumers');
    expect(api.setSignInApp.calls).toEqual([]);
    type('microsoft', 'sign-in-app-tenant', 'organizations');
    await flushPromises();
    inProvider('microsoft', '[data-testid="sign-in-app-save"]')?.click();
    await flushPromises();
    expect(api.setSignInApp.calls).toEqual([[{ provider: 'microsoft', clientId: 'entra-app', clientSecret: 'shh', tenant: 'organizations' }]]);
    wrapper.unmount();
  });

  it('checks the app typed, then the saved one, saying what the provider answered, and saves nothing', async () => {
    const { wrapper, api } = await card();
    inProvider('github', '[data-testid="sign-in-app-own"]')?.click();
    await flushPromises();
    // nothing typed and nothing saved: nothing to check
    expect(inProvider('github', '[data-testid="sign-in-app-check"]')).toBeNull();
    type('github', 'sign-in-app-client-id', 'good-id');
    type('github', 'sign-in-app-secret', 'wrong');
    await flushPromises();
    inProvider('github', '[data-testid="sign-in-app-check"]')?.click();
    await flushPromises();
    expect(api.checkSignInApp.calls).toEqual([[{ provider: 'github', clientId: 'good-id', clientSecret: 'wrong' }]]);
    const result = () => inProvider('github', '[data-testid="sign-in-app-check-result"]');
    expect(result()?.getAttribute('data-result')).toBe('bad-client');
    expect(result()?.textContent).toContain('GitHub said: invalid_client');
    // changing the form clears the answer; the right secret checks out
    type('github', 'sign-in-app-secret', 'good-secret');
    await flushPromises();
    expect(result()).toBeNull();
    inProvider('github', '[data-testid="sign-in-app-check"]')?.click();
    await flushPromises();
    expect(result()?.getAttribute('data-result')).toBe('ok');
    expect(api.setSignInApp.calls).toEqual([]);
    // saved: the saved app is checked, with no secret sent
    inProvider('github', '[data-testid="sign-in-app-save"]')?.click();
    await flushPromises();
    inProvider('github', '[data-testid="sign-in-app-check"]')?.click();
    await flushPromises();
    expect(api.checkSignInApp.calls.at(-1)).toEqual([{ provider: 'github' }]);
    expect(result()?.getAttribute('data-result')).toBe('ok');
    wrapper.unmount();
  });
});
