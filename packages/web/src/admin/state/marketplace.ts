/**
 * Browse systems: the listings of every marketplace source this hub has on, searched by the hub, and installing one.
 * A paid system shows locked until the hub has its license; one nobody packaged shows how to install it from the
 * command line. The hub checks every package (size, SHA-256, the marketplace's signature) and says what installing it
 * would do (its contract, what it asks for, the scan of its code, a paired instance it would replace) before the admin
 * confirms; the install then takes only the package reviewed. A
 * paid system (`license`) comes with an extension package: Install adds it by name through the hub's one install of
 * carried systems (`installSystem` with `{ carried }`, which checks its capability), and Update upgrades it in place.
 * On a hub that runs on a server, a system that works with the computer it runs on (`runsOn: machine`: fs, claude)
 * shows the command that runs it on a person's own computer, connected to this hub, instead of Install.
 */
import type { HubLicenseView, MarketplaceListingView, MarketplaceReview, MarketplaceSearchView } from '@fnloom/core';
import { MAIN_INSTANCE, SystemName } from '@fnloom/core';
import { ref, shallowRef } from 'vue';
import { Task, type Outcome } from '../../state/loaded.ts';
import type { MarketplaceApi } from '../../api/marketplace.ts';

/** What a listing's button does here. */
export type ListingAction = 'install' | 'update' | 'installed' | 'locked' | 'command-line' | 'machine';

/** The action a listing offers on this hub. */
export function listingAction(listing: MarketplaceListingView): ListingAction {
  if (listing.blocked === 'locked') return 'locked';
  if (listing.blocked === 'source-only') return 'command-line';
  if (listing.blocked === 'machine') return 'machine';
  if (listing.installed !== undefined) return listing.update ? 'update' : 'installed';
  return 'install';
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

/** The Browse systems page's state. */
export class MarketplaceStore {
  readonly #api: MarketplaceApi;
  readonly view = shallowRef<MarketplaceSearchView | undefined>(undefined);
  readonly searching = new Task();
  readonly installing = new Task();
  readonly reviewing = new Task();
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

  /** What installing a listing would do, for the admin to confirm: a package's review from the hub. */
  async review(listing: MarketplaceListingView): Promise<Outcome<MarketplaceReview>> {
    this.busy.value = `${listing.source}/${listing.name}`;
    try {
      return await this.reviewing.run(() => this.#api.marketplaceReview.call({ source: listing.source, name: SystemName.parse(listing.name) }), `Couldn't check ${listing.title ?? listing.name}.`);
    } finally {
      this.busy.value = '';
    }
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
    if (listing.install.type !== 'license') {
      return this.#api.marketplaceInstall.call({
        source: listing.source, name: system, ...(review?.sha256 === undefined ? {} : { sha256: review.sha256 }), ...(review?.replaces === undefined ? {} : { replace: true }),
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
