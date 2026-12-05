/**
 * Browse systems: what the page lists (locked, command-line only, installed, update) and the checks an install makes
 * before the hub's own: a malicious marketplace or mirror (a bad signature, a tampered or swapped package, path
 * traversal inside a signed archive, an oversized or lying download) never reaches the installer.
 */
import { MAIN_INSTANCE, SystemName, signPackage, sha256Of, type CapabilityName, type ContentRef, type MarketplaceListingInput } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ActorId } from '@fnloom/core';
import { memoryLog } from '../testing.ts';
import { systemJson } from '../link/rig.ts';
import { sealPackage, zip, type ZipEntry } from '../link/package/index.ts';
import { Marketplace, publicMarketplaceSource, type MarketplaceSource } from './index.ts';
import { MAX_MARKETPLACE_DOWNLOAD, MarketplaceInstaller } from './install.ts';

const ADMIN = ActorId.parse('act_admin');
const text = (s: string) => new TextEncoder().encode(s);
const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

async function keyPair(): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return { privateKey: pair.privateKey, publicKey: base64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))) };
}

/** A sealed package of `name` at `version`. */
function packageOf(name: string, version: string, files: ZipEntry[] = [{ path: 'server/main.js', bytes: text(`// ${version}`) }]): Uint8Array {
  return zip(sealPackage(systemJson(name, version, { server: { entry: 'server/main.js', external: {} } }), files));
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
    if (url.startsWith('https://market.example/hub/v1/systems')) return Promise.resolve(Response.json({ systems: listings }));
    const one = served.get(url);
    if (one === undefined) return Promise.resolve(new Response('missing', { status: 404 }));
    return Promise.resolve(new Response(new Uint8Array(one.body), { status: one.status ?? 200, ...(one.headers === undefined ? {} : { headers: one.headers }) }));
  };
  return publicMarketplaceSource({ url: 'https://market.example/hub/v1', keys, fetch: fake, ttl: 0 });
}

interface Rig {
  installer: MarketplaceInstaller;
  installs: Array<{ zip: ContentRef; instance?: string }>;
  /** The carried systems installed by name. */
  carried: Array<{ system: string; instance?: string }>;
  stored: Uint8Array[];
}

function rigOf(sources: MarketplaceSource[], options: { capabilities?: CapabilityName[]; installed?: Record<string, string> } = {}): Rig {
  const on = new Set<CapabilityName>(['marketplace.public', 'marketplace.private', ...(options.capabilities ?? [])]);
  const marketplace = new Marketplace(sources, (name) => on.has(name));
  const installs: Rig['installs'] = [];
  const stored: Uint8Array[] = [];
  const carried: Rig['carried'] = [];
  const installer = new MarketplaceInstaller({
    marketplace, log: memoryLog().log, maxUnpacked: 10_000_000,
    put: (bytes, mime) => { stored.push(bytes); return Promise.resolve({ hash: String(stored.length).padStart(64, '0'), size: bytes.byteLength, mime }); },
    installZip: (input) => { installs.push(input); return Promise.resolve({ system: SystemName.parse(stored.length > 0 ? 'notes' : 'none'), instance: input.instance ?? MAIN_INSTANCE }); },
    installCarried: (input) => { carried.push({ system: input.system, ...(input.instance === undefined ? {} : { instance: input.instance }) }); return Promise.resolve({ name: input.system, version: '1.0.0' }); },
    installedVersion: (ref) => Promise.resolve(options.installed?.[ref.system]),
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

describe('installing from the marketplace', () => {
  it('installs a package whose size, SHA-256 and signature check out', async () => {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0');
    const listing = await listed('notes', '1.0.0', bytes, market.privateKey);
    const rig = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes }]]), [market.publicKey])]);
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).resolves.toEqual({ system: 'notes', instance: 'main', version: '1.0.0' });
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
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ status: 422, code: 'BAD_SIGNATURE' });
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
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ status: 422, code: 'BAD_PACKAGE' });
    // the listing's hash is changed to the tampered bytes', but the signature was over the good ones
    const relisted = { ...listing, install: { ...listing.install, sha256: await sha256Of(tampered) } };
    const again = rigOf([publicOver([relisted], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: tampered }]]), [market.publicKey])]);
    await expect(again.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    // a genuinely signed package of another system, listed under this name
    const other = packageOf('other', '1.0.0');
    const swapped = await listed('notes', '1.0.0', other, market.privateKey);
    const third = rigOf([publicOver([swapped], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: other }]]), [market.publicKey])]);
    await expect(third.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toThrow(/is other 1\.0\.0/);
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
      await expect(rig.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ status: 422, code: 'BAD_PACKAGE' });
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
    await expect(first.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ code: 'PACKAGE_TOO_BIG' });
    // a server that sends more than the listed size: cut off at the size
    const longer = new Uint8Array(bytes.byteLength + 4096);
    longer.set(bytes);
    const second = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: longer }]]), [market.publicKey])]);
    await expect(second.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ code: 'PACKAGE_TOO_BIG' });
    // a server whose content-length says more than listed: refused before reading
    const third = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes, headers: { 'content-length': String(10 * 1024 * 1024) } }]]), [market.publicKey])]);
    await expect(third.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ code: 'PACKAGE_TOO_BIG' });
    // shorter than listed
    const fourth = rigOf([publicOver([listing], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes.slice(0, 100) }]]), [market.publicKey])]);
    await expect(fourth.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ code: 'BAD_PACKAGE' });
    expect([...first.installs, ...second.installs, ...third.installs, ...fourth.installs]).toEqual([]);
  });

  it('installs nothing from a source it has no key for, nor a listing nobody packaged', async () => {
    const market = await keyPair();
    const bytes = packageOf('notes', '1.0.0');
    const listing = await listed('notes', '1.0.0', bytes, market.privateKey);
    const npm = { name: SystemName.parse('crm'), description: 'A CRM.', install: { type: 'npm', spec: '@acme/fnloom-crm' } };
    const rig = rigOf([publicOver([listing, npm], new Map([[`https://market.example/p/notes-1.0.0.zip`, { body: bytes }]]), [])]);
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ code: 'NO_SIGNING_KEY' });
    await expect(rig.installer.install({ source: 'public', name: SystemName.parse('crm') }, ADMIN)).rejects.toThrow('fnloom system install @acme/fnloom-crm');
    await expect(rig.installer.install({ source: 'company', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ status: 404, code: 'NO_SOURCE' });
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
    await expect(good.installer.install({ source: 'company', name: SystemName.parse('notes') }, ADMIN)).resolves.toMatchObject({ version: '1.0.0' });
    expect(good.installs).toHaveLength(1);
    const bad = rigOf([await company(bytes, 'f'.repeat(64))]);
    await expect(bad.installer.install({ source: 'company', name: SystemName.parse('notes') }, ADMIN)).rejects.toMatchObject({ code: 'BAD_PACKAGE' });
    expect(bad.installs).toEqual([]);
  });
});
