/**
 * The install dialog's Marketplace choice: the first choice and the one a new system opens on; the listings with what
 * each offers here (Install, Installed · vX, Update, a disabled Install downgrade, a paid system's lock with why, the command line for one nobody packaged, and
 * on a hub that runs on a server the command that runs a system that works with the computer it runs on, connected to
 * this hub), and Install going through the package's review before the hub installs it. It lists what isn't installed
 * first, with Updates (how many on its corner), Installed and All. The Zip, npm, Folder and Git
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
  source: 'public', update: false, runsOn: 'anywhere', instances: 0,
  install: { type: 'package', version: '1.1.0', url: 'https://fnloom.com/p/notes.zip', sha256: 'a'.repeat(64), size: 10, signature: 'sig' },
};
const LISTINGS: MarketplaceListingView[] = [
  base,
  { ...base, name: SystemName.parse('github'), title: 'GitHub', edition: 'pro', capability: 'context.sources', blocked: 'locked', install: { type: 'license', edition: 'pro' } },
  { ...base, name: SystemName.parse('fs'), title: 'Files', runsOn: 'machine', blocked: 'machine' },
  { ...base, name: SystemName.parse('crm'), title: 'CRM', blocked: 'source-only', install: { type: 'npm', spec: '@acme/crm' } },
  { ...base, name: SystemName.parse('web'), title: 'Web', installed: '1.1.0', instance: InstanceName.parse('main'), instances: 1, instanceMode: 'one' },
  { ...base, name: SystemName.parse('calendar'), title: 'Calendar', installed: '1.1.0-beta.2', instance: InstanceName.parse('main'), instances: 2, instanceMode: 'many', update: true },
  { ...base, name: SystemName.parse('weather'), title: 'Weather', installed: '1.2.0', instance: InstanceName.parse('main'), instances: 1, instanceMode: 'one' },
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
/** The filter buttons, by their words. */
const filterButton = (words: string): HTMLElement | undefined => [...document.body.querySelectorAll<HTMLElement>('[data-testid="install-marketplace-filter"] [role="radio"]')].find((one) => one.textContent.trim().startsWith(words));
async function show(words: string): Promise<void> {
  filterButton(words)?.click();
  await flushPromises();
}
const shown = (): string[] => [...document.body.querySelectorAll('[data-testid="install-listings"] [data-action]')].map((one) => one.getAttribute('data-testid')?.replace('listing-', '') ?? '');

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
  });

  it('lists what isn’t installed first, with Updates (how many on its corner), Installed and All', async () => {
    await open();
    expect(filterButton('Not installed')?.getAttribute('aria-checked')).toBe('true');
    expect(shown()).toEqual(['notes', 'github', 'fs', 'crm']);
    // calendar's 1.1.0-beta.2 is older than the 1.1.0 listed; weather's 1.2.0 is newer than its listing
    expect(filterButton('Updates')?.querySelector('.count')?.textContent).toBe('1');
    expect(filterButton('Updates')?.getAttribute('aria-label')).toBe('Updates (1)');
    expect(filterButton('Installed')?.querySelector('.count')).toBeNull();
    await show('Updates');
    expect(shown()).toEqual(['calendar']);
    await show('Installed');
    expect(shown()).toEqual(['web', 'calendar', 'weather']);
    await show('All');
    expect(shown()).toEqual(LISTINGS.map((one) => one.name));
  });

  it('marks what is installed, and the button says what pressing it does', async () => {
    await open();
    await show('All');
    const button = (name: string): HTMLButtonElement | null | undefined => card(name)?.querySelector<HTMLButtonElement>(`[data-testid="install-${name}"]`);
    const badge = (name: string): string | undefined => card(name)?.querySelector('[data-testid="installed-badge"]')?.textContent.trim();
    expect(badge('notes')).toBeUndefined();
    expect(button('notes')?.textContent.trim()).toBe('Install');
    expect(button('notes')?.disabled).toBe(false);
    expect(badge('web')).toBe('Installed · v1.1.0');
    expect(card('web')?.getAttribute('data-action')).toBe('installed');
    expect(button('web')?.textContent.trim()).toBe('Installed · v1.1.0');
    expect(button('web')?.disabled).toBe(true);
    expect(badge('calendar')).toBe('Installed · v1.1.0-beta.2 · 2 instances');
    expect(button('calendar')?.textContent.trim()).toBe('Update (v1.1.0-beta.2 → v1.1.0)');
    expect(button('calendar')?.disabled).toBe(false);
    expect(card('calendar')?.querySelector('[data-testid="add-another-instance"]')).not.toBeNull();
    expect(card('web')?.querySelector('[data-testid="add-another-instance"]')).toBeNull();
    expect(button('weather')?.textContent.trim()).toBe('Install downgrade (v1.2.0 → v1.1.0)');
    expect(button('weather')?.disabled).toBe(true);
    expect(button('weather')?.closest('[title]')?.getAttribute('title')).toBe("Downgrades aren't supported");
    expect(card('weather')?.querySelector('[data-testid="downgrade-note"]')?.textContent).toBe("Downgrades aren't supported");
  });

  it('updates the installed instance through the review, not a fresh install beside it', async () => {
    const { api } = await open();
    await show('Updates');
    card('calendar')?.querySelector<HTMLElement>('[data-testid="install-calendar"]')?.click();
    await flushPromises();
    expect(api.marketplace.marketplaceReview.calls.map((args) => args[0])).toEqual([{ source: 'public', name: 'calendar', instance: 'main' }]);
    const review = document.body.querySelector('[data-testid="marketplace-review"]');
    expect(review?.querySelector('[data-testid="review-installed"]')?.textContent.trim()).toBe('Installed · v1.1.0-beta.2 · 2 instances');
    expect(review?.textContent).toContain('It updates all 2 instances.');
    const confirm = document.body.querySelector<HTMLElement>('[data-testid="review-install"]');
    expect(confirm?.textContent.trim()).toBe('Update (v1.1.0-beta.2 → v1.1.0)');
    confirm?.click();
    await flushPromises();
    expect(api.marketplace.marketplaceInstall.calls.map((args) => args[0])).toEqual([{ source: 'public', name: 'calendar', instance: 'main', sha256: 'b'.repeat(64) }]);
    expect(api.marketplace.installSystem.calls).toEqual([]);
  });

  it('adds another instance of a system that runs many on its page', async () => {
    const { router } = await open();
    await show('Installed');
    card('calendar')?.querySelector<HTMLElement>('[data-testid="add-another-instance"]')?.click();
    await vi.waitFor(() => { expect(router.currentRoute.value.params).toMatchObject({ name: 'calendar', tab: 'instances' }); }, { timeout: 10_000 });
    expect(document.body.querySelector('[data-testid="install-marketplace"]')).toBeNull();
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
