/**
 * Settings › App › "Use it on your phone": the hub's own links (never this page's address), a hub kept to this computer
 * saying how to let other devices connect instead of links that can't work, and an admin's one-tap sign-in QR code.
 */
import type { HttpsView } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { phoneSignInLink } from '../state/https.ts';
import PhoneCard from './PhoneCard.vue';

const VIEW: HttpsView = { on: true, source: 'files', host: 'studio', links: ['https://192.168.1.20:4420/', 'https://100.64.0.10:4420/'] };

describe('the phone card', () => {
  it('lists the hub’s links, whatever address this page was opened on', () => {
    const card = mount(PhoneCard, { props: { view: VIEW, authority: undefined, loading: false, problem: '' } });
    expect(card.findAll('[data-testid=https-link]').map((link) => link.text())).toEqual(VIEW.links);
    expect(card.find('[data-testid=phone-local-only]').exists()).toBe(false);
    // only admins get the one-tap sign-in
    expect(card.find('[data-testid=phone-sign-in]').exists()).toBe(false);
  });

  it('says how to let other devices connect when the hub answers this computer only, and lists no link', () => {
    const card = mount(PhoneCard, { props: { view: { ...VIEW, links: [], thisComputerOnly: true }, authority: undefined, loading: false, problem: '' } });
    expect(card.get('[data-testid=phone-local-only]').text()).toContain('Let other devices connect');
    expect(card.findAll('[data-testid=https-link]')).toHaveLength(0);
  });

  it('lets an admin make the QR code sign the phone in, then shows the plain address again', async () => {
    const card = mount(PhoneCard, { props: { view: VIEW, authority: undefined, loading: false, problem: '', canSignIn: true } });
    await card.get('[data-testid=phone-sign-in-make]').trigger('click');
    expect(card.emitted('make-sign-in')).toHaveLength(1);
    await card.setProps({ signIn: { token: 'tok-1', expiresAt: Date.now() + 5 * 60_000 } });
    await flushPromises();
    expect(card.get('[data-testid=phone-sign-in-live]').text()).toContain('works once');
    // the QR code carries the token; what is written under it is only the hub's address
    expect(card.get('figcaption').text()).toBe('https://192.168.1.20:4420/');
    expect(card.text()).not.toContain('tok-1');
    await card.get('[data-testid=phone-sign-in-drop]').trigger('click');
    expect(card.emitted('drop-sign-in')).toHaveLength(1);
  });

  it('drops a link that has expired', async () => {
    const card = mount(PhoneCard, { props: { view: VIEW, authority: undefined, loading: false, problem: '', canSignIn: true, signIn: { token: 'old', expiresAt: Date.now() - 1 } } });
    await flushPromises();
    expect(card.find('[data-testid=phone-sign-in-live]').exists()).toBe(false);
    expect(card.emitted('drop-sign-in')).toHaveLength(1);
  });

  it('on a phone over plain http, says to install the certificate when the secure address doesn’t answer, and links it when it does', async () => {
    const asked: string[] = [];
    const base = { view: { ...VIEW, source: 'own' as const }, authority: '/harness-ca.crt', loading: false, problem: '', here: 'http://192.168.1.20:4420/settings/app' };
    const untrusted = mount(PhoneCard, { props: { ...base, probe: (url: string) => { asked.push(url); return Promise.resolve(false); } } });
    await flushPromises();
    expect(asked).toEqual(['https://192.168.1.20:4420/readyz']);
    expect(untrusted.get('[data-testid=phone-untrusted]').text()).toContain('Install the certificate first');
    const trusted = mount(PhoneCard, { props: { ...base, probe: () => Promise.resolve(true) } });
    await flushPromises();
    expect(trusted.get('[data-testid=phone-trusted] a').attributes('href')).toBe('https://192.168.1.20:4420/settings/app');
    // on the hub's own computer, or already on https, nothing is checked
    const local = mount(PhoneCard, { props: { ...base, here: 'http://localhost:4420/settings/app', probe: () => { throw new Error('not asked'); } } });
    await flushPromises();
    expect(local.find('[data-testid=phone-untrusted]').exists()).toBe(false);
  });

  it('puts the token in the sign-in page’s fragment, on the hub’s address', () => {
    expect(phoneSignInLink('https://192.168.1.20:4420/', 'a-b_c')).toBe('https://192.168.1.20:4420/sign-in#phone=a-b_c');
  });
});
