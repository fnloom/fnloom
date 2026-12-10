/** The way on under fnloom.com's "no return address from here" problem: the secure address, and back to Settings › App. */
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import { createAppRouter } from '../app/router.ts';
import { fakeStores } from '../test/fakes.ts';
import SecureAddressHelp from './SecureAddressHelp.vue';

const NO_SECURE = 'fnloom.com can only send you back to this hub over https, or to the hub’s own computer. Turn on …';

describe('the secure address help', () => {
  it('offers this page on https and a way back to the app, for that problem only', () => {
    const router = createAppRouter(fakeStores({ signedIn: true }).stores.session, createMemoryHistory());
    const help = mount(SecureAddressHelp, { props: { problem: NO_SECURE }, global: { plugins: [router] } });
    expect(help.find('[data-testid=secure-address-settings]').text()).toContain('Back to the app');
    expect(help.find('[data-testid=secure-address-settings]').attributes('href')).toBe('/settings/app');
    if (window.location.protocol === 'http:') { expect(help.find('[data-testid=open-secure-address]').attributes('href')).toMatch(/^https:/); }
    expect(mount(SecureAddressHelp, { props: { problem: 'Something else.' }, global: { plugins: [router] } }).find('[data-testid=secure-address-help]').exists()).toBe(false);
  });
});
