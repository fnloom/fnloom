/** Browse systems: what each listing offers here, and the store's search and install. */
import { InstanceName, SystemName, type MarketplaceListingView, type MarketplaceSearchView } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import type { MarketplaceApi } from '../api/marketplace.ts';
import { fakeCaller } from '../test/fakes.ts';
import { commandLineOf, editionUrl, hasLicense, listingAction, listingVersion, lockedNote, lockedText, MarketplaceStore, runCommandOf } from './state/marketplace.ts';
import { LICENSE_VIEW } from '../test/fakes.ts';

const base: MarketplaceListingView = {
  name: SystemName.parse('notes'), description: 'Notes.', verifiedPublisher: false, reviewed: false, categories: [], downloads: 0, source: 'public', update: false, runsOn: 'anywhere',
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

  it('on a hub that runs on a server, shows the command that runs a system that works with the computer it runs on', () => {
    const fs: MarketplaceListingView = { ...base, name: SystemName.parse('fs'), runsOn: 'machine', blocked: 'machine' };
    expect(listingAction(fs)).toBe('machine');
    expect(runCommandOf(fs, 'https://hub.example.com')).toBe('fnloom system run fs --hub https://hub.example.com');
    // a hub that doesn't say its URL: the address the page was opened at
    expect(runCommandOf(fs, '', 'https://here.example')).toBe('fnloom system run fs --hub https://here.example');
    expect(runCommandOf(fs, undefined)).toBe('fnloom system run fs --hub <this hub\'s URL>');
    // a hub that runs on a computer doesn't block it: it installs like any other
    expect(listingAction({ ...fs, blocked: undefined })).toBe('install');
  });
});

describe('a paid system on this hub', () => {
  const pro: MarketplaceListingView = { ...base, blocked: 'locked', edition: 'pro', capability: 'context.sources', install: { type: 'license', edition: 'pro' } };
  const enterprise: MarketplaceListingView = { ...pro, edition: 'enterprise', capability: 'context.sources-company', install: { type: 'license', edition: 'enterprise' } };

  it('asks for a license on a hub without one, and says what is missing on a hub whose license does not cover it', () => {
    expect(lockedNote(pro, false)).toEqual({ text: 'Comes with fnloom Pro', action: 'enter-license' });
    expect(lockedNote(enterprise, true)).toEqual({ text: 'Not in your license: it needs fnloom Enterprise', action: 'get-edition' });
    expect(lockedNote(pro, true).text).toBe('Not in your license: it needs fnloom Pro');
    expect(editionUrl(pro)).toBe('https://fnloom.com/pro/');
    expect(editionUrl(enterprise)).toBe('https://fnloom.com/enterprise/');
  });

  it('counts a good license entered here, or one set in the hub settings, as a license', () => {
    expect(hasLicense(undefined)).toBe(false);
    expect(hasLicense(LICENSE_VIEW)).toBe(false);
    expect(hasLicense({ ...LICENSE_VIEW, fromSettings: true })).toBe(true);
    const entered = { customer: 'A', seats: 1, issued: '', expires: '', forever: true, edition: 'pro', people: 1, updatesUntil: '', licenseId: 'l', updates: 'on', text: 'fl1.x' } as const;
    expect(hasLicense({ ...LICENSE_VIEW, license: { ...entered, state: 'good' } })).toBe(true);
    expect(hasLicense({ ...LICENSE_VIEW, license: { ...entered, state: 'revoked' } })).toBe(false);
  });
});

describe('the Browse systems store', () => {
  function fakeApi(answers: MarketplaceSearchView[], install: () => Promise<{ system: SystemName; instance: InstanceName; version: string }>) {
    const search = fakeCaller<'marketplaceSearch'>(() => Promise.resolve(answers.shift() ?? { listings: [], sources: [], problems: [] }));
    const installing = fakeCaller<'marketplaceInstall'>(() => install());
    const carried = fakeCaller<'installSystem'>(() => Promise.resolve({ name: SystemName.parse('github') }));
    const upgrading = fakeCaller<'upgradeSystem'>(() => Promise.resolve({ from: '0.9.0', to: '1.0.0' }));
    const reviewing = fakeCaller<'marketplaceReview'>((request) => Promise.resolve({
      source: request.source, name: SystemName.parse(request.name), instance: InstanceName.parse('main'), version: '1.1.0', sha256: 'b'.repeat(64),
      replaces: { version: '0.9.0', status: 'online' }, preview: { title: 'Replace notes@main 0.9.0 with notes 1.1.0', parts: [], irreversible: false },
    }));
    const api: MarketplaceApi = { marketplaceSearch: search, marketplaceReview: reviewing, marketplaceInstall: installing, installSystem: carried, upgradeSystem: upgrading };
    return { api, search, reviewing, installing, carried, upgrading };
  }

  it('installs a paid system by name through the install of carried systems, and updates it in place', async () => {
    const paid: MarketplaceListingView = { ...base, name: SystemName.parse('github'), source: 'licensed', version: '1.0.0', edition: 'enterprise', capability: 'context.sources-company', install: { type: 'license', edition: 'enterprise' } };
    const fake = fakeApi([], () => Promise.reject(new Error('not through the marketplace')));
    const store = new MarketplaceStore(fake.api);
    const installed = await store.install(paid, '');
    expect(installed).toMatchObject({ ok: true, value: { system: 'github', version: '1.0.0' } });
    expect(fake.carried.calls.map((args) => args[0])).toEqual([{ source: { carried: 'github' } }]);
    const updated = await store.install({ ...paid, installed: '0.9.0', update: true }, '');
    expect(updated).toMatchObject({ ok: true, value: { version: '1.0.0' } });
    expect(fake.upgrading.calls.map((args) => args[0])).toEqual([{ system: 'github' }]);
    expect(fake.installing.calls).toEqual([]);
  });

  it('searches, keeps only the answer to the latest words, installs and searches again', async () => {
    const first: MarketplaceSearchView = { listings: [base], sources: [{ name: 'public', capability: 'marketplace.public' }], problems: [] };
    const after: MarketplaceSearchView = { ...first, listings: [{ ...base, installed: '1.1.0' }] };
    const fake = fakeApi([first, after], () => Promise.resolve({ system: SystemName.parse('notes'), instance: InstanceName.parse('main'), version: '1.1.0' }));
    const store = new MarketplaceStore(fake.api);
    await store.search('notes');
    expect(fake.search.calls.map((args) => args[0])).toEqual([{ text: 'notes', limit: 50 }]);
    expect(store.view.value?.listings).toHaveLength(1);
    const review = await store.review(base);
    expect(fake.reviewing.calls.map((args) => args[0])).toEqual([{ source: 'public', name: 'notes' }]);
    if (!review.ok) throw new Error('no review');
    const outcome = await store.install(base, 'notes', review.value);
    expect(outcome.ok).toBe(true);
    // the package reviewed, over the paired instance the review named
    expect(fake.installing.calls.map((args) => args[0])).toEqual([{ source: 'public', name: 'notes', sha256: 'b'.repeat(64), replace: true }]);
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
