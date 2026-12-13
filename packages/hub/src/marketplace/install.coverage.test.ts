/**
 * More of Browse systems: a paid listing's details (from the copy an installed extension package carries, else the
 * contract installed here, else a note to install the package), the review of a paid listing, what a review says of a
 * package's permissions, outside packages, instances, file grants, missing contract and long fn lists, and the package
 * download refusing redirects that say nowhere or somewhere that doesn't read.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FnDecl, MAIN_INSTANCE, sha256Of, SystemName, type CapabilityName, type Manifest, type MarketplaceListingInput, type SystemPackageManifest } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { testManifest } from '../api/testing/rig.ts';
import { carriedFile, ExtensionSystems } from '../extensions/systems.ts';
import { systemJson } from '../link/rig.ts';
import { sealPackage, zip, type ZipEntry } from '../link/package/index.ts';
import { memoryLog } from '../testing.ts';
import { Marketplace, type MarketplaceSource } from './index.ts';
import { fetchPackage, MarketplaceInstaller, runCommand, type MarketplaceInstallerDeps } from './install.ts';

const text = (s: string) => new TextEncoder().encode(s);
const GITHUB = SystemName.parse('github');

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const fnOf = (name: string) => FnDecl.parse({
  name, description: `The ${name} fn.\nMore words.`, kind: 'native', args: { name: 'any' }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
  operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: ['read'],
});

/** A source listing what it is given, by name. */
function sourceOf(listings: MarketplaceListingInput[], extra: Partial<MarketplaceSource> = {}): MarketplaceSource {
  return { name: 'company', capability: 'marketplace.private', search: () => Promise.resolve(listings), ...extra };
}

function installerOf(source: MarketplaceSource, capabilities: CapabilityName[], deps: Partial<MarketplaceInstallerDeps> = {}): MarketplaceInstaller {
  const on = new Set<CapabilityName>(['marketplace.private', ...capabilities]);
  return new MarketplaceInstaller({
    marketplace: new Marketplace([source], (name) => on.has(name)), log: memoryLog().log, maxUnpacked: 10_000_000,
    put: () => Promise.reject(new Error('nothing is stored')), installZip: () => Promise.reject(new Error('nothing installs')),
    installCarried: () => Promise.reject(new Error('nothing is carried')), installedVersion: () => Promise.resolve(undefined),
    ...deps,
  });
}

describe('a paid listing', () => {
  const paid: MarketplaceListingInput = {
    name: GITHUB, title: 'GitHub', description: 'Repositories as context.', capability: 'context.sources-company', edition: 'enterprise', version: '2.0.0',
    install: { type: 'license', edition: 'enterprise' },
  };

  it('shows its details from the copy an installed extension carries, its contract under dist/ if not at the top', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-carried-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'dist'));
    mkdirSync(join(dir, 'marketplace'));
    const contract = testManifest(GITHUB, { version: '2.0.0', fns: [fnOf('list_repos')] });
    writeFileSync(join(dir, 'system.json'), JSON.stringify(systemJson('github', '2.0.0', { description: 'GitHub repositories.', screenshots: [{ path: 'marketplace/none.png', title: 'Missing' }] })));
    writeFileSync(join(dir, 'dist', 'contract.json'), JSON.stringify({ manifest: contract, hash: 'h' }));
    writeFileSync(join(dir, 'marketplace', 'README.md'), '# GitHub\n\nRepos.');
    const systems = new ExtensionSystems();
    systems.add([{ name: GITHUB, dir }]);
    const installer = installerOf(sourceOf([paid]), ['context.sources-company'], { carriedFile: (system, path) => carriedFile(system, path, systems) });
    const view = await installer.details({ source: 'company', name: 'github' });
    expect(view.note).toBeUndefined();
    expect(view.listing).toMatchObject({ name: 'github' });
    expect(view.listing.blocked).toBeUndefined();
    expect(view.details?.readme).toBe('# GitHub\n\nRepos.');
    expect(view.details?.screenshots).toEqual([]);
    expect(view.details?.groups.flatMap((group) => group.fns.map((fn) => fn.name))).toEqual(['list_repos']);
  });

  it('falls back to the contract installed here, and otherwise says to install the package that carries it', async () => {
    const installed = testManifest(GITHUB, { version: '1.5.0', description: 'Installed GitHub.', fns: [fnOf('get_repo')] });
    // the extension carries no system.json for it: the installed contract, with the listing's own description
    const fromHere = installerOf(sourceOf([paid]), [], { carriedFile: () => Promise.resolve(undefined), manifest: (system) => Promise.resolve(system === GITHUB ? installed : undefined) });
    const view = await fromHere.details({ source: 'company', name: 'github' });
    expect(view.listing.blocked).toBe('locked');
    expect(view.details?.groups.flatMap((group) => group.fns.map((fn) => fn.name))).toEqual(['get_repo']);
    const blank = installerOf(sourceOf([{ ...paid, description: '' }]), [], { manifest: () => Promise.resolve(installed) });
    expect((await blank.details({ source: 'company', name: 'github' })).details).toBeDefined();

    const nothing = installerOf(sourceOf([paid]), []);
    expect((await nothing.details({ source: 'company', name: 'github' })).note).toBe('Its details come with the fnloom Enterprise package: install that package to read them.');
    const pro = installerOf(sourceOf([{ ...paid, edition: 'pro', install: { type: 'license', edition: 'pro' } }]), []);
    expect((await pro.details({ source: 'company', name: 'github' })).note).toContain('fnloom Pro package');
    await expect(nothing.details({ source: 'elsewhere', name: 'github' })).rejects.toMatchObject({ status: 404, code: 'NO_SOURCE' });
  });

  it('is reviewed as coming with the license, installing nothing downloaded', async () => {
    const installer = installerOf(sourceOf([paid]), ['context.sources-company']);
    const review = await installer.review({ source: 'company', name: GITHUB });
    expect(review).toMatchObject({ source: 'company', name: 'github', instance: MAIN_INSTANCE, version: '2.0.0' });
    expect(review.preview).toMatchObject({ title: 'Install GitHub 2.0.0', irreversible: false });
    expect(review.preview.parts).toEqual([{ type: 'text', text: 'Repositories as context. It comes with your fnloom Enterprise license: the hub installs the copy your extension package carries.' }]);
    const unversioned = installerOf(sourceOf([{ ...paid, version: undefined, title: undefined, edition: 'pro' }]), ['context.sources-company']);
    const plain = await unversioned.review({ source: 'company', name: GITHUB });
    expect(plain.preview.title).toBe('Install github');
    const first = plain.preview.parts[0];
    expect(first?.type === 'text' ? first.text : '').toContain('fnloom Pro license');
  });
});

describe('the review of a bundled package', () => {
  /** A bundled listing of `manifest`'s package with `files`, handed over by the company source. */
  async function bundled(extra: Partial<SystemPackageManifest>, files: ZipEntry[], listing: Partial<MarketplaceListingInput> = {}) {
    const bytes = zip(sealPackage(systemJson('notes', '1.0.0', { server: { entry: 'server/main.js', external: {} }, ...extra }), [{ path: 'server/main.js', bytes: text('// notes') }, ...files]));
    const sha256 = await sha256Of(bytes);
    const source = sourceOf([{ name: SystemName.parse('notes'), description: 'Notes.', install: { type: 'bundled', version: '1.0.0', sha256 }, ...listing }], { bundled: () => Promise.resolve(bytes) });
    return installerOf(source, []);
  }

  const words = (parts: readonly { type: string; text?: string }[]) => parts.flatMap((part) => (part.type === 'text' && part.text !== undefined ? [part.text] : [])).join('\n');

  it('says what it asks to do, what outside packages it installs, that it runs many, and that it carries no contract', async () => {
    const installer = await bundled({ permissions: { childProcess: true, workers: true }, server: { entry: 'server/main.js', external: { sharp: '^0.33.0' } }, instances: 'many', description: '' }, [], { reviewed: true });
    const review = await installer.review({ source: 'company', name: SystemName.parse('notes') });
    const said = words(review.preview.parts);
    expect(said).toContain('Notes.');
    expect(said).toContain('Handed over by company; its SHA-256 checked out.');
    expect(said).toContain('Its marketplace reviewed it by hand.');
    expect(said).toContain('It runs as many instances.');
    expect(said).toContain('Asks to: start other programs, start worker threads.');
    expect(said).toContain('Installs outside npm packages: sharp@^0.33.0.');
    expect(said).toContain('It carries no contract');
    expect(said).toContain('Imports no Node built-ins.');
  });

  it('says what files it reads and writes, and lists at most 40 fns', async () => {
    const fns = Array.from({ length: 43 }, (_, i) => fnOf(`fn_${String(i).padStart(2, '0')}`));
    const contract: Manifest = testManifest(SystemName.parse('notes'), { version: '1.0.0', fns, grants: { hub: [], network: [], files: { read: [], write: [] } } });
    const installer = await bundled({}, [{ path: 'contract.json', bytes: text(JSON.stringify({ manifest: contract, hash: 'h' })) }]);
    const said = words((await installer.review({ source: 'company', name: SystemName.parse('notes') })).preview.parts);
    expect(said).toContain('Reads and writes files: its own folders.');
    expect(said).not.toContain('Reaches:');
    expect(said).toContain('- `fn_39`: The fn_39 fn.');
    expect(said).not.toContain('`fn_40`');
    expect(said).toContain('- and 3 more');
  });

  it('refuses a package that is another system’s', async () => {
    const bytes = zip(sealPackage(systemJson('other', '1.0.0', { server: { entry: 'server/main.js', external: {} } }), [{ path: 'server/main.js', bytes: text('//') }]));
    const source = sourceOf([{ name: SystemName.parse('notes'), description: 'Notes.', install: { type: 'bundled', version: '1.0.0', sha256: await sha256Of(bytes) } }], { bundled: () => Promise.resolve(bytes) });
    await expect(installerOf(source, []).review({ source: 'company', name: SystemName.parse('notes') })).rejects.toMatchObject({ code: 'BAD_PACKAGE' });
    // a source that lists a bundled package it can't hand over
    const mute = sourceOf([{ name: SystemName.parse('notes'), description: 'Notes.', install: { type: 'bundled', version: '1.0.0', sha256: 'a'.repeat(64) } }]);
    await expect(installerOf(mute, []).review({ source: 'company', name: SystemName.parse('notes') })).rejects.toMatchObject({ code: 'BAD_LISTING' });
  });
});

describe('a package download', () => {
  it('refuses a redirect that says nowhere, or an address that doesn’t read, and cancels what it was sent', async () => {
    const asked: string[] = [];
    const nowhere: typeof fetch = (input) => { asked.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url); return Promise.resolve(new Response('moved', { status: 302 })); };
    await expect(fetchPackage(nowhere, 'https://market.example/p.zip')).rejects.toMatchObject({ status: 502, code: 'DOWNLOAD_FAILED' });
    await expect(fetchPackage(nowhere, 'https://market.example/p.zip')).rejects.toThrow('without saying where');
    const garbled: typeof fetch = () => Promise.resolve(new Response(null, { status: 301, headers: { location: 'https://[bad' } }));
    await expect(fetchPackage(garbled, 'https://market.example/p.zip')).rejects.toThrow('an address that doesn’t read');
    // a 304 is an answer, not a redirect
    const same: typeof fetch = () => Promise.resolve(new Response(null, { status: 304 }));
    expect((await fetchPackage(same, 'https://market.example/p.zip', AbortSignal.timeout(1_000))).status).toBe(304);
    expect(asked).toEqual(['https://market.example/p.zip', 'https://market.example/p.zip']);
  });

  it('names the command that runs a system on one’s own computer', () => {
    expect(runCommand('fs', 'https://hub.example')).toBe('fnloom system run fs --hub https://hub.example');
  });
});
