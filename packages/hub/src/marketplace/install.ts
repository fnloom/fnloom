/**
 * Browse systems: what the page lists, the review an admin sees before a listing installs, and how it installs. A
 * listing's bytes are checked before anything else reads them:
 *
 * - `package`: downloaded through its source (at most `maxDownload` bytes, and exactly the listed size, following at
 *   most `MAX_REDIRECTS` redirects and only to https), its SHA-256 must be the listed one, and one of the source's
 *   keys must have signed its name, version, SHA-256 and size (`verifyPackage`). Its `system.json` must then name the
 *   same system and version, so a signature for one package can't install another.
 * - `bundled`: the bytes its source hands over (a company's private marketplace) must match the listed SHA-256, and
 *   name the same system.
 * - `license`: a paid system an installed extension package carries. Locked without its capability; with it, it
 *   installs by name through the hub's one install of carried systems (`installCarried`: `installSystem` with
 *   `{ carried }`, which checks the capability again), the same install the Browse systems page calls.
 * - `npm` / `git`: nobody packaged or signed it: the page shows how to install it from the command line instead.
 *
 * Where a system belongs: one that works with the computer it runs on (`runsOn: machine` on its listing or in its
 * package's `system.json`: fs, claude) isn't installed by a hub that runs on a server (`FNLOOM_RUNS_ON=server`):
 * the page shows it blocked (`machine`) with the command that runs it on a person's own computer, connected to this hub
 * (`fnloom system run <name> --hub <url>`), and review and install refuse it (409 `RUNS_ON_MACHINE`). A hub on a
 * person's computer installs it like any other. Installing by name (`installSystem`, the CLI) is unchanged: an admin
 * can still put fs beside a server hub on purpose.
 *
 * Nothing installs unseen: `review` checks the package and says what installing it would do, as an install approval
 * card does (what it is and where it came from, what it asks to do, what its contract adds over the one the hub has,
 * the scan of every script in it, and the paired instance it would take over); `install` then takes only the bytes
 * reviewed (their SHA-256) and takes over a paired instance the hub doesn't run only when asked to (`replace`), as
 * `checkedInstall` does for an install card. Every package then goes through the hub's own install
 * (`Packages.installZip`): paths inside the folder, the manifest, the link protocol and every file's hash. Installing
 * over an instance the hub runs upgrades it when the version is newer. Once paired, its contract still waits for an
 * admin's review before it goes live (`lifecycle.ts`).
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  MAIN_INSTANCE, MARKETPLACE_README, MAX_MARKETPLACE_SCREENSHOT, Manifest, dataUrl, instanceLabel, marketplaceDetailsOf, screenshotType, sha256Of, verifyPackage, type ActorId, type ApprovalPreview, type ContentRef, type InstanceName, type InstanceRecord,
  type HubRunsOn, type InstanceMode, type InstanceRef, type MarketplaceDetails, type MarketplaceDetailsRequest, type MarketplaceDetailsView, type MarketplaceInstallRequest, type MarketplaceListingView, type MarketplaceReview, type MarketplaceReviewRequest, type MarketplaceSearchView,
  type MarketplaceScreenshot, type PreviewPart, type QualifiedName, type ScanReport, type SystemName, SystemPackageManifest,
} from '@fnloom/core';
import { pairedInstance } from '../link/install.ts';
import { contractChanges } from '../link/lifecycle.ts';
import { newer } from '../link/packages.ts';
import { PackageError, parseJson, readPackage, unzip, ZipError, type ZipEntry } from '../link/package/index.ts';
import { reviewSummary } from '../link/review-summary.ts';
import { findListing, readCapped, type Marketplace, type MarketplaceSource, type SourcedListing } from './index.ts';
import { scanScripts } from './scan.ts';

/** The largest package the hub downloads from a marketplace: 50 MB. */
export const MAX_MARKETPLACE_DOWNLOAD = 50 * 1024 * 1024;

/** The most redirects a package download follows. */
export const MAX_REDIRECTS = 3;

/** Where a built package keeps its contract (`CONTRACT_FILE` in @fnloom/build). */
const CONTRACT_FILE = 'contract.json';

/** What the installer needs from the hub. */
export interface MarketplaceInstallerDeps {
  readonly marketplace: Marketplace;
  /** Store the zip (the content store), so the hub's installer reads it like an uploaded one. */
  readonly put: (bytes: Uint8Array, mime: string) => Promise<ContentRef>;
  readonly installZip: (input: { zip: ContentRef; instance?: InstanceName; by: ActorId }) => Promise<InstanceRef>;
  /** Install a system an extension package carries, by name (`installSystem` with `{ carried }`); its version. */
  readonly installCarried: (input: { system: SystemName; instance?: InstanceName; by: ActorId }) => Promise<{ name: SystemName; version: string }>;
  /** The version installed as an instance, when it is. */
  readonly installedVersion: (ref: InstanceRef) => Promise<string | undefined>;
  /**
   * The instances of a system the hub runs (with their versions) and whether it runs one or many, for the page's
   * listings. Absent: only its `main` instance is looked at (`installedVersion`).
   */
  readonly installs?: (system: SystemName) => Promise<SystemInstalls>;
  /** An instance's row, for the paired instance an install would take over. None: nothing is taken over. */
  readonly instance?: (ref: InstanceRef) => Promise<InstanceRecord | undefined>;
  /** A system's contract as the hub has it now, for what a package's contract changes. */
  readonly manifest?: (system: SystemName) => Promise<Manifest | undefined>;
  /** The hub's agents, so the review says what a new injection reaches. */
  readonly agents?: () => Promise<QualifiedName[]>;
  readonly log: Logger;
  /** The most a package may unpack to (`FNLOOM_PACKAGE_MAX`). */
  readonly maxUnpacked: number;
  /** The most bytes downloaded for one package. */
  readonly maxDownload?: number;
  /**
   * Where this hub runs (`FNLOOM_RUNS_ON`; `computer` when absent). On a `server`, a listing or package that works with
   * the computer it runs on (`runsOn: machine`) is blocked (`machine`) and refused.
   */
  readonly runsOn?: HubRunsOn;
  /** The hub's public URL (`FNLOOM_PUBLIC_URL`, else `FNLOOM_URL`), for `fnloom system run <name> --hub <url>`. */
  readonly hubUrl?: string;
  /**
   * The files of a system an installed extension package carries, for a paid listing's details: its `system.json`,
   * `contract.json` (built), `marketplace/README.md` and screenshots, by package path. Absent, or undefined for a
   * system no installed extension carries: its details are the installed contract's, when it is installed.
   */
  readonly carriedFile?: (system: SystemName, path: string) => Promise<Uint8Array | undefined>;
}

/** A `system.json`'s bytes as its manifest, when they read as one. */
function manifestOfBytes(bytes: Uint8Array): SystemPackageManifest | undefined {
  return SystemPackageManifest.safeParse(parseJson(bytes)).data;
}

/** How many listings' details are kept, by the SHA-256 of their package. */
const KEPT_DETAILS = 32;

/** The instances of a system the hub runs, and whether it runs one or many (`instances` in its `system.json`). */
export interface SystemInstalls {
  readonly instances: readonly { readonly instance: InstanceName; readonly version: string }[];
  readonly mode?: InstanceMode | undefined;
}

/** The command that runs a system on a person's own computer, connected to this hub. */
export function runCommand(name: string, hubUrl: string): string {
  return `fnloom system run ${name} --hub ${hubUrl}`;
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

/**
 * GET a package, following at most `MAX_REDIRECTS` redirects, each only to an https address (a redirect can't send
 * the download to a plain-http or other-scheme host). The hash and signature checks still decide what installs.
 */
export async function fetchPackage(get: typeof fetch, url: string, signal?: AbortSignal): Promise<Response> {
  let at = url;
  for (let hop = 0; ; hop += 1) {
    const response = await get(at, { ...(signal === undefined ? {} : { signal }), redirect: 'manual' });
    if (response.status < 300 || response.status >= 400 || response.status === 304) return response;
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => undefined);
    if (location === null) throw reject(502, 'DOWNLOAD_FAILED', `the package download answered ${String(response.status)} without saying where`);
    if (hop >= MAX_REDIRECTS) throw reject(502, 'DOWNLOAD_FAILED', `the package download redirected more than ${String(MAX_REDIRECTS)} times`);
    let next: URL;
    try {
      next = new URL(location, at);
    } catch {
      throw reject(502, 'DOWNLOAD_FAILED', 'the package download redirected to an address that doesn’t read');
    }
    if (next.protocol !== 'https:') throw reject(502, 'DOWNLOAD_FAILED', `the package download redirected to ${next.protocol.replace(/:$/, '')}, not https`);
    at = next.toString();
  }
}

/** A checked package: its manifest, its files, its SHA-256 and the zip. */
interface CheckedListing {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly manifest: SystemPackageManifest;
  readonly files: readonly ZipEntry[];
}

/** The scan report, a line each, for the review: built-ins imported, dynamic code, web hosts, the size. */
export function scanLines(scan: ScanReport): string[] {
  const kb = Math.max(1, Math.round(scan.size / 1024));
  return [
    scan.builtins.length === 0 ? 'Imports no Node built-ins.' : `Node built-ins: ${scan.builtins.join(', ')}.`,
    scan.concerns.length === 0 ? 'No dynamic imports or requires, eval or new Function.' : scan.concerns.length === 1 ? '1 line of concern (below).' : `${String(scan.concerns.length)} lines of concern (below).`,
    scan.hosts.length === 0 ? 'Names no web hosts.' : `Web hosts it names: ${scan.hosts.join(', ')}.`,
    `Code: ${String(kb)} KB.`,
  ];
}

/** The Browse systems page's search, review and install. */
export class MarketplaceInstaller {
  readonly #deps: MarketplaceInstallerDeps;

  constructor(deps: MarketplaceInstallerDeps) {
    this.#deps = deps;
  }

  /**
   * The listings for the page: what is installed here (its `main` instance's version, else the first instance's, and
   * how many instances), whether there is a newer version, and what stops it.
   */
  async search(text: string, limit: number, signal?: AbortSignal): Promise<MarketplaceSearchView> {
    const { marketplace } = this.#deps;
    const found = await marketplace.search({ text, limit }, signal);
    const listings: MarketplaceListingView[] = await Promise.all(found.listings.map((listing) => this.#view(listing)));
    return {
      listings, sources: marketplace.sources().map((one) => ({ name: one.name, capability: one.capability })), problems: [...found.problems],
      hub: { runsOn: this.#deps.runsOn ?? 'computer', url: this.#deps.hubUrl ?? '' },
    };
  }

  /** A listing as the page shows it: what is installed here, whether a newer version is listed, and what stops it. */
  async #view(listing: SourcedListing): Promise<MarketplaceListingView> {
    const { marketplace } = this.#deps;
    const here = await this.#installs(listing.name);
    const installed = here.at?.version;
    const version = versionOf(listing);
    const blocked = listing.capability !== undefined && !marketplace.has(listing.capability) ? 'locked' as const
      : listing.install.type === 'npm' || listing.install.type === 'git' ? 'source-only' as const
        : this.#onServer() && listing.runsOn === 'machine' ? 'machine' as const
          : undefined;
    return {
      ...listing,
      ...(here.at === undefined ? {} : { installed: here.at.version, instance: here.at.instance }),
      instances: here.count,
      ...(here.mode === undefined || here.at === undefined ? {} : { instanceMode: here.mode }),
      update: installed !== undefined && version !== undefined && newer(version, installed),
      ...(blocked === undefined ? {} : { blocked }),
    };
  }

  /** Details already read, by the SHA-256 of their package (the newest last). */
  readonly #kept = new Map<string, MarketplaceDetails>();

  /**
   * One listing with its details (`MarketplaceDetailsView`): for a package, read from the package itself once its
   * size, SHA-256 and signature check out (kept by its SHA-256, so the page opens again without a download); for a paid
   * system, from the copy its extension package carries, else the contract installed here. Nothing installs, and a
   * package that can't be read gives the listing with a note rather than failing the page.
   */
  async details(request: MarketplaceDetailsRequest, signal?: AbortSignal): Promise<MarketplaceDetailsView> {
    const source = this.#deps.marketplace.source(request.source);
    if (source === undefined) throw reject(404, 'NO_SOURCE', `there is no marketplace source named ${request.source} on this hub`);
    const listing = await findListing(source, request.name, signal);
    const view = await this.#view(listing);
    const edition = listing.edition === 'enterprise' ? 'fnloom Enterprise' : 'fnloom Pro';
    try {
      switch (listing.install.type) {
        case 'npm':
        case 'git':
          return { listing: view, note: 'Nobody packaged it for the marketplace yet, so its fns and pictures aren\'t known until it is installed.' };
        case 'license': {
          const details = await this.#carriedDetails(listing);
          return details === undefined ? { listing: view, note: `Its details come with the ${edition} package: install that package to read them.` } : { listing: view, details };
        }
        case 'package':
        case 'bundled': {
          const hit = this.#kept.get(listing.install.sha256);
          if (hit !== undefined) return { listing: view, details: hit };
          const checked = await this.#checkedListing(source, listing, signal, false);
          const details = this.#detailsOf(checked.manifest, (path) => checked.files.find((file) => file.path === path)?.bytes);
          this.#kept.set(listing.install.sha256, details);
          if (this.#kept.size > KEPT_DETAILS) this.#kept.delete(this.#kept.keys().next().value ?? '');
          return { listing: view, details };
        }
      }
    } catch (error) {
      this.#deps.log.warn('marketplace.details-failed', { source: source.name, system: listing.name }, error);
      return { listing: view, note: `Couldn't read its package: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** A paid system's details, from the copy an installed extension package carries, else the contract installed here. */
  async #carriedDetails(listing: SourcedListing): Promise<MarketplaceDetails | undefined> {
    const read = this.#deps.carriedFile;
    const system = read === undefined ? undefined : await read(listing.name, 'system.json');
    if (read !== undefined && system !== undefined) {
      const files = new Map<string, Uint8Array>();
      const manifest = manifestOfBytes(system);
      const paths = ['contract.json', 'dist/contract.json', MARKETPLACE_README, ...(manifest?.screenshots ?? []).map((one) => one.path)];
      for (const path of paths) { const bytes = await read(listing.name, path); if (bytes !== undefined) files.set(path, bytes); }
      if (!files.has(CONTRACT_FILE) && files.has(`dist/${CONTRACT_FILE}`)) files.set(CONTRACT_FILE, files.get(`dist/${CONTRACT_FILE}`) ?? new Uint8Array());
      if (manifest !== undefined) return this.#detailsOf(manifest, (path) => files.get(path));
    }
    const installed = await this.#deps.manifest?.(listing.name);
    return installed === undefined ? undefined : marketplaceDetailsOf(installed, { version: installed.version, description: listing.description === '' ? installed.description : listing.description });
  }

  /** The details of a package's files: its contract, README and the screenshots its `system.json` lists. */
  #detailsOf(manifest: SystemPackageManifest, file: (path: string) => Uint8Array | undefined): MarketplaceDetails {
    const contractBytes = file(CONTRACT_FILE);
    const contract = contractBytes === undefined ? undefined : this.#contractOf(contractBytes, manifest.name);
    const readme = file(MARKETPLACE_README) ?? file('README.md');
    const screenshots: MarketplaceScreenshot[] = [];
    for (const shot of manifest.screenshots ?? []) {
      const bytes = file(shot.path);
      const type = screenshotType(shot.path);
      if (bytes === undefined || type === undefined || bytes.byteLength > MAX_MARKETPLACE_SCREENSHOT || !shot.path.startsWith('marketplace/')) continue;
      screenshots.push({ title: shot.title, path: shot.path, src: dataUrl(bytes, type) });
    }
    return marketplaceDetailsOf(contract, {
      version: manifest.version, description: manifest.description, permissions: manifest.permissions,
      ...(readme === undefined ? {} : { readme: new TextDecoder().decode(readme) }), screenshots,
    });
  }

  /** The instance a listing shows installed (`main`, else the first), how many there are, and one or many. */
  async #installs(system: SystemName): Promise<{ readonly at?: { readonly instance: InstanceName; readonly version: string }; readonly count: number; readonly mode?: InstanceMode | undefined }> {
    const lookup = this.#deps.installs;
    if (lookup === undefined) {
      const version = await this.#deps.installedVersion({ system, instance: MAIN_INSTANCE });
      return version === undefined ? { count: 0 } : { at: { instance: MAIN_INSTANCE, version }, count: 1 };
    }
    const { instances, mode } = await lookup(system);
    const sorted = [...instances].sort((a, b) => a.instance.localeCompare(b.instance));
    const at = sorted.find((one) => one.instance === MAIN_INSTANCE) ?? sorted[0];
    return { ...(at === undefined ? {} : { at }), count: sorted.length, mode };
  }

  /** Whether this hub runs on a server, where systems that work with the computer they run on aren't installed. */
  #onServer(): boolean {
    return this.#deps.runsOn === 'server';
  }

  /** Refused on a server hub: a system that works with the computer it runs on, with how to run it on one's own. */
  #refuseMachine(name: string, title: string): never {
    const url = this.#deps.hubUrl ?? '';
    throw reject(409, 'RUNS_ON_MACHINE', `${title} works with the computer it runs on, and this hub runs on a server, so it isn't installed here. Run it on your own computer, connected to this hub: ${runCommand(name, url === '' ? '<this hub\'s URL>' : url)}`);
  }

  /** What installing a listing would do, for the admin to confirm (see the module comment). Installs nothing. */
  async review(request: MarketplaceReviewRequest, signal?: AbortSignal): Promise<MarketplaceReview> {
    const { source, listing } = await this.#listing(request, signal);
    const instance = request.instance ?? MAIN_INSTANCE;
    const ref: InstanceRef = { system: listing.name, instance };
    const label = listing.title ?? listing.name;
    if (listing.install.type === 'license') {
      const version = listing.version ?? '';
      const text = `${listing.description} It comes with your ${listing.edition === 'enterprise' ? 'fnloom Enterprise' : 'fnloom Pro'} license: the hub installs the copy your extension package carries.`;
      return { source: source.name, name: listing.name, instance, version, preview: { title: `Install ${label} ${version}`.trim(), parts: [{ type: 'text', text }], irreversible: false } };
    }
    const checked = await this.#checkedListing(source, listing, signal);
    const { manifest } = checked;
    const installed = await this.#deps.installedVersion(ref);
    if (installed !== undefined && !newer(manifest.version, installed)) {
      throw reject(409, 'ALREADY_INSTALLED', newer(installed, manifest.version)
        ? `${instanceLabel(ref)} already runs ${installed}, newer than ${manifest.version}: downgrades aren't supported (its data may already be past what the older version reads)`
        : `${instanceLabel(ref)} already runs ${installed}; it installs over it only with a newer version`);
    }
    const paired = installed === undefined ? await this.#paired(ref) : undefined;
    const contract = this.#contract(checked.files, manifest.name);
    const before = contract === undefined ? undefined : await this.#deps.manifest?.(manifest.name);
    const summary = contract === undefined ? undefined : reviewSummary(contractChanges(before, contract), (await this.#deps.agents?.()) ?? []);
    const scan = scanScripts(checked.files);
    const title = paired !== undefined ? `Replace ${instanceLabel(ref)} ${paired.version} with ${label} ${manifest.version}`
      : installed !== undefined ? `Upgrade ${label} ${installed} → ${manifest.version}` : `Install ${label} ${manifest.version}`;
    const preview: ApprovalPreview = {
      title,
      parts: this.#parts(listing, checked, contract, scan, paired, ref),
      irreversible: false,
      checks: { scan },
      ...(summary === undefined ? {} : { summary }),
    };
    return {
      source: source.name, name: listing.name, instance, version: manifest.version, sha256: checked.sha256,
      ...(paired === undefined ? {} : { replaces: { version: paired.version, status: paired.status } }), preview,
    };
  }

  /** Install a reviewed listing (as `main` unless named), checked as the module comment says. */
  async install(request: MarketplaceInstallRequest, by: ActorId, signal?: AbortSignal): Promise<{ system: SystemName; instance: InstanceName; version: string }> {
    const { log } = this.#deps;
    const { source, listing } = await this.#listing(request, signal);
    if (listing.install.type === 'license') {
      const carried = await this.#deps.installCarried({ system: listing.name, ...(request.instance === undefined ? {} : { instance: request.instance }), by });
      const instance = request.instance ?? MAIN_INSTANCE;
      log.info('marketplace.installed', { source: source.name, system: carried.name, instance, version: carried.version, by });
      return { system: carried.name, instance, version: carried.version };
    }
    if (request.sha256 === undefined) throw reject(409, 'REVIEW_FIRST', `review ${listing.name} before it installs: the install names the package reviewed`);
    const checked = await this.#checkedListing(source, listing, signal);
    if (checked.sha256 !== request.sha256) {
      throw reject(409, 'LISTING_CHANGED', `${source.name} now lists another package for ${listing.name} than the one reviewed: review it again`);
    }
    const ref: InstanceRef = { system: checked.manifest.name, instance: request.instance ?? MAIN_INSTANCE };
    if (await this.#deps.installedVersion(ref) === undefined) {
      const paired = await this.#paired(ref);
      if (paired !== undefined && request.replace !== true) {
        throw reject(409, 'ALREADY_PAIRED', `${instanceLabel(paired)} is already paired (version ${paired.version}, ${paired.status}). Pick another instance name, or confirm replacing it: the new code takes over its key, config and secrets, connections and who may use it.`);
      }
    }
    const zip = await this.#deps.put(checked.bytes, 'application/zip');
    const installed = await this.#deps.installZip({ zip, ...(request.instance === undefined ? {} : { instance: request.instance }), by });
    log.info('marketplace.installed', { source: source.name, system: installed.system, instance: installed.instance, version: checked.manifest.version, sha256: checked.sha256, by });
    return { system: installed.system, instance: installed.instance, version: checked.manifest.version };
  }

  /** The source and its listing, refused when the listing is locked or nobody packaged it. */
  async #listing(request: MarketplaceReviewRequest, signal?: AbortSignal): Promise<{ source: MarketplaceSource; listing: SourcedListing }> {
    const { marketplace } = this.#deps;
    const source = marketplace.source(request.source);
    if (source === undefined) throw reject(404, 'NO_SOURCE', `there is no marketplace source named ${request.source} on this hub`);
    const listing = await findListing(source, request.name, signal);
    if (listing.capability !== undefined && !marketplace.has(listing.capability)) {
      const edition = listing.edition === 'enterprise' ? 'fnloom Enterprise' : 'fnloom Pro';
      throw reject(403, 'LOCKED', `${listing.title ?? listing.name} comes with ${edition}: enter a license in Settings › License to install it`);
    }
    if (listing.install.type === 'npm' || listing.install.type === 'git') {
      throw reject(422, 'SOURCE_ONLY', `${listing.name} isn't packaged; install it from the command line: ${commandLine(listing) ?? ''}`);
    }
    if (this.#onServer() && listing.runsOn === 'machine') this.#refuseMachine(listing.name, listing.title ?? listing.name);
    return { source, listing };
  }

  /** The paired instance (one the hub doesn't run) an install as `ref` would take over (`pairedInstance`). */
  async #paired(ref: InstanceRef): Promise<InstanceRecord | undefined> {
    const lookup = this.#deps.instance;
    if (lookup === undefined) return undefined;
    const existing = await pairedInstance(ref, lookup);
    return existing?.installed === undefined ? existing : undefined;
  }

  /** The package's bytes, checked against the listing, and its checked contents. */
  async #checkedListing(source: MarketplaceSource, listing: SourcedListing, signal?: AbortSignal, installing = true): Promise<CheckedListing> {
    const bytes = await this.#bytes(source, listing, signal);
    const { manifest, files } = this.#sameSystem(bytes, listing, installing);
    return { bytes, sha256: await sha256Of(bytes), manifest, files };
  }

  /** The contract a built package carries (`contract.json`), when it carries one for this system. */
  #contract(files: readonly ZipEntry[], system: SystemName): Manifest | undefined {
    const file = files.find((one) => one.path === CONTRACT_FILE);
    return file === undefined ? undefined : this.#contractOf(file.bytes, system);
  }

  /** A `contract.json`'s manifest, when it is this system's. */
  #contractOf(bytes: Uint8Array, system: SystemName): Manifest | undefined {
    const raw = parseJson(bytes);
    const parsed = Manifest.safeParse(typeof raw === 'object' && raw !== null && 'manifest' in raw ? raw.manifest : undefined);
    return parsed.success && parsed.data.name === system ? parsed.data : undefined;
  }

  /** The review's words: where it came from, what it asks for, what its contract says, the scan and its lines. */
  #parts(listing: SourcedListing, checked: CheckedListing, contract: Manifest | undefined, scan: ScanReport, paired: InstanceRecord | undefined, ref: InstanceRef): PreviewPart[] {
    const { manifest } = checked;
    const from = listing.install.type === 'package'
      ? `From the ${listing.source} marketplace${listing.publisher === undefined ? '' : `, published by ${listing.publisher}${listing.verifiedPublisher ? ' (verified)' : ''}`}; its SHA-256 and the marketplace's signature checked out.`
      : `Handed over by ${listing.source}; its SHA-256 checked out.`;
    const permissions = Object.entries(manifest.permissions ?? {}).filter(([, on]) => on === true).map(([name]) => (name === 'childProcess' ? 'start other programs' : 'start worker threads'));
    const external = Object.entries(manifest.server.external).map(([name, range]) => `${name}@${range}`);
    const grants = contract?.grants;
    const fns = contract?.fns ?? [];
    const lines = [
      manifest.description === '' ? listing.description : manifest.description, '', from,
      ...(listing.reviewed ? ['Its marketplace reviewed it by hand.'] : []),
      `SHA-256: \`${checked.sha256}\``,
      ...(manifest.instances === 'many' ? ['It runs as many instances.'] : []),
      ...(permissions.length === 0 ? [] : ['', `Asks to: ${permissions.join(', ')}.`]),
      ...(external.length === 0 ? [] : ['', `Installs outside npm packages: ${external.join(', ')}.`]),
      ...(grants?.network === undefined || grants.network.length === 0 ? [] : ['', `Reaches: ${grants.network.join(', ')}.`]),
      ...(grants?.files === undefined ? [] : ['', `Reads and writes files: ${[...grants.files.read, ...grants.files.write].join(', ') || 'its own folders'}.`]),
      ...(contract === undefined ? ['', 'It carries no contract (`contract.json`): what it adds shows when it connects, for review before it goes live.']
        : fns.length === 0 ? [] : ['', 'Fns:', ...fns.slice(0, 40).map((fn) => `- \`${fn.name}\`: ${(fn.description.split('\n')[0] ?? '').slice(0, 160)}`), ...(fns.length > 40 ? [`- and ${String(fns.length - 40)} more`] : [])]),
      '', 'Once installed it pairs and starts; what its contract adds waits for your review on its page before anyone can use it.',
    ];
    return [
      ...(paired === undefined ? [] : [{ type: 'text' as const, text: `**Replaces ${instanceLabel(ref)}** (version ${paired.version}, ${paired.status}, ${paired.host === undefined ? 'not hosted by the hub' : `hosted by ${instanceLabel(paired.host.host)}`}). The new code takes over its key, config and secrets, connections and who may use it.` }]),
      { type: 'text', text: lines.join('\n') },
      { type: 'text', text: ['Scan of its code (a report, not a guarantee):', ...scanLines(scan).map((line) => `- ${line}`)].join('\n') },
      ...scan.concerns.map((concern) => ({ type: 'code' as const, language: 'js', code: `${concern.code}  // ${concern.detail}`, title: `Line ${String(concern.line)}` })),
    ];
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
        const response = await fetchPackage(get, install.url, signal);
        if (!response.ok) throw reject(502, 'DOWNLOAD_FAILED', `the package download answered ${String(response.status)}`);
        const bytes = await readCapped(response, install.size, (size) => reject(422, 'PACKAGE_TOO_BIG', `the package is ${size === undefined ? 'over' : String(size)} bytes, more than the ${String(install.size)} listed`));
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
        throw reject(409, 'CARRIED', `${listing.name} comes with an extension package: install it by name`);
    }
  }

  /** The package's `system.json` must name the listed system and version; its manifest and files are returned. */
  #sameSystem(bytes: Uint8Array, listing: SourcedListing, installing = true): { manifest: SystemPackageManifest; files: readonly ZipEntry[] } {
    let checked;
    try {
      checked = readPackage(unzip(bytes, this.#deps.maxUnpacked));
    } catch (error) {
      if (error instanceof PackageError || error instanceof ZipError) throw reject(422, 'BAD_PACKAGE', `the package was refused: ${error.message}`);
      throw error;
    }
    const { manifest } = checked;
    const version = versionOf(listing);
    if (manifest.name !== listing.name || (version !== undefined && manifest.version !== version)) {
      throw reject(422, 'BAD_PACKAGE', `the package is ${manifest.name} ${manifest.version}, not the ${listing.name} ${version ?? ''} listed`);
    }
    // the package's own word counts too: a listing that leaves runsOn out doesn't install a machine system on a server
    if (installing && this.#onServer() && manifest.runsOn === 'machine') this.#refuseMachine(manifest.name, manifest.title ?? listing.title ?? manifest.name);
    return checked;
  }
}
