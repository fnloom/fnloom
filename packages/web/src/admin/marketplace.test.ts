/** Browse systems: what each listing offers here, and the store's search and install. */
import { firstPartyListing, InstanceName, SystemName, type MarketplaceListingView, type MarketplaceSearchView } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import type { MarketplaceApi } from '../api/marketplace.ts';
import { fakeCaller } from '../test/fakes.ts';
import { commandLineOf, editionLabel, editionUrl, emptyFilterText, filterCounts, fnAbilities, hasLicense, hasUpdate, installedLabel, instanceOf, listingAction, listingButton, listingVersion, lockedNote, lockedText, MarketplaceStore, runCommandOf, showsUnder } from './state/marketplace.ts';
import { LICENSE_VIEW } from '../test/fakes.ts';
import { review } from './test/review.ts';

const base: MarketplaceListingView = {
  name: SystemName.parse('notes'), description: 'Notes.', verifiedPublisher: false, reviewed: false, categories: [], downloads: 0, source: 'public', update: false, runsOn: 'anywhere', instances: 0,
  install: { type: 'package', version: '1.1.0', url: 'https://market.example/p.zip', sha256: 'a'.repeat(64), size: 10, signature: 'sig' },
};

describe('a listing on this hub', () => {
  it('offers install, upgrade, installed, downgrade, locked or the command line', () => {
    expect(listingAction(base)).toBe('install');
    expect(listingAction({ ...base, installed: '1.0.0', update: true })).toBe('upgrade');
    expect(listingAction({ ...base, installed: '1.1.0' })).toBe('installed');
    expect(listingAction({ ...base, installed: '1.2.0' })).toBe('downgrade');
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

describe('fnloom’s own systems', () => {
  it('are a signed package published by fnloom as a verified publisher, or a paid system fnloom’s license package carries', () => {
    const ours: MarketplaceListingView = { ...base, publisher: 'fnloom', verifiedPublisher: true };
    expect(firstPartyListing(ours)).toBe(true);
    expect(firstPartyListing({ ...ours, verifiedPublisher: false })).toBe(false);
    expect(firstPartyListing({ ...ours, publisher: 'acme' })).toBe(false);
    expect(firstPartyListing({ ...base, publisher: 'acme', verifiedPublisher: true })).toBe(false);
    // handed over unsigned, or nobody packaged it: not ours to put live
    expect(firstPartyListing({ ...ours, install: { type: 'bundled', version: '1.1.0', sha256: 'a'.repeat(64) } })).toBe(false);
    expect(firstPartyListing({ ...ours, install: { type: 'npm', spec: '@fnloom/notes' } })).toBe(false);
    expect(firstPartyListing({ ...base, install: { type: 'license', edition: 'pro' } })).toBe(true);
  });
});

describe("what a listing's button says", () => {
  const at = (installed: string | undefined, listed: string, more: Partial<MarketplaceListingView> = {}): MarketplaceListingView => ({
    ...base, ...(installed === undefined ? {} : { installed, instance: InstanceName.parse('main'), instances: 1 }),
    install: { type: 'package', version: listed, url: 'https://market.example/p.zip', sha256: 'a'.repeat(64), size: 10, signature: 'sig' }, ...more,
  });

  it('not installed: Install', () => {
    expect(listingButton(at(undefined, '1.1.0'))).toEqual({ label: 'Install', disabled: false, icon: 'download' });
    expect(installedLabel(at(undefined, '1.1.0'))).toBeUndefined();
  });

  it('the version listed installed: a disabled Installed · vX', () => {
    const same = at('1.1.0', '1.1.0');
    expect(listingAction(same)).toBe('installed');
    expect(listingButton(same)).toMatchObject({ label: 'Installed · v1.1.0', disabled: true });
    expect(installedLabel(same)).toBe('Installed · v1.1.0');
    // build metadata isn't a newer version
    expect(listingAction(at('1.1.0', '1.1.0+build.7'))).toBe('installed');
  });

  it('a newer version listed: Update (vX → vY)', () => {
    expect(listingButton(at('1.0.0', '1.1.0'))).toEqual({ label: 'Update (v1.0.0 → v1.1.0)', disabled: false, icon: 'refresh' });
    expect(listingButton(at('1.9.0', '1.10.0')).label).toBe('Update (v1.9.0 → v1.10.0)');
  });

  it('filters: not installed (the default), updates (installed with a newer version listed, by semver), installed, all', () => {
    const fresh = at(undefined, '1.1.0');
    const behind = at('1.9.0', '1.10.0');
    const beta = at('2.0.0-beta.2', '2.0.0');
    const same = at('1.1.0', '1.1.0');
    const ahead = at('1.2.0', '1.1.0');
    // the hub's word for versions the page can't compare, and a locked paid system with an update still counts
    const nightly = at('nightly', '1.0.0', { update: true });
    const locked = at('1.0.0', '1.1.0', { blocked: 'locked' });
    // the hub's flag doesn't override semver: 1.10.0 is newer than 1.9.0 even if the hub compared them as text
    expect(hasUpdate(at('1.10.0', '1.9.0', { update: true }))).toBe(false);
    expect([fresh, behind, beta, same, ahead, nightly, locked].map((one) => hasUpdate(one))).toEqual([false, true, true, false, false, true, true]);
    const all = [fresh, behind, beta, same, ahead, nightly, locked];
    expect(all.filter((one) => showsUnder(one, 'new'))).toEqual([fresh]);
    expect(all.filter((one) => showsUnder(one, 'updates'))).toEqual([behind, beta, nightly, locked]);
    expect(all.filter((one) => showsUnder(one, 'installed'))).toEqual([behind, beta, same, ahead, nightly, locked]);
    expect(all.filter((one) => showsUnder(one, 'all'))).toEqual(all);
    expect(filterCounts(all)).toEqual({ new: 1, updates: 4, installed: 6, all: 7 });
    expect(filterCounts([])).toEqual({ new: 0, updates: 0, installed: 0, all: 0 });
    expect(emptyFilterText('new').title).toBe('Everything found is installed');
    expect(emptyFilterText('updates').title).toBe('Everything is up to date');
  });

  it("an older version listed: a disabled Install downgrade, since downgrades aren't supported", () => {
    expect(listingButton(at('1.2.0', '1.1.0'))).toEqual({ label: 'Install downgrade (v1.2.0 → v1.1.0)', disabled: true, reason: "Downgrades aren't supported", icon: 'download' });
  });

  it('orders prereleases as semver does', () => {
    // a prerelease is older than its release
    expect(listingAction(at('2.0.0-beta.2', '2.0.0'))).toBe('upgrade');
    expect(listingAction(at('2.0.0', '2.0.0-rc.1'))).toBe('downgrade');
    // numbers numerically, below words, and a longer tag after its prefix
    expect(listingAction(at('2.0.0-beta.2', '2.0.0-beta.10'))).toBe('upgrade');
    expect(listingAction(at('2.0.0-beta', '2.0.0-alpha.9'))).toBe('downgrade');
    expect(listingAction(at('2.0.0-alpha', '2.0.0-alpha.1'))).toBe('upgrade');
    expect(listingAction(at('2.0.0-1', '2.0.0-alpha'))).toBe('upgrade');
    expect(listingAction(at('2.0.0-rc.1', '2.0.0-rc.1'))).toBe('installed');
  });

  it("a version it can't compare goes by the hub's word", () => {
    expect(listingAction(at('nightly', '1.0.0', { update: true }))).toBe('upgrade');
    expect(listingAction(at('nightly', '1.0.0'))).toBe('installed');
  });

  it('counts the instances when there are several', () => {
    expect(installedLabel(at('1.0.0', '1.1.0', { instances: 3 }))).toBe('Installed · v1.0.0 · 3 instances');
  });

  it('names the installed instance, so an upgrade moves it and never adds one', () => {
    expect(instanceOf(at(undefined, '1.1.0'))).toEqual({});
    expect(instanceOf(at('1.0.0', '1.1.0', { instance: InstanceName.parse('work') }))).toEqual({ instance: 'work' });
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
    const details = fakeCaller<'marketplaceDetails'>(() => Promise.reject(new Error('no details here')));
    let stage: 'installed' | 'live' = 'installed';
    const systemReview = fakeCaller<'systemReview'>(({ system }) => (system === 'unpaired' ? Promise.reject(new Error('unpaired hasn’t sent its contract yet')) : Promise.resolve(review({ system, stage }))));
    const goLive = fakeCaller<'goLive'>(({ hash }) => { stage = 'live'; return Promise.resolve({ stage: 'live' as const, hash }); });
    const api: MarketplaceApi = { marketplaceSearch: search, marketplaceDetails: details, marketplaceReview: reviewing, marketplaceInstall: installing, installSystem: carried, upgradeSystem: upgrading, systemReview, goLive };
    return { api, search, reviewing, installing, carried, upgrading, systemReview, goLive };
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

  it('puts a system live by the contract it connected with, nothing switched off; waits while it has none', async () => {
    const fake = fakeApi([], () => Promise.reject(new Error('no install here')));
    const store = new MarketplaceStore(fake.api);
    expect(await store.goLive(SystemName.parse('unpaired'))).toEqual({ ok: true, value: 'waiting' });
    expect(fake.goLive.calls).toEqual([]);
    expect(await store.goLive(SystemName.parse('artifacts'))).toEqual({ ok: true, value: 'live' });
    expect(fake.goLive.calls.map((args) => args[0])).toEqual([{ system: 'artifacts', hash: review().manifest.hash, off: [] }]);
    expect(await store.goLive(SystemName.parse('artifacts'))).toEqual({ ok: true, value: 'already' });
    expect(fake.goLive.calls).toHaveLength(1);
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

  it('upgrades the installed instance through the review, never installing a new one, and refuses a downgrade or the same version', async () => {
    const old: MarketplaceListingView = { ...base, installed: '1.0.0', instance: InstanceName.parse('work'), instances: 2, instanceMode: 'many', update: true };
    const fake = fakeApi([], () => Promise.resolve({ system: SystemName.parse('notes'), instance: InstanceName.parse('work'), version: '1.1.0' }));
    const store = new MarketplaceStore(fake.api);
    const review = await store.review(old);
    expect(fake.reviewing.calls.map((args) => args[0])).toEqual([{ source: 'public', name: 'notes', instance: 'work' }]);
    if (!review.ok) throw new Error('no review');
    // the fake's review names a paired instance; an upgrade of one the hub runs has none
    const { replaces, ...reviewed } = review.value;
    expect(replaces).toBeDefined();
    const outcome = await store.install(old, '', reviewed);
    expect(outcome).toMatchObject({ ok: true, value: { instance: 'work', version: '1.1.0' } });
    // over the instance the hub runs (which upgrades it in place), not a new main beside it
    expect(fake.installing.calls.map((args) => args[0])).toEqual([{ source: 'public', name: 'notes', instance: 'work', sha256: 'b'.repeat(64) }]);
    expect(fake.carried.calls).toEqual([]);
    for (const listing of [{ ...old, installed: '1.2.0', update: false }, { ...old, installed: '1.1.0', update: false }]) {
      expect((await store.review(listing)).ok).toBe(false);
      expect((await store.install(listing, '')).ok).toBe(false);
    }
    expect(fake.reviewing.calls).toHaveLength(1);
    expect(fake.installing.calls).toHaveLength(1);
  });

  it('says why an install was refused', async () => {
    const { api } = fakeApi([], () => Promise.reject(new Error('the package\'s signature isn\'t one this hub trusts for public')));
    const store = new MarketplaceStore(api);
    const outcome = await store.install(base, '');
    expect(outcome.ok).toBe(false);
    expect(store.installing.problem.value).not.toBe('');
  });
});

describe('a listing\'s details', () => {
  const fn = { name: 'send', description: 'Send it.', mode: 'write' as const, sends: false, free: false, models: [], asPerson: false, admin: false };

  it('says Free, Pro or Enterprise', () => {
    expect(editionLabel(base)).toBe('Free');
    expect(editionLabel({ ...base, edition: 'pro' })).toBe('Pro');
    expect(editionLabel({ ...base, edition: 'enterprise' })).toBe('Enterprise');
  });

  it('shows what each fn can do as chips: its mode, sends, asks first, as you, and what it costs', () => {
    expect(fnAbilities({ ...fn, mode: 'read', free: true }).map((one) => one.label)).toEqual(['Reads', 'Free to run']);
    expect(fnAbilities({ ...fn, sends: true, asks: 'person', asPerson: true }).map((one) => one.label)).toEqual(['Changes', 'Sends', 'Asks first', 'As you']);
    expect(fnAbilities({ ...fn, mode: 'delete', asks: 'admins', admin: true, cost: 0.25 }).map((one) => one.label)).toEqual(['Deletes', 'An admin approves', 'Admin', 'About $0.25 a call']);
    expect(fnAbilities({ ...fn, models: ['image'] }).map((one) => one.label)).toEqual(['Changes', 'Uses a model (image)']);
  });

  it('loads a listing\'s details', async () => {
    const view = { listing: base, note: 'Nobody packaged it.' };
    const none = (): Promise<never> => Promise.reject(new Error('not in this test'));
    const api: MarketplaceApi = {
      marketplaceSearch: fakeCaller<'marketplaceSearch'>(none), marketplaceDetails: fakeCaller<'marketplaceDetails'>(() => Promise.resolve(view)), marketplaceReview: fakeCaller<'marketplaceReview'>(none),
      marketplaceInstall: fakeCaller<'marketplaceInstall'>(none), installSystem: fakeCaller<'installSystem'>(none), upgradeSystem: fakeCaller<'upgradeSystem'>(none),
      systemReview: fakeCaller<'systemReview'>(none), goLive: fakeCaller<'goLive'>(none),
    };
    const store = new MarketplaceStore(api);
    await store.loadDetails('public', 'notes');
    expect(store.details.value?.note).toBe('Nobody packaged it.');
  });
});
