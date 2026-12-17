/**
 * Browse systems: the listings of every marketplace source this hub has on, searched by the hub, and installing one.
 * A paid system shows locked until the hub has its license; one nobody packaged shows how to install it from the
 * command line. The hub checks every package (size, SHA-256, the marketplace's signature) and says what installing it
 * would do (its contract, what it asks for, the scan of its code, a paired instance it would replace) before the admin
 * confirms; the install then takes only the package reviewed. A
 * paid system (`license`) comes with an extension package: Install adds it by name through the hub's one install of
 * carried systems (`installSystem` with `{ carried }`, which checks its capability), and Update upgrades it in place.
 * On a hub that runs on a server, a system that works with the computer it runs on (`runsOn: machine`: fs, claude)
 * shows the command that runs it on a person's own computer, connected to this hub, instead of Install. One of
 * fnloom's own systems (`firstPartyListing`) installed from the Setup guide goes live as soon as it connects (`goLive`).
 */
import type { HubLicenseView, InstanceName, MarketplaceDetailsView, MarketplaceFn, MarketplaceListingView, MarketplaceReview, MarketplaceSearchView } from '@fnloom/core';
import { compareVersions, formatCost, MAIN_INSTANCE, SystemName } from '@fnloom/core';
import { ref, shallowRef } from 'vue';
import { z } from 'zod';
import { Task, type Outcome } from '../../state/loaded.ts';
import type { MarketplaceApi } from '../../api/marketplace.ts';

/**
 * What a listing offers here: `install` (not installed), `installed` (the version listed is the one installed),
 * `upgrade` (a newer version is listed: it moves the installed system, every instance, never adds one), `downgrade`
 * (an older version is listed: refused, since the hub doesn't take a system back to an older version), or why it
 * can't be installed from the page (`locked`, `command-line`, `machine`).
 */
export type ListingAction = 'install' | 'upgrade' | 'downgrade' | 'installed' | 'locked' | 'command-line' | 'machine';

/**
 * How the listed version compares with the installed one: positive when it is newer, negative when older, 0 the same
 * (semver order, `compareVersions`: a prerelease before its release). Undefined when either isn't known or isn't a
 * version.
 */
export function versionChange(listing: MarketplaceListingView): number | undefined {
  const listed = listingVersion(listing);
  if (listing.installed === undefined || listed === undefined) return undefined;
  try {
    return compareVersions(listed, listing.installed);
  } catch {
    return undefined;
  }
}

/** The action a listing offers on this hub. */
export function listingAction(listing: MarketplaceListingView): ListingAction {
  if (listing.blocked === 'locked') return 'locked';
  if (listing.blocked === 'source-only') return 'command-line';
  if (listing.blocked === 'machine') return 'machine';
  if (listing.installed === undefined) return 'install';
  const change = versionChange(listing);
  // a version the page can't compare goes by the hub's word (`update`)
  if (change === undefined) return listing.update ? 'upgrade' : 'installed';
  return change > 0 ? 'upgrade' : change < 0 ? 'downgrade' : 'installed';
}

/**
 * Which listings show: `new` (not installed here: the default, so what's already installed doesn't crowd the list),
 * `updates` (installed, with a newer version listed), `installed` (installed, whatever version), or `all`.
 */
export const ListingFilter = z.enum(['new', 'updates', 'installed', 'all']);
export type ListingFilter = z.infer<typeof ListingFilter>;

/** The filters in the order they show, with their words. */
export const LISTING_FILTERS: readonly { readonly value: ListingFilter; readonly label: string }[] = [
  { value: 'new', label: 'Not installed' }, { value: 'updates', label: 'Updates' }, { value: 'installed', label: 'Installed' }, { value: 'all', label: 'All' },
];

/**
 * Whether a listing is installed here with a newer version listed: by semver (`versionChange`, a prerelease before its
 * release), else the hub's word (`update`) when either version isn't one. Whatever stops it installing from the page
 * (a paid system without its license) doesn't change that an update is out.
 */
export function hasUpdate(listing: MarketplaceListingView): boolean {
  if (listing.installed === undefined) return false;
  const change = versionChange(listing);
  return change === undefined ? listing.update : change > 0;
}

/** Whether a listing shows under a filter. */
export function showsUnder(listing: MarketplaceListingView, filter: ListingFilter): boolean {
  if (filter === 'new') return listing.installed === undefined;
  if (filter === 'updates') return hasUpdate(listing);
  if (filter === 'installed') return listing.installed !== undefined;
  return true;
}

/** How many listings show under each filter. */
export function filterCounts(listings: readonly MarketplaceListingView[]): Record<ListingFilter, number> {
  const counts: Record<ListingFilter, number> = { new: 0, updates: 0, installed: 0, all: 0 };
  for (const listing of listings) {
    for (const { value } of LISTING_FILTERS) {
      if (showsUnder(listing, value)) counts[value] += 1;
    }
  }
  return counts;
}

/** What an empty filter says, when the search found listings but none show under it. */
export function emptyFilterText(filter: ListingFilter): { readonly title: string; readonly body: string } {
  if (filter === 'new') return { title: 'Everything found is installed', body: 'Choose Installed or All to see them.' };
  if (filter === 'updates') return { title: 'Everything is up to date', body: 'No newer versions are listed for the systems you have.' };
  return { title: 'Nothing installed matches', body: 'Choose Not installed or All to see the rest.' };
}

/** `v1.2.0` for a version (as typed when it already starts with v). */
export function vOf(version: string): string {
  return /^v/i.test(version) ? version : `v${version}`;
}

/** The installed badge's words: `Installed · v1.2.0`, with how many instances when more than one. */
export function installedLabel(listing: MarketplaceListingView): string | undefined {
  if (listing.installed === undefined) return undefined;
  const count = listing.instances > 1 ? ` · ${String(listing.instances)} instances` : '';
  return `Installed · ${vOf(listing.installed)}${count}`;
}

/** What the listing's button says and whether it is pressable, with the reason when it isn't. */
export interface ListingButton {
  readonly label: string;
  readonly disabled: boolean;
  /** Why it is disabled, for its tooltip and the note beside it. */
  readonly reason?: string;
  readonly icon: 'download' | 'refresh' | 'check';
}

/** The button for a listing that can be installed from the page (`install`, `installed`, `upgrade`, `downgrade`). */
export function listingButton(listing: MarketplaceListingView, action: ListingAction = listingAction(listing)): ListingButton {
  const from = listing.installed === undefined ? '' : vOf(listing.installed);
  const listed = listingVersion(listing);
  const to = listed === undefined ? 'the newest' : vOf(listed);
  if (action === 'installed') return { label: `Installed · ${from}`, disabled: true, reason: 'This version is installed.', icon: 'check' };
  if (action === 'upgrade') return { label: `Update (${from} → ${to})`, disabled: false, icon: 'refresh' };
  if (action === 'downgrade') return { label: `Install downgrade (${from} → ${to})`, disabled: true, reason: "Downgrades aren't supported", icon: 'download' };
  return { label: 'Install', disabled: false, icon: 'download' };
}

/** The command that installs a listing nobody packaged. */
export function commandLineOf(listing: MarketplaceListingView): string | undefined {
  if (listing.install.type === 'npm') return `fnloom system install ${listing.install.spec}`;
  if (listing.install.type === 'git') return `fnloom system install ${listing.install.url}`;
  return undefined;
}

/**
 * The command that runs a system that works with the computer it runs on (`runsOn: machine`) on a person's own
 * computer, connected to this hub, for a hub on a server (which doesn't install it). The hub's URL is the one it says
 * (`MarketplaceSearchView.hub.url`), else the address the page was opened at.
 */
export function runCommandOf(listing: MarketplaceListingView, hubUrl: string | undefined, here?: string): string {
  const url = hubUrl !== undefined && hubUrl !== '' ? hubUrl : (here ?? '<this hub\'s URL>');
  return `fnloom system run ${listing.name} --hub ${url}`;
}

/** A source's name in words. */
export function sourceLabel(source: string): string {
  if (source === 'public') return 'Public marketplace';
  if (source === 'company') return 'Your company';
  if (source === 'licensed') return 'License package';
  return source;
}

/** What a locked listing needs, in words. */
export function lockedText(listing: MarketplaceListingView): string {
  return listing.edition === 'enterprise' ? 'Comes with fnloom Enterprise' : 'Comes with fnloom Pro';
}

/** Where to get the edition a locked listing needs. */
export function editionUrl(listing: MarketplaceListingView): string {
  return listing.edition === 'enterprise' ? 'https://fnloom.com/enterprise/' : 'https://fnloom.com/pro/';
}

/**
 * What a locked listing says on this hub: with no license, it comes with an edition and a license is entered in
 * Settings › License; with a license that doesn't cover it, it isn't in that license, with what it needs and where to
 * get it.
 */
export function lockedNote(listing: MarketplaceListingView, licensed: boolean): { readonly text: string; readonly action: 'enter-license' | 'get-edition' } {
  const edition = listing.edition === 'enterprise' ? 'fnloom Enterprise' : 'fnloom Pro';
  return licensed
    ? { text: `Not in your license: it needs ${edition}`, action: 'get-edition' }
    : { text: lockedText(listing), action: 'enter-license' };
}

/** Whether this hub has a license (entered here and good, or set in the hub's settings). */
export function hasLicense(view: HubLicenseView | undefined): boolean {
  return view !== undefined && (view.fromSettings || view.license?.state === 'good');
}

/** The version a listing would install. */
export function listingVersion(listing: MarketplaceListingView): string | undefined {
  return listing.install.type === 'package' || listing.install.type === 'bundled' ? listing.install.version : listing.version;
}

/**
 * The instance a review or install names: the installed one for an installed listing, so an upgrade moves the system
 * the hub runs (every instance) instead of adding a `main` beside it; none (`main`) for a new system.
 */
export function instanceOf(listing: MarketplaceListingView): { instance?: InstanceName } {
  return listing.installed !== undefined && listing.instance !== undefined ? { instance: listing.instance } : {};
}

/** Nothing to install: the version installed is the one listed, or the listed one is older (downgrades aren't supported). */
function refuseUnchanged(listing: MarketplaceListingView): void {
  const action = listingAction(listing);
  if (action === 'installed') throw new Error(`${listing.title ?? listing.name} ${listing.installed ?? ''} is already installed.`);
  if (action === 'downgrade') throw new Error(`Downgrades aren't supported: ${listing.title ?? listing.name} ${listing.installed ?? ''} is newer than the ${listingVersion(listing) ?? ''} listed.`);
}

/** The edition a listing comes with, in words: Free, Pro or Enterprise. */
export function editionLabel(listing: Pick<MarketplaceListingView, 'edition'>): 'Free' | 'Pro' | 'Enterprise' {
  return listing.edition === 'enterprise' ? 'Enterprise' : listing.edition === 'pro' ? 'Pro' : 'Free';
}

/** One thing a fn can do, as a chip on the details page: its words, its tone, and what it means. */
export interface FnAbility {
  readonly key: string;
  readonly label: string;
  readonly tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'accent';
  readonly title: string;
}

/** What a fn can do, as chips: reads, changes or deletes; sends; asks first; acts as you; admin; what it costs. */
export function fnAbilities(fn: MarketplaceFn): FnAbility[] {
  const out: FnAbility[] = [];
  if (fn.mode === 'read') out.push({ key: 'read', label: 'Reads', tone: 'ok', title: 'Only reads: it changes nothing.' });
  else if (fn.mode === 'write') out.push({ key: 'write', label: 'Changes', tone: 'warn', title: 'Adds or changes things.' });
  else out.push({ key: 'delete', label: 'Deletes', tone: 'danger', title: 'Can delete things.' });
  if (fn.sends) out.push({ key: 'sends', label: 'Sends', tone: 'warn', title: 'Sends something to other people or places (an invitation, a message).' });
  if (fn.asks === 'admins') out.push({ key: 'asks', label: 'An admin approves', tone: 'accent', title: 'Every call waits for an admin to approve it.' });
  else if (fn.asks === 'person') out.push({ key: 'asks', label: 'Asks first', tone: 'accent', title: 'Every call waits for your approval, with a preview of what it will do.' });
  if (fn.asPerson) out.push({ key: 'as-person', label: 'As you', tone: 'neutral', title: 'Acts as you, through your own sign-in.' });
  if (fn.admin) out.push({ key: 'admin', label: 'Admin', tone: 'neutral', title: 'For admins.' });
  if (fn.cost !== undefined && fn.cost > 0) out.push({ key: 'cost', label: `About ${formatCost(fn.cost)} a call`, tone: 'neutral', title: 'A rough cost per call.' });
  else if (fn.models.length > 0) out.push({ key: 'cost', label: `Uses a model (${fn.models.join(', ')})`, tone: 'neutral', title: 'Its calls cost what the model set for that role costs.' });
  else if (fn.free) out.push({ key: 'cost', label: 'Free to run', tone: 'neutral', title: 'Its own work costs nothing.' });
  return out;
}

/** The Browse systems page's state. */
export class MarketplaceStore {
  readonly #api: MarketplaceApi;
  readonly view = shallowRef<MarketplaceSearchView | undefined>(undefined);
  readonly searching = new Task();
  readonly installing = new Task();
  readonly reviewing = new Task();
  /** Putting one of fnloom's own systems live (`goLive`). */
  readonly goingLive = new Task();
  /** The listing being installed (`source/name`). */
  readonly busy = ref('');
  #asked = 0;

  constructor(api: MarketplaceApi) {
    this.#api = api;
  }

  /** Search; an answer to words typed before the latest is dropped. */
  async search(text: string): Promise<void> {
    const asked = ++this.#asked;
    const outcome = await this.searching.run(() => this.#api.marketplaceSearch.call({ text, limit: 50 }), "Couldn't search the marketplace.");
    if (outcome.ok && asked === this.#asked) this.view.value = outcome.value;
  }

  /** The open listing's details. */
  readonly details = shallowRef<MarketplaceDetailsView | undefined>(undefined);
  readonly detailing = new Task();
  #detailsAsked = 0;

  /** Read one listing's details (its fns, sign-ins, README and screenshots); an answer to an earlier ask is dropped. */
  async loadDetails(source: string, name: string): Promise<void> {
    const asked = ++this.#detailsAsked;
    if (this.details.value?.listing.source !== source || this.details.value.listing.name !== name) this.details.value = undefined;
    const outcome = await this.detailing.run(() => this.#api.marketplaceDetails.call({ source, name }), `Couldn't read the details of ${name}.`);
    if (outcome.ok && asked === this.#detailsAsked) this.details.value = outcome.value;
  }

  /** What installing a listing would do, for the admin to confirm: a package's review from the hub. */
  async review(listing: MarketplaceListingView): Promise<Outcome<MarketplaceReview>> {
    this.busy.value = `${listing.source}/${listing.name}`;
    try {
      return await this.reviewing.run(() => { refuseUnchanged(listing); return this.#api.marketplaceReview.call({ source: listing.source, name: SystemName.parse(listing.name), ...instanceOf(listing) }); }, `Couldn't check ${listing.title ?? listing.name}.`);
    } finally {
      this.busy.value = '';
    }
  }

  /**
   * Put a system live as the admin would on its review page with nothing switched off, by the contract it connected
   * with: its fns, context and the rest come on, and its client build and config component are approved, so its config
   * page loads. `already` when it is live; `waiting` while it hasn't sent its contract (ask again once it has). For
   * fnloom's own systems installed from the Setup guide (`firstPartyListing`); anyone else's waits for review.
   */
  async goLive(system: SystemName): Promise<Outcome<'live' | 'already' | 'waiting'>> {
    return this.goingLive.run(async () => {
      const review = await this.#api.systemReview.call({ system }).catch(() => undefined);
      if (review === undefined) return 'waiting';
      if (review.stage === 'live') return 'already';
      await this.#api.goLive.call({ system, hash: review.manifest.hash, off: [] });
      return 'live';
    }, `Couldn't put ${system} live.`);
  }

  /** Install a listing (a package as reviewed), then search again so it shows installed. */
  async install(listing: MarketplaceListingView, text: string, review?: MarketplaceReview): Promise<Outcome<{ system: string; instance: string; version: string }>> {
    this.busy.value = `${listing.source}/${listing.name}`;
    try {
      const outcome = await this.installing.run(() => this.#installOf(listing, review), `Couldn't install ${listing.title ?? listing.name}.`);
      if (outcome.ok) await this.search(text);
      return outcome;
    } finally {
      this.busy.value = '';
    }
  }

  /** The install a listing takes: a carried paid system's by name (or its upgrade), else the marketplace's. */
  async #installOf(listing: MarketplaceListingView, review: MarketplaceReview | undefined): Promise<{ system: string; instance: string; version: string }> {
    const system = SystemName.parse(listing.name);
    refuseUnchanged(listing);
    if (listing.install.type !== 'license') {
      return this.#api.marketplaceInstall.call({
        source: listing.source, name: system, ...instanceOf(listing), ...(review?.sha256 === undefined ? {} : { sha256: review.sha256 }), ...(review?.replaces === undefined ? {} : { replace: true }),
      });
    }
    if (listing.installed !== undefined) {
      const { to } = await this.#api.upgradeSystem.call({ system });
      return { system, instance: MAIN_INSTANCE, version: to };
    }
    const { name } = await this.#api.installSystem.call({ source: { carried: system } });
    return { system: name, instance: MAIN_INSTANCE, version: listingVersion(listing) ?? '' };
  }
}
