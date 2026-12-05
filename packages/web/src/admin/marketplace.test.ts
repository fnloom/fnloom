/** Browse systems: what each listing offers here, and the store's search and install. */
import { InstanceName, SystemName, type MarketplaceListingView, type MarketplaceSearchView } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import type { MarketplaceApi } from '../api/marketplace.ts';
import { fakeCaller } from '../test/fakes.ts';
import { commandLineOf, listingAction, listingVersion, lockedText, MarketplaceStore } from './state/marketplace.ts';

const base: MarketplaceListingView = {
  name: SystemName.parse('notes'), description: 'Notes.', verifiedPublisher: false, reviewed: false, categories: [], downloads: 0, source: 'public', update: false,
  install: { type: 'package', version: '1.1.0', url: 'https://market.example/p.zip', sha256: 'a'.repeat(64), size: 10, signature: 'sig' },
};

describe('a listing on this hub', () => {
  it('offers install, update, installed, locked or the command line', () => {
    expect(listingAction(base)).toBe('install');
    expect(listingAction({ ...base, installed: '1.0.0', update: true })).toBe('update');
    expect(listingAction({ ...base, installed: '1.1.0' })).toBe('installed');
    expect(listingAction({ ...base, blocked: 'locked', edition: 'enterprise', install: { type: 'license', edition: 'enterprise' } })).toBe('locked');
    const npm: MarketplaceListingView = { ...base, blocked: 'source-only', install: { type: 'npm', spec: '@acme/crm' } };
    expect(listingAction(npm)).toBe('command-line');
    expect(commandLineOf(npm)).toBe('fnloom system install @acme/crm');
    expect(commandLineOf(base)).toBeUndefined();
    expect(lockedText({ ...base, edition: 'enterprise' })).toBe('Comes with fnloom Enterprise');
    expect(lockedText({ ...base, edition: 'pro' })).toBe('Comes with fnloom Pro');
    expect(listingVersion(base)).toBe('1.1.0');
    expect(listingVersion({ ...npm, version: '2.0.0' })).toBe('2.0.0');
  });
});

describe('the Browse systems store', () => {
  function fakeApi(answers: MarketplaceSearchView[], install: () => Promise<{ system: SystemName; instance: InstanceName; version: string }>) {
    const search = fakeCaller<'marketplaceSearch'>(() => Promise.resolve(answers.shift() ?? { listings: [], sources: [], problems: [] }));
    const installing = fakeCaller<'marketplaceInstall'>(() => install());
    const api: MarketplaceApi = { marketplaceSearch: search, marketplaceInstall: installing };
    return { api, search, installing };
  }

  it('searches, keeps only the answer to the latest words, installs and searches again', async () => {
    const first: MarketplaceSearchView = { listings: [base], sources: [{ name: 'public', capability: 'marketplace.public' }], problems: [] };
    const after: MarketplaceSearchView = { ...first, listings: [{ ...base, installed: '1.1.0' }] };
    const fake = fakeApi([first, after], () => Promise.resolve({ system: SystemName.parse('notes'), instance: InstanceName.parse('main'), version: '1.1.0' }));
    const store = new MarketplaceStore(fake.api);
    await store.search('notes');
    expect(fake.search.calls.map((args) => args[0])).toEqual([{ text: 'notes', limit: 50 }]);
    expect(store.view.value?.listings).toHaveLength(1);
    const outcome = await store.install(base, 'notes');
    expect(outcome.ok).toBe(true);
    expect(fake.installing.calls.map((args) => args[0])).toEqual([{ source: 'public', name: 'notes' }]);
    expect(store.view.value?.listings[0]?.installed).toBe('1.1.0');
    expect(store.busy.value).toBe('');
  });

  it('says why an install was refused', async () => {
    const { api } = fakeApi([], () => Promise.reject(new Error('the package\'s signature isn\'t one this hub trusts for public')));
    const store = new MarketplaceStore(api);
    const outcome = await store.install(base, '');
    expect(outcome.ok).toBe(false);
    expect(store.installing.problem.value).not.toBe('');
  });
});
