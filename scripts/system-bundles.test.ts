/**
 * A built system is one self-contained JS file (`harness system build` inlines every JS dependency), so it runs
 * without installing others and can be scanned as one artifact. The only packages a system may leave out of its
 * bundle (`system.json` `server.external`) are the ones made for the machine: a native addon, which the installer
 * builds there (it ships a `binding.gyp`), a package whose executables come per platform as optional dependencies
 * (the Claude Agent SDK and the Claude Code binary it runs), or one that fetches a program for the machine when it is
 * installed (puppeteer's `postinstall` downloads the Chrome it drives, so the web system leaves it out and the hub's
 * `npm install` of it into the system's folder brings that Chrome only where web is installed).
 *
 * A store's drivers (`STORE_DRIVER_MODULES`: better-sqlite3, sqlite-vec, pg, tedious, tarn) are left out too: the SDK
 * loads them by a name the bundler can't follow, only when a store opens on their engine, and `packageProblems` asks a
 * system with a store to list them.
 *
 * A system's client build (what the chat downloads for its renderers and pages) takes the shared modules from the chat
 * (`SHARED_IMPORTS` in `@fnloom/sdk/build`: Vue, the SDK and its page kit, `@fnloom/core`, zod, gin), so it carries
 * only the system's own code: each must stay under its size budget (`CLIENT_BUDGET`).
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { SystemPackageManifest } from '@fnloom/core';
import { buildClient, SHARED_IMPORTS } from '@fnloom/sdk/build';
import { STORE_DRIVER_MODULES } from '@fnloom/sdk/server';
import { describe, expect, it } from 'vitest';

const systems = join(import.meta.dirname, '..', 'systems');

/** Every system folder with a `system.json`, and its manifest. */
function manifests(): Array<{ name: string; dir: string; manifest: SystemPackageManifest }> {
  return readdirSync(systems, { withFileTypes: true }).flatMap((entry) => {
    const file = join(systems, entry.name, 'system.json');
    if (!entry.isDirectory() || !existsSync(file)) { return []; }
    return [{ name: entry.name, dir: join(systems, entry.name), manifest: SystemPackageManifest.parse(JSON.parse(readFileSync(file, 'utf8'))) }];
  });
}

/** The parts of a package.json this test reads. */
const PackageJson = z.object({ name: z.string().optional(), optionalDependencies: z.record(z.string(), z.string()).optional(), scripts: z.record(z.string(), z.string()).optional() });

/** The store's drivers, which the SDK loads by name and every system with a store lists. */
const STORE_DRIVERS: ReadonlySet<string> = new Set(STORE_DRIVER_MODULES);

/** Packages that fetch a program for the machine in their install script, and what it is. */
const FETCHED_AT_INSTALL: Readonly<Record<string, string>> = { puppeteer: 'the Chrome it drives' };

/**
 * Packages a system leaves out because what it uses of them is a file a browser loads, never code the system runs: the
 * web system puts Mermaid's browser build into the pages `web/render` draws.
 */
const BROWSER_FILES: Readonly<Record<string, string>> = { mermaid: 'dist/mermaid.min.js' };

/**
 * Packages a system installs beside it instead of bundling because a file they ship would make the marketplace refuse
 * the package: happy-dom carries a TLS test key, and a package holding a private key is refused (artifacts 0.2.1,
 * b0c009df). Each names the file, so the exception goes once the package stops shipping it.
 */
const REFUSED_IN_BUNDLE: Readonly<Record<string, string>> = { 'happy-dom': 'lib/fetch/certificate/FetchHTTPSCertificate.js' };

/** A package's folder, found from its entry (its `package.json` may not be exported). */
function packageRoot(require: NodeJS.Require, name: string): string {
  let dir = dirname(require.resolve(name));
  while (!existsSync(join(dir, 'package.json')) || PackageJson.parse(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).name !== name) {
    const up = dirname(dir);
    if (up === dir) { throw new Error(`no package.json for ${name}`); }
    dir = up;
  }
  return dir;
}

/** Whether a package is made for the machine: a native addon, or one with per-platform executables. */
function machineMade(root: string, name: string): boolean {
  if (existsSync(join(root, 'binding.gyp'))) { return true; }
  const refused = REFUSED_IN_BUNDLE[name];
  if (refused !== undefined && existsSync(join(root, refused))) { return true; }
  const browserFile = BROWSER_FILES[name];
  if (browserFile !== undefined && existsSync(join(root, browserFile))) { return true; }
  const manifest = PackageJson.parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));
  // a known fetch-at-install package, and its install script is still there to do the fetching
  if (FETCHED_AT_INSTALL[name] !== undefined && (manifest.scripts?.['postinstall'] ?? manifest.scripts?.['install']) !== undefined) { return true; }
  // by name without its scope, so a platform package under another scope counts too (sharp's `@img/sharp-win32-x64`)
  const bare = (text: string): string => text.replace(/^@[^/]+\//, '');
  return Object.keys(manifest.optionalDependencies ?? {}).some((dependency) => bare(dependency).startsWith(`${bare(name)}-${process.platform}`));
}

describe('system bundles', () => {
  it('leave out only what is made for the machine', () => {
    const found = manifests();
    expect(found.length).toBeGreaterThan(0);
    for (const { name, dir, manifest } of found) {
      const require = createRequire(join(dir, 'package.json'));
      for (const external of Object.keys(manifest.server.external)) {
        if (STORE_DRIVERS.has(external)) { continue; }
        expect(machineMade(packageRoot(require, external), external), `${name} leaves ${external} out of its bundle, but it is not made for the machine`).toBe(true);
      }
    }
  });
});

/**
 * Systems whose process doesn't serve its client yet, though `system.json` names one: found when the schedule
 * system's pages showed "isn't installed" on a dev stack (2026-11-23), left for their own change.
 */
const CLIENT_NOT_SERVED: Readonly<Record<string, string>> = {
  random: 'its process passes no client to serve, so its renderers load only from a built package',
  template: 'the starting point new systems are copied from: its client folder has no renderers until a system adds them',
};

describe('system clients', () => {
  it('are built and served by the process of every system whose system.json names one, or its pages never load', () => {
    for (const { name, dir, manifest } of manifests()) {
      if (manifest.client === undefined || CLIENT_NOT_SERVED[name] !== undefined) { continue; }
      const entry = join(dir, manifest.server.entry);
      const entryText = readFileSync(entry, 'utf8');
      // an entry that is started for more than serving loads the part that serves
      const serving = /await import\('(\.\/[\w-]+\.ts)'\)/.exec(entryText)?.[1];
      const main = serving === undefined ? entryText : readFileSync(join(dirname(entry), serving), 'utf8');
      expect(/\bclient: \w+/.test(main) && main.includes('rendererFolder('), `${name} names a client in system.json, but ${manifest.server.entry} doesn't build and serve it`).toBe(true);
    }
  });
});

/** The most bytes a system's client build may be (minified, before compression), unless `CLIENT_BUDGET` names it. */
const CLIENT_DEFAULT_BUDGET = 300_000;

/** Systems whose client carries a large library of its own, with their budget and why. */
const CLIENT_BUDGET: Readonly<Record<string, { bytes: number; why: string }>> = {
  tasks: { bytes: 3_000_000, why: 'its Gantt and dependency views draw with ECharts and Cytoscape' },
  widgets: { bytes: 1_700_000, why: 'its charts are ECharts' },
  fs: { bytes: 1_300_000, why: 'its usage charts are ECharts' },
  artifacts: { bytes: 700_000, why: 'its editors, and the widgets, images and web contracts it shows' },
  schedule: { bytes: 500_000, why: 'its calendar and run history views' },
};

describe('system client builds', () => {
  it('take the shared modules from the chat and stay under their size budget', async () => {
    const out = mkdtempSync(join(tmpdir(), 'fnloom-client-budget-'));
    try {
      const built: string[] = [];
      for (const { name, dir, manifest } of manifests()) {
        const entry = join(dir, 'client', 'index.ts');
        if (manifest.client === undefined || !existsSync(entry)) { continue; }
        await buildClient({ entry, outDir: join(out, name) });
        const file = join(out, name, 'index.js');
        const bytes = statSync(file).size;
        const budget = CLIENT_BUDGET[name]?.bytes ?? CLIENT_DEFAULT_BUDGET;
        expect(bytes, `${name}'s client build is ${String(bytes)} bytes, over its budget of ${String(budget)}: did it bundle its own copy of a shared module (${SHARED_IMPORTS.join(', ')})?`).toBeLessThanOrEqual(budget);
        // the shared modules come from the chat: zod's own messages are never in a build
        expect(readFileSync(file, 'utf8'), `${name} bundles zod`).not.toContain('Too big: expected');
        built.push(name);
      }
      expect(built.length).toBeGreaterThan(5);
      // a budget for a system that no longer has a client goes with it
      for (const name of Object.keys(CLIENT_BUDGET)) { expect(built, `CLIENT_BUDGET names ${name}, which builds no client`).toContain(name); }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 300_000);
});
