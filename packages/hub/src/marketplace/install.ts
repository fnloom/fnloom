/**
 * Browse systems: what the page lists and how a listing installs. A listing installs only after its bytes check out:
 *
 * - `package`: downloaded through its source (at most `maxDownload` bytes, and exactly the listed size), its SHA-256
 *   must be the listed one, and one of the source's keys must have signed its name, version, SHA-256 and size
 *   (`verifyPackage`). Its `system.json` must then name the same system and version, so a signature for one package
 *   can't install another.
 * - `bundled`: the bytes its source hands over (a package that came inside a signed license package) must match the
 *   listed SHA-256, and name the same system.
 * - `license`: a paid system. Locked without its capability; with it, the hub installs the same system from a source
 *   that lists it `bundled` (the license package's systems), else says the license package must be installed first.
 * - `npm` / `git`: nobody packaged or signed it: the page shows how to install it from the command line instead.
 *
 * Every package then goes through the hub's own install (`Packages.installZip`): paths inside the folder, the manifest,
 * the link protocol and every file's hash. Installing over an installed instance upgrades it when the version is newer.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  MAIN_INSTANCE, sha256Of, verifyPackage, type ActorId, type ContentRef, type InstanceName, type InstanceRef, type MarketplaceInstallRequest,
  type MarketplaceListingView, type MarketplaceSearchView, type SystemName,
} from '@fnloom/core';
import { newer } from '../link/packages.ts';
import { PackageError, readPackage, unzip, ZipError } from '../link/package/index.ts';
import type { Marketplace, MarketplaceSource, SourcedListing } from './index.ts';

/** The largest package the hub downloads from a marketplace: 50 MB. */
export const MAX_MARKETPLACE_DOWNLOAD = 50 * 1024 * 1024;

/** What the installer needs from the hub. */
export interface MarketplaceInstallerDeps {
  readonly marketplace: Marketplace;
  /** Store the zip (the content store), so the hub's installer reads it like an uploaded one. */
  readonly put: (bytes: Uint8Array, mime: string) => Promise<ContentRef>;
  readonly installZip: (input: { zip: ContentRef; instance?: InstanceName; by: ActorId }) => Promise<InstanceRef>;
  /** The version installed as an instance, when it is. */
  readonly installedVersion: (ref: InstanceRef) => Promise<string | undefined>;
  readonly log: Logger;
  /** The most a package may unpack to (`FNLOOM_PACKAGE_MAX`). */
  readonly maxUnpacked: number;
  /** The most bytes downloaded for one package. */
  readonly maxDownload?: number;
}

/** The version a listing installs, when it installs one. */
function versionOf(listing: SourcedListing): string | undefined {
  return listing.install.type === 'package' || listing.install.type === 'bundled' ? listing.install.version : listing.version;
}

/** The command line that installs a listing nobody packaged. */
export function commandLine(listing: SourcedListing): string | undefined {
  if (listing.install.type === 'npm') return `fnloom system install ${listing.install.spec}`;
  if (listing.install.type === 'git') return `fnloom system install ${listing.install.url}`;
  return undefined;
}

/** Read a response body, refused once it passes `limit` bytes. */
async function readCapped(response: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > limit) throw reject(422, 'PACKAGE_TOO_BIG', `the package is ${String(declared)} bytes; the most this hub downloads is ${String(limit)}`);
  if (response.body === null) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw reject(422, 'PACKAGE_TOO_BIG', `the package is over ${String(limit)} bytes, the most this hub downloads`);
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** The Browse systems page's search and install. */
export class MarketplaceInstaller {
  readonly #deps: MarketplaceInstallerDeps;

  constructor(deps: MarketplaceInstallerDeps) {
    this.#deps = deps;
  }

  /** The listings for the page: what is installed here (as `main`), whether there is a newer version, and what stops it. */
  async search(text: string, limit: number, signal?: AbortSignal): Promise<MarketplaceSearchView> {
    const { marketplace } = this.#deps;
    const found = await marketplace.search({ text, limit }, signal);
    const listings: MarketplaceListingView[] = await Promise.all(found.listings.map(async (listing) => {
      const installed = await this.#deps.installedVersion({ system: listing.name as SystemName, instance: MAIN_INSTANCE });
      const version = versionOf(listing);
      const blocked = listing.capability !== undefined && !marketplace.has(listing.capability) ? 'locked' as const
        : listing.install.type === 'npm' || listing.install.type === 'git' ? 'source-only' as const
          : undefined;
      return {
        ...listing,
        ...(installed === undefined ? {} : { installed }),
        update: installed !== undefined && version !== undefined && newer(version, installed),
        ...(blocked === undefined ? {} : { blocked }),
      };
    }));
    return { listings, sources: marketplace.sources().map((one) => ({ name: one.name, capability: one.capability })), problems: [...found.problems] };
  }

  /** Install a listing (as `main` unless named), checked as the module comment says. */
  async install(request: MarketplaceInstallRequest, by: ActorId, signal?: AbortSignal): Promise<{ system: SystemName; instance: InstanceName; version: string }> {
    const { marketplace, log } = this.#deps;
    const source = marketplace.source(request.source);
    if (source === undefined) throw reject(404, 'NO_SOURCE', `there is no marketplace source named ${request.source} on this hub`);
    let listing = await this.#find(source, request.name, signal);
    if (listing.capability !== undefined && !marketplace.has(listing.capability)) {
      const edition = listing.edition === 'enterprise' ? 'fnloom Enterprise' : 'fnloom Pro';
      throw reject(403, 'LOCKED', `${listing.title ?? listing.name} comes with ${edition}: enter a license in Settings › License to install it`);
    }
    let from = source;
    if (listing.install.type === 'license') {
      const bundled = await this.#bundledElsewhere(listing.name, signal);
      if (bundled === undefined) {
        throw reject(409, 'LICENSE_PACKAGE_NEEDED', `${listing.title ?? listing.name} comes in the license package: install it in Settings › License, then try again`);
      }
      ({ listing, source: from } = bundled);
    }
    const bytes = await this.#bytes(from, listing, signal);
    const version = await this.#sameSystem(bytes, listing);
    const zip = await this.#deps.put(bytes, 'application/zip');
    const ref = await this.#deps.installZip({ zip, ...(request.instance === undefined ? {} : { instance: request.instance }), by });
    log.info('marketplace.installed', { source: from.name, system: ref.system, instance: ref.instance, version, by });
    return { system: ref.system, instance: ref.instance, version };
  }

  /** The source's listing of a system, by its exact name. */
  async #find(source: MarketplaceSource, name: string, signal?: AbortSignal): Promise<SourcedListing> {
    const found = await this.#deps.marketplace.search({ text: name, limit: 100 }, signal);
    const listing = found.listings.find((one) => one.source === source.name && one.name === name);
    if (listing !== undefined) return listing;
    const problem = found.problems.find((one) => one.source === source.name);
    throw problem === undefined ? reject(404, 'NOT_LISTED', `${source.name} doesn't list ${name}`) : reject(502, 'SOURCE_FAILED', `couldn't ask ${source.name}: ${problem.problem}`);
  }

  /** A `bundled` listing of the system in another source that is on (the license package's systems). */
  async #bundledElsewhere(name: string, signal?: AbortSignal): Promise<{ listing: SourcedListing; source: MarketplaceSource } | undefined> {
    const found = await this.#deps.marketplace.search({ text: name, limit: 100 }, signal);
    const listing = found.listings.find((one) => one.name === name && one.install.type === 'bundled');
    const source = listing === undefined ? undefined : this.#deps.marketplace.source(listing.source);
    return listing === undefined || source === undefined ? undefined : { listing, source };
  }

  /** The package's bytes, checked against the listing. */
  async #bytes(source: MarketplaceSource, listing: SourcedListing, signal?: AbortSignal): Promise<Uint8Array> {
    const install = listing.install;
    switch (install.type) {
      case 'package': {
        const keys = source.keys ?? [];
        if (keys.length === 0) throw reject(422, 'NO_SIGNING_KEY', `this hub has no key to check packages from ${source.name} with, so it installs none`);
        const limit = Math.min(this.#deps.maxDownload ?? MAX_MARKETPLACE_DOWNLOAD, MAX_MARKETPLACE_DOWNLOAD);
        if (install.size > limit) throw reject(422, 'PACKAGE_TOO_BIG', `the package is ${String(install.size)} bytes; the most this hub downloads is ${String(limit)}`);
        const get = source.fetch ?? ((input, init) => fetch(input, init));
        const response = await get(install.url, { ...(signal === undefined ? {} : { signal }), redirect: 'follow' });
        if (!response.ok) throw reject(502, 'DOWNLOAD_FAILED', `the package download answered ${String(response.status)}`);
        const bytes = await readCapped(response, install.size);
        if (bytes.byteLength !== install.size) throw reject(422, 'BAD_PACKAGE', `the package is ${String(bytes.byteLength)} bytes, not the ${String(install.size)} listed`);
        const sha256 = await sha256Of(bytes);
        if (sha256 !== install.sha256) throw reject(422, 'BAD_PACKAGE', 'the package doesn’t match its listed SHA-256');
        if (!await verifyPackage({ name: listing.name, version: install.version, sha256, size: install.size }, install.signature, keys)) {
          throw reject(422, 'BAD_SIGNATURE', `the package's signature isn't one this hub trusts for ${source.name}`);
        }
        return bytes;
      }
      case 'bundled': {
        if (source.bundled === undefined) throw reject(422, 'BAD_LISTING', `${source.name} lists ${listing.name} as bundled but can't hand it over`);
        const bytes = await source.bundled(listing.name, install.version, signal);
        if (await sha256Of(bytes) !== install.sha256) throw reject(422, 'BAD_PACKAGE', 'the bundled package doesn’t match its listed SHA-256');
        return bytes;
      }
      case 'npm':
      case 'git':
        throw reject(422, 'SOURCE_ONLY', `${listing.name} isn't packaged; install it from the command line: ${commandLine(listing) ?? ''}`);
      case 'license':
        throw reject(409, 'LICENSE_PACKAGE_NEEDED', `${listing.name} comes in the license package`);
    }
  }

  /** The package's `system.json` must name the listed system and version; its version is returned. */
  async #sameSystem(bytes: Uint8Array, listing: SourcedListing): Promise<string> {
    let manifest;
    try {
      ({ manifest } = readPackage(unzip(bytes, this.#deps.maxUnpacked)));
    } catch (error) {
      if (error instanceof PackageError || error instanceof ZipError) throw reject(422, 'BAD_PACKAGE', `the package was refused: ${error.message}`);
      throw error;
    }
    const version = versionOf(listing);
    if (manifest.name !== listing.name || (version !== undefined && manifest.version !== version)) {
      throw reject(422, 'BAD_PACKAGE', `the package is ${manifest.name} ${manifest.version}, not the ${listing.name} ${version ?? ''} listed`);
    }
    return manifest.version;
  }
}
