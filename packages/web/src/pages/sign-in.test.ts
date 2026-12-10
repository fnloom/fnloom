/**
 * The sign-in page with other ways to sign in (identity providers an extension adds): each option a link to its start,
 * the hand-over of a session that finished at a provider, and a refused sign-in's problem; and a hub for one person,
 * which is the password form alone. Moved here from the People pages' tests when those went to an extension.
 */
import type { Tokens } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import { STORES } from '../state/stores.ts';
import { fakeApi, fakeCaller, fakeStores, tokens } from '../test/fakes.ts';

afterEach(() => { document.body.innerHTML = ''; });

async function open(path: string, options: { signedIn?: boolean; api?: ReturnType<typeof fakeApi> } = {}) {
  const fakes = fakeStores({ signedIn: options.signedIn ?? true, ...(options.api === undefined ? {} : { api: options.api }) });
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push(path);
  await router.isReady();
  mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  return { ...fakes, router };
}

const text = (selector: string): string => document.body.querySelector(selector)?.textContent ?? '';

describe('the sign-in page', () => {
  it('is the password form alone on a hub for one person', async () => {
    await open('/sign-in', { signedIn: false });
    expect(document.body.querySelector('[data-testid="sign-in-form"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="password-toggle"]')).toBeNull();
  });

  it('offers each other way to sign in as a link to its start, keeping where to go after, with the password folded away', async () => {
    const api = fakeApi();
    api.auth.setup = fakeCaller<'setup'>(() => Promise.resolve({ needsAdmin: false, name: 'Hub', version: '1', signInOptions: [{ id: 'acme', label: 'Acme', href: '/auth/sso/acme/start' }] }));
    await open('/sign-in?next=%2Finbox', { signedIn: false, api });
    const link = document.body.querySelector<HTMLAnchorElement>('[data-testid="sso-acme"]');
    expect(link?.getAttribute('href')).toBe('/auth/sso/acme/start?next=%2Finbox');
    expect(link?.textContent).toContain('Continue with Acme');
    expect(document.body.querySelector('[data-testid="sign-in-form"]')).toBeNull();
    document.body.querySelector<HTMLButtonElement>('[data-testid="password-toggle"]')?.click();
    await flushPromises();
    expect(document.body.querySelector('[data-testid="sign-in-form"]')).not.toBeNull();
  });

  it('swaps the hand-off code in the fragment for a session, wipes it from the address, and goes on', async () => {
    const api = fakeApi();
    const fresh: Tokens = tokens({ refresh: 'rotated' });
    api.auth.redeemSignIn = fakeCaller<'redeemSignIn'>(() => Promise.resolve(fresh));
    const { router, stores } = await open('/sign-in?next=%2Finbox#signin=handover-1', { signedIn: false, api });
    expect(api.auth.redeemSignIn.calls[0]?.[0]).toEqual({ code: 'handover-1' });
    expect(api.auth.refresh.calls).toHaveLength(0);
    expect(stores.session.refreshToken.value).toBe('rotated');
    await vi.waitFor(() => { expect(router.currentRoute.value.path).toBe('/inbox'); });
    expect(router.currentRoute.value.hash).toBe('');
  });

  it('asks "Sign in as … on this device?" for a one-tap link, and only on Allow signs the phone in and goes on', async () => {
    const api = fakeApi();
    const fresh: Tokens = tokens({ refresh: 'phone-session' });
    api.auth.redeemPhoneSignIn = fakeCaller<'redeemPhoneSignIn'>(() => Promise.resolve(fresh));
    const { router, stores } = await open('/sign-in?next=%2Finbox#phone=tok-1', { signedIn: false, api });
    expect(router.currentRoute.value.hash).toBe('');
    expect(api.auth.phoneSignInWho.calls[0]?.[0]).toEqual({ token: 'tok-1' });
    expect(text('[data-testid="phone-sign-in-ask"]')).toContain('Sign in as Ada on this device?');
    expect(api.auth.redeemPhoneSignIn.calls).toHaveLength(0);
    document.body.querySelector<HTMLButtonElement>('[data-testid="phone-sign-in-allow"]')?.click();
    await flushPromises();
    expect(api.auth.redeemPhoneSignIn.calls[0]?.[0]).toEqual({ token: 'tok-1' });
    expect(stores.session.refreshToken.value).toBe('phone-session');
    await vi.waitFor(() => { expect(router.currentRoute.value.path).toBe('/inbox'); });
    expect(router.currentRoute.value.hash).toBe('');
  });

  it('signs nothing in when the person says not now', async () => {
    const api = fakeApi();
    await open('/sign-in#phone=tok-2', { signedIn: false, api });
    document.body.querySelector<HTMLButtonElement>('[data-testid="phone-sign-in-decline"]')?.click();
    await flushPromises();
    expect(api.auth.redeemPhoneSignIn.calls).toHaveLength(0);
    expect(document.body.querySelector('[data-testid="sign-in-form"]')).not.toBeNull();
  });

  it('says what to do when a phone sign-in link has expired or was used', async () => {
    const api = fakeApi();
    api.auth.phoneSignInWho = fakeCaller<'phoneSignInWho'>(() => Promise.reject(Object.assign(new Error('expired'), { status: 401, body: { reason: 'This sign-in link has expired or was used already.' } })));
    const { router } = await open('/sign-in#phone=used', { signedIn: false, api });
    expect(router.currentRoute.value.path).toBe('/sign-in');
    expect(router.currentRoute.value.hash).toBe('');
    expect(document.body.querySelector('[data-testid="sign-in-form"]')).not.toBeNull();
    expect(text('[data-testid="sign-in-problem"]')).not.toBe('');
  });

  it('signs in with a dev sign-in link: the token leaves the address bar, is posted to the hub, and the page goes where the link says', async () => {
    const posted: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      posted.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
      return Promise.resolve(Response.json({ tokens: tokens({ refresh: 'dev-session' }), to: '/inbox' }));
    });
    try {
      const { router, stores } = await open('/sign-in#dev=jwe.token', { signedIn: false });
      expect(posted).toEqual([{ url: '/dev-sign-in', body: { token: 'jwe.token' } }]);
      expect(stores.session.refreshToken.value).toBe('dev-session');
      await vi.waitFor(() => { expect(router.currentRoute.value.path).toBe('/inbox'); });
      expect(router.currentRoute.value.hash).toBe('');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('says why a dev sign-in link was refused, and on a hub without them that it doesn’t take them', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ reason: 'That dev sign-in link has expired. Make a new one: npm run dev:link.' }, { status: 401 })));
    try {
      const { router } = await open('/sign-in#dev=old', { signedIn: false });
      expect(router.currentRoute.value.path).toBe('/sign-in');
      expect(router.currentRoute.value.hash).toBe('');
      expect(text('[data-testid="sign-in-problem"]')).toContain('has expired');
    } finally {
      vi.unstubAllGlobals();
    }
    document.body.innerHTML = '';
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('not found', { status: 404 })));
    try {
      await open('/sign-in#dev=any', { signedIn: false });
      expect(text('[data-testid="sign-in-problem"]')).toContain('doesn’t take dev sign-in links');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows why a sign-in was refused', async () => {
    await open(`/sign-in?problem=${encodeURIComponent('This hub is for one person, and only its owner signs in.')}`, { signedIn: false });
    expect(text('[data-testid="sign-in-problem"]')).toBe('This hub is for one person, and only its owner signs in.');
  });
});

describe('the People page on a hub for one person', () => {
  it('keeps People in the admin nav, opening on a locked tab about fnloom Pro', async () => {
    await open('/admin/people');
    expect(document.body.querySelector('[data-testid="admin-nav-people"]')).not.toBeNull();
    expect(text('[data-testid="pro-panel"]')).toContain('Invite your team');
  });
});
