/**
 * The install dialog's Marketplace choice: the first choice and the one a new system opens on; the listings with what
 * each offers here (Install, Installed, a paid system's lock with why, the command line for one nobody packaged, and
 * on a hub that runs on a server the command that runs a system that works with the computer it runs on, connected to
 * this hub), and Install going through the package's review before the hub installs it. The Zip, npm, Folder and Git
 * choices stay.
 */
import { InstanceName, SystemName, type MarketplaceHubView, type MarketplaceListingView } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, type Router } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import { STORES } from '../state/stores.ts';
import { fakeApi, fakeCaller, fakeStores } from '../test/fakes.ts';

afterEach(() => { document.body.innerHTML = ''; });

const base: MarketplaceListingView = {
  name: SystemName.parse('notes'), title: 'Notes', description: 'Quick notes.', verifiedPublisher: true, reviewed: true, publisher: 'fnloom', categories: [], downloads: 0,
  source: 'public', update: false, runsOn: 'anywhere',
  install: { type: 'package', version: '1.1.0', url: 'https://fnloom.com/p/notes.zip', sha256: 'a'.repeat(64), size: 10, signature: 'sig' },
};
const LISTINGS: MarketplaceListingView[] = [
  base,
  { ...base, name: SystemName.parse('github'), title: 'GitHub', edition: 'pro', capability: 'context.sources', blocked: 'locked', install: { type: 'license', edition: 'pro' } },
  { ...base, name: SystemName.parse('fs'), title: 'Files', runsOn: 'machine', blocked: 'machine' },
  { ...base, name: SystemName.parse('crm'), title: 'CRM', blocked: 'source-only', install: { type: 'npm', spec: '@acme/crm' } },
  { ...base, name: SystemName.parse('web'), title: 'Web', installed: '1.1.0' },
];

async function open(hub: MarketplaceHubView = { runsOn: 'server', url: 'https://hub.example.com' }) {
  const api = fakeApi();
  const searched: unknown[] = [];
  api.marketplace.marketplaceSearch = fakeCaller<'marketplaceSearch'>((request) => {
    searched.push(request);
    return Promise.resolve({ listings: LISTINGS, sources: [{ name: 'public', capability: 'marketplace.public' }], problems: [], hub });
  });
  api.marketplace.marketplaceReview = fakeCaller<'marketplaceReview'>((request) => Promise.resolve({
    source: request.source, name: SystemName.parse(request.name), instance: InstanceName.parse('main'), version: '1.1.0', sha256: 'b'.repeat(64),
    preview: { title: 'Install Notes 1.1.0', parts: [{ type: 'text', text: 'From the public marketplace, published by fnloom (verified).' }], irreversible: false },
  }));
  api.marketplace.marketplaceInstall = fakeCaller<'marketplaceInstall'>(() => Promise.resolve({ system: SystemName.parse('notes'), instance: InstanceName.parse('main'), version: '1.1.0' }));
  const fakes = fakeStores({ signedIn: true, api });
  const router: Router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push('/admin/systems');
  await router.isReady();
  mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  document.body.querySelector<HTMLElement>('[data-testid="open-install"]')?.click();
  await flushPromises();
  return { api, router, searched };
}

const card = (name: string): HTMLElement | null => document.body.querySelector(`[data-testid="install-marketplace"] [data-testid="listing-${name}"]`);

describe('the install dialog’s Marketplace choice', () => {
  it('is the first choice and the one it opens on, beside Zip, npm, Folder and Git', async () => {
    const { searched } = await open();
    const choices = [...document.body.querySelectorAll('[data-testid="install-from"] [role="radio"], [data-testid="install-from"] button')].map((one) => one.textContent.trim());
    expect(choices.slice(0, 5)).toEqual(['Marketplace', 'Zip', 'npm', 'Folder', 'Git']);
    expect(document.body.querySelector('[data-testid="install-marketplace"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="install-submit"]')).toBeNull();
    expect(searched).toEqual([{ text: '', limit: 50 }]);
  });

  it('shows what each listing offers here, with why a listing can’t be installed', async () => {
    await open();
    expect(card('notes')?.getAttribute('data-action')).toBe('install');
    expect(card('notes')?.querySelector('[data-testid="install-notes"]')).not.toBeNull();
    expect(card('github')?.querySelector('[data-testid="locked-note"]')?.textContent).toBe('Comes with fnloom Pro');
    expect(card('github')?.querySelector('[data-testid="enter-license"]')).not.toBeNull();
    expect(card('github')?.querySelector('[data-testid="install-github"]')).toBeNull();
    expect(card('fs')?.querySelector('[data-testid="machine-note"]')?.textContent).toBe('Runs on your own computer');
    expect(card('fs')?.textContent).toContain('fnloom system run fs --hub https://hub.example.com');
    expect(card('fs')?.querySelector('[data-testid="install-fs"]')).toBeNull();
    expect(card('crm')?.textContent).toContain('fnloom system install @acme/crm');
    expect(card('web')?.textContent).toContain('Installed 1.1.0');
  });

  it('runs the review, then installs the package reviewed and opens the system', async () => {
    const { api, router } = await open();
    card('notes')?.querySelector<HTMLElement>('[data-testid="install-notes"]')?.click();
    await flushPromises();
    expect(api.marketplace.marketplaceReview.calls.map((args) => args[0])).toEqual([{ source: 'public', name: 'notes' }]);
    expect(document.body.querySelector('[data-testid="marketplace-review"]')?.textContent).toContain('published by fnloom');
    expect(api.marketplace.marketplaceInstall.calls).toEqual([]);
    document.body.querySelector<HTMLElement>('[data-testid="review-install"]')?.click();
    await flushPromises();
    expect(api.marketplace.marketplaceInstall.calls.map((args) => args[0])).toEqual([{ source: 'public', name: 'notes', sha256: 'b'.repeat(64) }]);
    await vi.waitFor(() => { expect(router.currentRoute.value.params).toMatchObject({ name: 'notes' }); }, { timeout: 10_000 });
    expect(document.body.querySelector('[data-testid="install-marketplace"]')).toBeNull();
  });

  it('keeps the other choices working', async () => {
    await open();
    const zip = [...document.body.querySelectorAll<HTMLElement>('[data-testid="install-from"] button, [data-testid="install-from"] [role="radio"]')].find((one) => one.textContent.trim() === 'Zip');
    zip?.click();
    await flushPromises();
    expect(document.body.querySelector('[data-testid="install-marketplace"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="install-submit"]')).not.toBeNull();
  });
});
