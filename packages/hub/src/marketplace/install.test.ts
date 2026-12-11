/**
 * Browse systems: what the page lists (locked, command-line only, installed, update) and the checks an install makes
 * before the hub's own: a malicious marketplace or mirror (a bad signature, a tampered or swapped package, path
 * traversal inside a signed archive, an oversized or lying download) never reaches the installer.
 */
import { InstanceName, MAIN_INSTANCE, SystemName, signPackage, sha256Of, type CapabilityName, type ContentRef, InstanceRecord, type Manifest, type MarketplaceInstallRequest, type MarketplaceListingInput, type HubRunsOn, type SystemPackageManifest } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ActorId, FnDecl } from '@fnloom/core';
import { testManifest } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { systemJson } from '../link/rig.ts';
import { sealPackage, zip, type ZipEntry } from '../link/package/index.ts';
import { MAX_FEED_ANSWER, Marketplace, publicMarketplaceSource, type MarketplaceSource } from './index.ts';
import { MAX_MARKETPLACE_DOWNLOAD, MAX_REDIRECTS, MarketplaceInstaller, type SystemInstalls } from './install.ts';

const ADMIN = ActorId.parse('act_admin');
const text = (s: string) => new TextEncoder().encode(s);
const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

async function keyPair(): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return { privateKey: pair.privateKey, publicKey: base64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))) };
}

/** A sealed package of `name` at `version`. */
function packageOf(name: string, version: string, files: ZipEntry[] = [{ path: 'server/main.js', bytes: text(`// ${version}`) }], extra: Partial<SystemPackageManifest> = {}): Uint8Array {
  return zip(sealPackage(systemJson(name, version, { server: { entry: 'server/main.js', external: {} }, ...extra }), files));
}

/** A package listing for bytes, signed with a key (as the marketplace signs, or as an attacker does with another key). */
async function listed(name: string, version: string, bytes: Uint8Array, key: CryptoKey, extra: Partial<MarketplaceListingInput> = {}): Promise<MarketplaceListingInput> {
  const sha256 = await sha256Of(bytes);
  const signature = await signPackage({ name, version, sha256, size: bytes.byteLength }, key);
  return { name: SystemName.parse(name), description: `The ${name} system.`, version, install: { type: 'package', version, url: `https://market.example/p/${name}-${version}.zip`, sha256, size: bytes.byteLength, signature }, ...extra };
}

interface Served { readonly status?: number; readonly body: Uint8Array; readonly headers?: Record<string, string> }

/** The public source over a fake marketplace: the feed answers `listings`, package URLs answer `served`. */
function publicOver(listings: unknown[], served: Map<string, Served>, keys: string[]): MarketplaceSource {
  const fake: typeof fetch = (input) => {
    const url = String(input instanceof Request ? input.url : input);
    const one = /^https:\/\/market\.example\/hub\/v1\/systems\/([^/?]+)$/.exec(url);
    if (one !== null) {
      const system = listings.find((listing) => typeof listing === 'object' && listing !== null && 'name' in listing && listing.name === decodeURIComponent(one[1] ?? ''));
      return Promise.resolve(system === undefined ? new Response('none', { status: 404 }) : Response.json({ system, versions: [] }));
    }
    if (url.startsWith('https://market.example/hub/v1/systems')) return Promise.resolve(Response.json({ systems: listings }));
    const file = served.get(url);
    if (file === undefined) return Promise.resolve(new Response('missing', { status: 404 }));
    return Promise.resolve(new Response(file.body.byteLength === 0 ? null : new Uint8Array(file.body), { status: file.status ?? 200, ...(file.headers === undefined ? {} : { headers: file.headers }) }));
  };
  return publicMarketplaceSource({ url: 'https://market.example/hub/v1', keys, fetch: fake, ttl: 0 });
}

/** Review a listing, then install the package reviewed, as the page does. */
async function reviewed(installer: MarketplaceInstaller, request: MarketplaceInstallRequest): Promise<{ system: string; instance: string; version: string }> {
  const review = await installer.review(request);
  return await installer.install({ ...request, ...(review.sha256 === undefined ? {} : { sha256: review.sha256 }) }, ADMIN);
}

interface Rig {
  installer: MarketplaceInstaller;
  installs: Array<{ zip: ContentRef; instance?: string }>;
  /** The carried systems installed by name. */
  carried: Array<{ system: string; instance?: string }>;
  stored: Uint8Array[];
}

function rigOf(sources: MarketplaceSource[], options: { capabilities?: CapabilityName[]; installed?: Record<string, string>; paired?: Record<string, InstanceRecord>; manifests?: Record<string, Manifest>; runsOn?: HubRunsOn; installs?: Record<string, SystemInstalls> } = {}): Rig {
  const on = new Set<CapabilityName>(['marketplace.public', 'marketplace.private', ...(options.capabilities ?? [])]);
  const marketplace = new Marketplace(sources, (name) => on.has(name));
  const installs: Rig['installs'] = [];
  const stored: Uint8Array[] = [];
  const carried: Rig['carried'] = [];
  const installer = new MarketplaceInstaller({
    marketplace, log: memoryLog().log, maxUnpacked: 10_000_000,
    ...(options.runsOn === undefined ? {} : { runsOn: options.runsOn, hubUrl: 'https://hub.example' }),
    put: (bytes, mime) => { stored.push(bytes); return Promise.resolve({ hash: String(stored.length).padStart(64, '0'), size: bytes.byteLength, mime }); },
    installZip: (input) => { installs.push(input); return Promise.resolve({ system: SystemName.parse(stored.length > 0 ? 'notes' : 'none'), instance: input.instance ?? MAIN_INSTANCE }); },
    installCarried: (input) => { carried.push({ system: input.system, ...(input.instance === undefined ? {} : { instance: input.instance }) }); return Promise.resolve({ name: input.system, version: '1.0.0' }); },
    installedVersion: (ref) => Promise.resolve(options.installs?.[ref.system]?.instances.find((one) => one.instance === ref.instance)?.version ?? options.installed?.[ref.system]),
    ...(options.installs === undefined ? {} : { installs: (system: SystemName) => Promise.resolve(options.installs?.[system] ?? { instances: [] }) }),
    instance: (ref) => Promise.resolve(options.paired?.[`${ref.system}/${ref.instance}`]),
    manifest: (name) => Promise.resolve(options.manifests?.[name]),
    agents: () => Promise.resolve([]),
  });
  return { installer, installs, carried, stored };
}

describe('the Browse systems page', () => {
  it('lists every source, marks a paid system locked, one nobody packaged command-line only, and what is installed', async () => {
    const market = await keyPair();
    const notes = packageOf('notes', '1.1.0');
    const listings: unknown[] = [
      await listed('notes', '1.1.0', notes, market.privateKey, { verifiedPublisher: true, downloads: 12 }),
      { name: SystemName.parse('google-drive'), description: 'Files in Google Drive.', capability: 'context.sources', edition: 'pro', install: { type: 'license', edition: 'pro' } },
      { name: SystemName.parse('crm'), description: 'A CRM.', install: { type: 'npm', spec: '@acme/fnloom-crm@2.0.0' } },
      { name: 'Not A Name', description: 'skipped', install: { type: 'npm', spec: 'x' } },
      { name: 'later', description: 'A kind this hub does not know.', install: { type: 'oci', ref: 'x' } },
    ];
    const { installer } = rigOf([publicOver(listings, new Map(), [market.publicKey])], { installed: { notes: '1.0.0' } });
    const view = await installer.search('', 50);
    expect(view.problems).toEqual([]);
    expect(view.sources).toEqual([{ name: 'public', capability: 'marketplace.public' }]);
    expect(view.listings.map((one) => [one.name, one.blocked, one.installed, one.update])).toEqual([
      ['notes', undefined, '1.0.0', true],
      ['google-drive', 'locked', undefined, false],
      ['crm', 'source-only', undefined, false],
    ]);
    expect(view.listings[0]).toMatchObject({ source: 'public', verifiedPublisher: true, downloads: 12 });
  });

  it('says which instance is installed (main, else the first), how many, and one or many', async () => {
    const market = await keyPair();
    const listings: unknown[] = [
      await listed('notes', '1.1.0', packageOf('notes', '1.1.0'), market.privateKey),
      await listed('web', '0.3.0', packageOf('web', '0.3.0'), market.privateKey),
      await listed('crm', '2.0.0', packageOf('crm', '2.0.0'), market.privateKey),
      await listed('todo', '1.0.0', packageOf('todo', '1.0.0'), market.privateKey),
    ];
    const instance = (name: string) => InstanceName.parse(name);
    const { installer } = rigOf([publicOver(listings, new Map(), [market.publicKey])], {
      installs: {
        notes: { instances: [{ instance: instance('work'), version: '1.0.0' }, { instance: instance('home'), version: '1.0.0' }], mode: 'many' },
        web: { instances: [{ instance: instance('zz'), version: '0.2.0' }, { instance: MAIN_INSTANCE, version: '0.3.0' }], mode: 'many' },
        crm: { instances: [{ instance: MAIN_INSTANCE, version: '2.1.0-beta.1' }], mode: 'one' },
      },
    });
    const view = await installer.search('', 50);
    expect(view.listings.map((one) => [one.name, one.installed, one.instance, one.instances, one.instanceMode, one.update])).toEqual([
      ['notes', '1.0.0', 'home', 2, 'many', true],
      ['web', '0.3.0', 'main', 2, 'many', false],
      // 2.1.0-beta.1 is newer than the 2.0.0 listed: no update (the page offers a downgrade it refuses)
      ['crm', '2.1.0-beta.1', 'main', 1, 'one', false],
      ['todo', undefined, undefined, 0, undefined, false],
    ]);
  });

  it("refuses to review a downgrade, saying downgrades aren't supported", async () => {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0');
    const served = new Map<string, Served>([['https://market.example/p/notes-1.0.0.zip', { body: bytes }]]);
    const { installer } = rigOf([publicOver([await listed('notes', '1.0.0', bytes, market.privateKey)], served, [market.publicKey])], { installed: { notes: '1.1.0' } });
    const refused = installer.review({ source: 'public', name: SystemName.parse('notes') });
    await expect(refused).rejects.toMatchObject({ code: 'ALREADY_INSTALLED' });
    await expect(refused).rejects.toThrow("downgrades aren't supported");
  });

  it('searches and installs only from an exclusive source while one is on', async () => {
    let only = true;
    const company: MarketplaceSource = { name: 'company', capability: 'marketplace.private', exclusive: () => only, search: () => Promise.resolve([]) };
    const { installer } = rigOf([publicOver([], new Map(), []), company]);
    expect((await installer.search('', 10)).sources.map((one) => one.name)).toEqual(['company']);
    await expect(installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ code: 'NO_SOURCE' });
    only = false;
    expect((await installer.search('', 10)).sources.map((one) => one.name)).toEqual(['public', 'company']);
  });

  it('says which source failed and still lists the others', async () => {
    const broken: MarketplaceSource = { name: 'company', capability: 'marketplace.private', search: () => Promise.reject(new Error('offline')) };
    const { installer } = rigOf([publicOver([], new Map(), []), broken]);
    expect((await installer.search('x', 10)).problems).toEqual([{ source: 'company', problem: 'offline' }]);
  });
});

describe('a system that works with the computer it runs on', () => {
  async function machineRig(runsOn: HubRunsOn | undefined, listingSays: 'machine' | undefined, packageSays: 'machine' | undefined = listingSays) {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0', undefined, packageSays === undefined ? {} : { runsOn: packageSays });
    const listing = await listed('notes', '1.0.0', bytes, market.privateKey, listingSays === undefined ? {} : { runsOn: listingSays });
    return rigOf([publicOver([listing], new Map([['https://market.example/p/notes-1.0.0.zip', { body: bytes }]]), [market.publicKey])], runsOn === undefined ? {} : { runsOn });
  }

  it('is blocked on a hub that runs on a server, which says where it runs and its URL', async () => {
    const { installer } = await machineRig('server', 'machine');
    const view = await installer.search('', 10);
    expect(view.hub).toEqual({ runsOn: 'server', url: 'https://hub.example' });
    expect(view.listings.map((one) => [one.name, one.runsOn, one.blocked])).toEqual([['notes', 'machine', 'machine']]);
  });

  it('is refused for review and install on a server hub, with the command that runs it on your own computer', async () => {
    const rig = await machineRig('server', 'machine');
    const message: unknown = expect.stringContaining('fnloom system run notes --hub https://hub.example');
    const refusal = { status: 409, code: 'RUNS_ON_MACHINE', message };
    await expect(rig.installer.review({ source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject(refusal);
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('notes'), sha256: 'a'.repeat(64) }, ADMIN)).rejects.toMatchObject(refusal);
    expect(rig.installs).toEqual([]);
  });

  it('is refused on a server hub when only its package says so', async () => {
    const rig = await machineRig('server', undefined, 'machine');
    expect((await rig.installer.search('', 10)).listings[0]?.blocked).toBeUndefined();
    await expect(rig.installer.review({ source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ status: 409, code: 'RUNS_ON_MACHINE' });
    expect(rig.installs).toEqual([]);
  });

  it('installs like any other on a hub that runs on a computer, the default', async () => {
    for (const runsOn of ['computer', undefined] as const) {
      const rig = await machineRig(runsOn, 'machine');
      const view = await rig.installer.search('', 10);
      expect(view.hub?.runsOn).toBe('computer');
      expect(view.listings[0]?.blocked).toBeUndefined();
      await expect(reviewed(rig.installer, { source: 'public', name: SystemName.parse('notes') })).resolves.toEqual({ system: 'notes', instance: 'main', version: '1.0.0' });
      expect(rig.installs).toHaveLength(1);
    }
  });

  it('installs a system that runs anywhere on a server hub', async () => {
    const rig = await machineRig('server', undefined);
    expect((await rig.installer.search('', 10)).listings[0]).toMatchObject({ runsOn: 'anywhere' });
    await expect(reviewed(rig.installer, { source: 'public', name: SystemName.parse('notes') })).resolves.toMatchObject({ system: 'notes' });
  });
});

describe('installing from the marketplace', () => {
  it('installs a package whose size, SHA-256 and signature check out', async () => {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0');
    const listing = await listed('notes', '1.0.0', bytes, market.privateKey);
    const rig = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes }]]), [market.publicKey])]);
    await expect(reviewed(rig.installer, { source: 'public', name: SystemName.parse('notes') })).resolves.toEqual({ system: 'notes', instance: 'main', version: '1.0.0' });
    expect(rig.stored).toHaveLength(1);
    expect(await sha256Of(rig.stored.at(0) ?? new Uint8Array())).toBe(await sha256Of(bytes));
    expect(rig.installs).toHaveLength(1);
  });

  it('refuses a package signed by a key it does not trust', async () => {
    const market = await keyPair();
    const attacker = await keyPair();
    const bytes = packageOf('notes', '1.0.0');
    const listing = await listed('notes', '1.0.0', bytes, attacker.privateKey);
    const rig = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes }]]), [market.publicKey])]);
    await expect(reviewed(rig.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ status: 422, code: 'BAD_SIGNATURE' });
    expect(rig.installs).toEqual([]);
  });

  it('refuses a signature made for other bytes, a tampered package and a swapped one', async () => {
    const market = await keyPair();
    const good = packageOf('notes', '1.0.0');
    const listing = await listed('notes', '1.0.0', good, market.privateKey);
    // the mirror serves other bytes of the same size: the SHA-256 doesn't match
    const tampered = new Uint8Array(good);
    tampered[tampered.length - 30] = (tampered[tampered.length - 30] ?? 0) ^ 0xff;
    const rig = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: tampered }]]), [market.publicKey])]);
    await expect(reviewed(rig.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ status: 422, code: 'BAD_PACKAGE' });
    // the listing's hash is changed to the tampered bytes', but the signature was over the good ones
    const relisted = { ...listing, install: { ...listing.install, sha256: await sha256Of(tampered) } };
    const again = rigOf([publicOver([relisted], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: tampered }]]), [market.publicKey])]);
    await expect(reviewed(again.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    // a genuinely signed package of another system, listed under this name
    const other = packageOf('other', '1.0.0');
    const swapped = await listed('notes', '1.0.0', other, market.privateKey);
    const third = rigOf([publicOver([swapped], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: other }]]), [market.publicKey])]);
    await expect(reviewed(third.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toThrow(/is other 1\.0\.0/);
    expect([...rig.installs, ...again.installs, ...third.installs]).toEqual([]);
  });

  it('refuses path traversal inside a signed archive before the installer sees it', async () => {
    const market = await keyPair();
    const manifest = systemJson('notes', '1.0.0', { server: { entry: 'server/main.js', external: {} } });
    for (const path of ['../escape.js', 'server/../../escape.js', '/etc/passwd', 'C:/Windows/evil.js', 'server\\..\\evil.js']) {
      const evil = zip([
        { path: 'system.json', bytes: text(JSON.stringify({ ...manifest, files: { 'server/main.js': '0'.repeat(64), [path]: '0'.repeat(64) } })) },
        { path: 'server/main.js', bytes: text('//') },
        { path, bytes: text('evil') },
      ]);
      const listing = await listed('notes', '1.0.0', evil, market.privateKey);
      const rig = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: evil }]]), [market.publicKey])]);
      await expect(reviewed(rig.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ status: 422, code: 'BAD_PACKAGE' });
      expect(rig.installs).toEqual([]);
    }
  });

  it('refuses an oversized package, and a download longer than listed or than its own length says', async () => {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0');
    const listing = await listed('notes', '1.0.0', bytes, market.privateKey);
    // listed over the most this hub downloads: refused before asking for it
    const huge = { ...listing, install: { ...listing.install, size: MAX_MARKETPLACE_DOWNLOAD + 1 } };
    const first = rigOf([publicOver([huge], new Map(), [market.publicKey])]);
    await expect(reviewed(first.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ code: 'PACKAGE_TOO_BIG' });
    // a server that sends more than the listed size: cut off at the size
    const longer = new Uint8Array(bytes.byteLength + 4096);
    longer.set(bytes);
    const second = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: longer }]]), [market.publicKey])]);
    await expect(reviewed(second.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ code: 'PACKAGE_TOO_BIG' });
    // a server whose content-length says more than listed: refused before reading
    const third = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes, headers: { 'content-length': String(10 * 1024 * 1024) } }]]), [market.publicKey])]);
    await expect(reviewed(third.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ code: 'PACKAGE_TOO_BIG' });
    // shorter than listed
    const fourth = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes.slice(0, 100) }]]), [market.publicKey])]);
    await expect(reviewed(fourth.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ code: 'BAD_PACKAGE' });
    expect([...first.installs, ...second.installs, ...third.installs, ...fourth.installs]).toEqual([]);
  });

  it('installs nothing from a source it has no key for, nor a listing nobody packaged', async () => {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0');
    const listing = await listed('notes', '1.0.0', bytes, market.privateKey);
    const npm = { name: SystemName.parse('crm'), description: 'A CRM.', install: { type: 'npm', spec: '@acme/fnloom-crm' } };
    const rig = rigOf([publicOver([listing, npm], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes }]]), [])]);
    // only fnloom.com's own key: a package another key signed is refused
    await expect(reviewed(rig.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    // a source with no key at all installs nothing
    const keyless = rigOf([{ ...publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes }]]), []), keys: [] }]);
    await expect(reviewed(keyless.installer, { source: 'public', name: SystemName.parse('notes') })).rejects.toMatchObject({ code: 'NO_SIGNING_KEY' });
    expect(keyless.installs).toEqual([]);
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('crm') }, ADMIN)).rejects.toThrow('fnloom system install @acme/fnloom-crm');
    await expect(reviewed(rig.installer, { source: 'company', name: SystemName.parse('notes') })).rejects.toMatchObject({ status: 404, code: 'NO_SOURCE' });
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('missing') }, ADMIN)).rejects.toMatchObject({ status: 404, code: 'NOT_LISTED' });
    expect(rig.installs).toEqual([]);
  });
});

/** A company's private marketplace, handing over the bytes of its `bundled` listings itself. */
async function company(bytes: Uint8Array, sha256?: string): Promise<MarketplaceSource> {
  const hash = sha256 ?? await sha256Of(bytes);
  return {
    name: 'company', capability: 'marketplace.private',
    search: () => Promise.resolve([{ name: SystemName.parse('notes'), description: 'Notes.', install: { type: 'bundled', version: '1.0.0', sha256: hash } }]),
    bundled: () => Promise.resolve(bytes),
  };
}

describe('paid systems', () => {
  const paid: MarketplaceListingInput = {
    name: SystemName.parse('github'), title: 'GitHub', description: 'Repositories as context.', capability: 'context.sources-company', edition: 'enterprise',
    install: { type: 'license', edition: 'enterprise' },
  };

  it('are locked without the capability', async () => {
    const rig = rigOf([publicOver([paid], new Map(), [])]);
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('github') }, ADMIN)).rejects.toMatchObject({ status: 403, code: 'LOCKED' });
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('github') }, ADMIN)).rejects.toThrow('fnloom Enterprise');
    expect(rig.carried).toEqual([]);
    expect(rig.installs).toEqual([]);
  });

  it('install by name through the install of carried systems once the capability is on, never as a downloaded package', async () => {
    const rig = rigOf([publicOver([paid], new Map(), [])], { capabilities: ['context.sources-company'] });
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('github') }, ADMIN)).resolves.toEqual({ system: 'github', instance: MAIN_INSTANCE, version: '1.0.0' });
    expect(rig.carried).toEqual([{ system: 'github' }]);
    expect(rig.installs).toEqual([]);
  });
});

describe('bundled packages', () => {
  it('install from the source that hands them over, and are refused when they do not match their listed SHA-256', async () => {
    const bytes = packageOf('notes', '1.0.0');
    const good = rigOf([await company(bytes)]);
    await expect(reviewed(good.installer, { source: 'company', name: SystemName.parse('notes') })).resolves.toMatchObject({ version: '1.0.0' });
    expect(good.installs).toHaveLength(1);
    const bad = rigOf([await company(bytes, 'f'.repeat(64))]);
    await expect(reviewed(bad.installer, { source: 'company', name: SystemName.parse('notes') })).rejects.toMatchObject({ code: 'BAD_PACKAGE' });
    expect(bad.installs).toEqual([]);
  });
});

describe('the review before an install', () => {
  const fnOf = (name: string) => FnDecl.parse({
    name, description: `The ${name} fn.`, kind: 'native', args: { name: 'any' }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
    operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: [],
  });
  const contract = testManifest(SystemName.parse('notes'), { version: '1.0.0', fns: [fnOf('add_note'), fnOf('delete_note')], grants: { hub: [], network: ['api.notes.example'] } });
  const files: ZipEntry[] = [
    { path: 'server/main.js', bytes: text("import { exec } from 'node:child_process';\nconst m = 'x';\nawait import(m);\nfetch('https://api.notes.example/v1');") },
    { path: 'client/index.js', bytes: text("export const x = 1;\neval('1+1');") },
    { path: 'contract.json', bytes: text(JSON.stringify({ manifest: contract, hash: 'h' })) },
  ];

  async function oneListing(extra: Partial<MarketplaceListingInput> = {}) {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0', files);
    const listing = await listed('notes', '1.0.0', bytes, market.privateKey, { publisher: 'acme', verifiedPublisher: true, ...extra });
    return { bytes, source: publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes }]]), [market.publicKey]) };
  }

  it('says what it is, what its contract adds, what it asks for, and the scan of every script, and installs nothing', async () => {
    const { bytes, source } = await oneListing();
    const rig = rigOf([source]);
    const review = await rig.installer.review({ source: 'public', name: SystemName.parse('notes') });
    expect(review).toMatchObject({ source: 'public', name: 'notes', instance: 'main', version: '1.0.0', sha256: await sha256Of(bytes) });
    expect(review.preview.title).toBe('Install notes 1.0.0');
    expect(review.preview.summary?.line).toContain('+2 fns');
    const words = review.preview.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
    expect(words).toContain('published by acme (verified)');
    expect(words).toContain('`add_note`: The add_note fn.');
    expect(words).toContain('Reaches: api.notes.example.');
    expect(words).toContain('Node built-ins: child_process.');
    const scan = review.preview.checks?.scan;
    expect(scan?.concerns.map((one) => [one.kind, one.detail])).toEqual(expect.arrayContaining([
      ['builtin', 'server/main.js: child_process'], ['dynamic-import', 'server/main.js: import() of a computed name'], ['eval', 'client/index.js: eval()'],
    ]));
    expect(scan?.hosts).toEqual(['api.notes.example']);
    expect(rig.installs).toEqual([]);
    expect(rig.stored).toEqual([]);
  });

  it('installs only the package reviewed', async () => {
    const { source } = await oneListing();
    const rig = rigOf([source]);
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ status: 409, code: 'REVIEW_FIRST' });
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('notes'), sha256: 'a'.repeat(64) }, ADMIN)).rejects.toMatchObject({ status: 409, code: 'LISTING_CHANGED' });
    expect(rig.installs).toEqual([]);
    await expect(reviewed(rig.installer, { source: 'public', name: SystemName.parse('notes') })).resolves.toMatchObject({ version: '1.0.0' });
    expect(rig.installs).toHaveLength(1);
  });

  it('says which paired instance it would take over, and takes it over only when asked to replace it', async () => {
    const { source } = await oneListing();
    const paired = InstanceRecord.parse({
      system: SystemName.parse('notes'), instance: MAIN_INSTANCE, description: 'On a laptop.', status: 'connected', keyFingerprint: 'f', publicKey: 'k', version: '0.9.0', manifestHash: 'm',
    });
    const rig = rigOf([source], { paired: { 'notes/main': paired } });
    const review = await rig.installer.review({ source: 'public', name: SystemName.parse('notes') });
    expect(review.replaces).toEqual({ version: '0.9.0', status: 'connected' });
    expect(review.preview.title).toBe('Replace notes@main 0.9.0 with notes 1.0.0');
    const first = review.preview.parts[0];
    expect(first?.type === 'text' ? first.text : '').toContain('**Replaces notes@main**');
    const request = { source: 'public', name: SystemName.parse('notes'), ...(review.sha256 === undefined ? {} : { sha256: review.sha256 }) };
    await expect(rig.installer.install(request, ADMIN)).rejects.toMatchObject({ status: 409, code: 'ALREADY_PAIRED' });
    expect(rig.installs).toEqual([]);
    await expect(rig.installer.install({ ...request, replace: true }, ADMIN)).resolves.toMatchObject({ version: '1.0.0' });
    expect(rig.installs).toHaveLength(1);
    // a removed instance is free to take
    const free = rigOf([source], { paired: { 'notes/main': { ...paired, status: 'removed' } } });
    expect((await free.installer.review({ source: 'public', name: SystemName.parse('notes') })).replaces).toBeUndefined();
  });

  it('finds the listing by its exact name, however many others match the words', async () => {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0');
    const notes = await listed('notes', '1.0.0', bytes, market.privateKey);
    const others = Array.from({ length: 120 }, (_, n) => ({ name: SystemName.parse(`notes-${String(n)}`), description: 'Notes too.', install: { type: 'npm', spec: `notes-${String(n)}` } }));
    const rig = rigOf([publicOver([...others, notes], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes }]]), [market.publicKey])]);
    await expect(reviewed(rig.installer, { source: 'public', name: SystemName.parse('notes') })).resolves.toMatchObject({ system: 'notes', version: '1.0.0' });
  });
});

describe('package downloads', () => {
  async function redirecting(hops: Array<[string, Served]>) {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0');
    const listing = await listed('notes', '1.0.0', bytes, market.privateKey);
    const served = new Map<string, Served>(hops.map(([url, one]) => [url, one.body.byteLength === 0 && one.status === undefined ? { body: bytes } : one]));
    return rigOf([publicOver([listing], served, [market.publicKey])]);
  }
  const to = (location: string): Served => ({ status: 302, body: new Uint8Array(), headers: { location } });
  const start = 'https://market.example/p/notes-1.0.0.zip';

  it('follow a few redirects, and only to https', async () => {
    const ok = await redirecting([[start, to('https://cdn.example/a.zip')], ['https://cdn.example/a.zip', { body: new Uint8Array() }]]);
    await expect(reviewed(ok.installer, { source: 'public', name: SystemName.parse('notes') })).resolves.toMatchObject({ version: '1.0.0' });
    const plain = await redirecting([[start, to('http://cdn.example/a.zip')], ['http://cdn.example/a.zip', { body: new Uint8Array() }]]);
    await expect(plain.installer.review({ source: 'public', name: SystemName.parse('notes') })).rejects.toThrow(/redirected to http, not https/);
    const chain: Array<[string, Served]> = Array.from({ length: MAX_REDIRECTS + 1 }, (_, n) => [n === 0 ? start : `https://cdn.example/${String(n)}`, to(`https://cdn.example/${String(n + 1)}`)]);
    const long = await redirecting(chain);
    await expect(long.installer.review({ source: 'public', name: SystemName.parse('notes') })).rejects.toThrow(/more than 3 times/);
    expect([...plain.installs, ...long.installs]).toEqual([]);
  });
});

describe('the public feed', () => {
  it('is read only up to its size cap', async () => {
    const huge = 'x'.repeat(MAX_FEED_ANSWER + 10);
    const fake: typeof fetch = () => Promise.resolve(new Response(`{"systems":[],"pad":"${huge}"}`));
    const rig = rigOf([publicMarketplaceSource({ url: 'https://market.example/hub/v1', fetch: fake, ttl: 0 })]);
    const { problems } = await rig.installer.search('', 10);
    expect(problems.map((one) => one.source)).toEqual(['public']);
    expect(problems[0]?.problem).toContain('more than');
  });
});

describe('a listing\'s details', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const fnOf = (name: string, extra: Record<string, unknown> = {}) => FnDecl.parse({
    name, description: `The ${name} fn.\n\nMore words.`, kind: 'native', args: { name: 'any' }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
    operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: [], ...extra,
  });
  const contract = testManifest(SystemName.parse('notes'), {
    version: '1.0.0',
    fns: [fnOf('find_notes', { tags: ['read'], group: 'notes' }), fnOf('send_note', { tags: ['sends'], group: 'notes', approval: { preview: true, remember: false } }), fnOf('forget', { effects: { mode: 'delete' } })],
    groups: [{ name: 'notes', title: 'Notes', description: 'Find and send notes.' }],
    connect: { title: 'Notes', description: 'Sign in.', how: { flow: 'provider', provider: 'google', scopes: ['https://www.googleapis.com/auth/drive.readonly'], fnloomScopes: ['https://www.googleapis.com/auth/drive.file'] }, settings: { name: 'obj', props: {} }, fns: { send_note: { on: true, ask: true } } },
  });
  const files: ZipEntry[] = [
    { path: 'server/main.js', bytes: text('// notes') },
    { path: 'contract.json', bytes: text(JSON.stringify({ manifest: contract, hash: 'h' })) },
    { path: 'marketplace/README.md', bytes: text('# Notes\n\nKeep notes.') },
    { path: 'marketplace/config-desktop-light.png', bytes: PNG },
  ];

  it('reads them from the checked package: fns by group with what each does, the sign-in in words, the README and screenshots', async () => {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0', files, { screenshots: [{ path: 'marketplace/config-desktop-light.png', title: 'Config page' }, { path: 'marketplace/missing.png', title: 'Gone' }] });
    const listing = await listed('notes', '1.0.0', bytes, market.privateKey, { publisher: 'acme' });
    let downloads = 0;
    const served = new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes }]]);
    const source = publicOver([listing], served, [market.publicKey]);
    const counting: MarketplaceSource = { ...source, fetch: (input, init) => { downloads++; return (source.fetch ?? fetch)(input, init); } };
    const rig = rigOf([counting], { runsOn: 'server' });
    const view = await rig.installer.details({ source: 'public', name: 'notes' });
    expect(view.listing).toMatchObject({ name: 'notes', publisher: 'acme' });
    const details = view.details;
    expect(details?.readme).toBe('# Notes\n\nKeep notes.');
    expect(details?.screenshots).toEqual([{ title: 'Config page', path: 'marketplace/config-desktop-light.png', src: `data:image/png;base64,${Buffer.from(PNG).toString('base64')}` }]);
    expect(details?.groups.map((group) => [group.title, group.fns.map((fn) => [fn.name, fn.mode, fn.sends, fn.asks, fn.asPerson])])).toEqual([
      ['Notes', [['find_notes', 'read', false, undefined, false], ['send_note', 'write', true, 'person', true]]],
      ['Other fns', [['forget', 'delete', false, undefined, false]]],
    ]);
    expect(details?.groups[0]?.fns[0]?.description).toBe('The find_notes fn.');
    expect(details?.signIns).toEqual([{
      provider: 'google', label: 'Google', what: 'Notes', ownAppOnly: false, tokenPaste: false,
      scopes: [{ scope: 'https://www.googleapis.com/auth/drive.readonly', words: 'See and download all your Google Drive files' }],
      connectScopes: [{ scope: 'https://www.googleapis.com/auth/drive.file', words: 'See and change only the Drive files you pick or it makes' }],
    }]);
    // kept by the package's SHA-256: the page opens again without a download; nothing installs
    await rig.installer.details({ source: 'public', name: 'notes' });
    expect(downloads).toBe(1);
    expect(rig.installs).toEqual([]);
  });

  it('answers a listing nobody packaged, and a package that fails its checks, with a note', async () => {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0', files);
    const listing = await listed('notes', '1.0.0', bytes, market.privateKey);
    const tampered = new Uint8Array(bytes);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    const crm = { name: SystemName.parse('crm'), description: 'A CRM.', install: { type: 'npm', spec: '@acme/fnloom-crm' } };
    const rig = rigOf([publicOver([listing, crm], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: tampered }]]), [market.publicKey])]);
    const unpackaged = await rig.installer.details({ source: 'public', name: 'crm' });
    expect(unpackaged.listing).toMatchObject({ name: 'crm', blocked: 'source-only' });
    expect(unpackaged.note).toContain('Nobody packaged it');
    const bad = await rig.installer.details({ source: 'public', name: 'notes' });
    expect(bad.details).toBeUndefined();
    expect(bad.note).toContain("Couldn't read its package");
  });
});
