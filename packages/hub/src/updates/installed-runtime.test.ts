/**
 * The one resolver of which runtime runs (`installed-runtime.ts`), on real folders: an installed runtime is used only
 * when it is checked and newer than the program asking (or the same, when that caller says so), and its pieces are
 * where its `runtime.json` says, else the desktop layout.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cliVersion, defaultDataFolder, installedRuntime, newerRuntime, runtimeFields, runtimeParts } from './installed-runtime.ts';

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A data folder whose `runtimes/current.json` names a runtime of `version` (checked unless `verified` is false). */
function installed(version: string, options: { readonly verified?: boolean; readonly descriptor?: Record<string, unknown>; readonly bundledNode?: boolean } = {}): { data: string; path: string } {
  const data = mkdtempSync(join(tmpdir(), 'fnloom-runtime-'));
  made.push(data);
  const path = join(data, 'runtimes', version);
  mkdirSync(join(path, 'fnloom', 'packages', 'cli', 'bin'), { recursive: true });
  writeFileSync(join(path, 'fnloom', 'packages', 'cli', 'bin', 'harness.mjs'), '');
  if (options.bundledNode !== false) {
    const node = process.platform === 'win32' ? join(path, 'node', 'node.exe') : join(path, 'node', 'bin', 'node');
    mkdirSync(join(node, '..'), { recursive: true });
    writeFileSync(node, '');
  }
  writeFileSync(join(path, 'runtime.json'), JSON.stringify({ format: 1, version, ...options.descriptor }));
  writeFileSync(join(path, '.verified'), JSON.stringify({ manifestSha256: options.verified === false ? 'another' : 'm-1' }));
  writeFileSync(join(data, 'runtimes', 'current.json'), JSON.stringify({ version, path, manifestSha256: 'm-1', since: 1 }));
  return { data, path };
}

describe('installedRuntime', () => {
  it('uses a checked runtime newer than the program, never an older one, and the same one only when asked', () => {
    const { data, path } = installed('0.16.0');
    expect(installedRuntime(data, { own: '0.15.2' })).toMatchObject({ version: '0.16.0', path, ownNode: true, cli: join(path, 'fnloom', 'packages', 'cli', 'bin', 'harness.mjs') });
    // npm i -g fnloom@0.17 (or an app update) after the hub updated itself to 0.16: 0.17 runs
    expect(installedRuntime(data, { own: '0.17.0' })).toBeUndefined();
    expect(installedRuntime(data, { own: '0.16.0' })).toBeUndefined();
    expect(installedRuntime(data, { own: '0.16.0', orSame: true })?.version).toBe('0.16.0');
    // a prerelease of the same version is older than the release
    expect(installedRuntime(data, { own: '0.16.0-beta.3' })?.version).toBe('0.16.0');
    // the program's own version can't be read: none wins, not even a newer one
    expect(installedRuntime(data, { own: undefined })).toBeUndefined();
    expect(installedRuntime(data, { own: 'not a version' })).toBeUndefined();
  });

  it('refuses a runtime that is not checked, names no folder, or whose files are not there', () => {
    expect(installedRuntime(installed('0.16.0', { verified: false }).data, { own: '0.15.0' })).toBeUndefined();
    const empty = mkdtempSync(join(tmpdir(), 'fnloom-runtime-'));
    made.push(empty);
    expect(installedRuntime(empty, { own: '0.15.0' })).toBeUndefined();
    mkdirSync(join(empty, 'runtimes'));
    writeFileSync(join(empty, 'runtimes', 'current.json'), JSON.stringify({ version: '0.15.0', path: '', manifestSha256: 'm' }));
    expect(installedRuntime(empty, { own: '0.14.0' })).toBeUndefined();
    // it carries no Node.js and names none: only with a fallback (the CLI's own; the desktop app gives none)
    const bare = installed('0.16.0', { bundledNode: false });
    expect(installedRuntime(bare.data, { own: '0.15.0' })).toBeUndefined();
    expect(installedRuntime(bare.data, { own: '0.15.0', fallbackNode: process.execPath })).toMatchObject({ node: process.execPath, ownNode: false });
    // a runtime.json that doesn't read as one, or a version that isn't one
    expect(installedRuntime(installed('0.16.0', { descriptor: { hub: 'not a list' } }).data, { own: '0.15.0' })).toBeUndefined();
    expect(installedRuntime(installed('soon').data, { own: '0.15.0' })).toBeUndefined();
  });

  it('finds the pieces where runtime.json says, {root} being the folder', () => {
    const { data, path } = installed('1.0.0', { bundledNode: false, descriptor: { node: process.execPath, cli: '{root}/cli.mjs', hub: ['{root}/hub.mjs', '--flag'], web: 'web', env: { A: 'b' } } });
    writeFileSync(join(path, 'cli.mjs'), '');
    expect(installedRuntime(data, { own: '0.9.0' })).toEqual({
      version: '1.0.0', path, node: process.execPath, ownNode: true, cli: join(path, 'cli.mjs'), hub: [`${path}/hub.mjs`, '--flag'], web: join(path, 'web'), env: { A: 'b' },
    });
  });
});

describe('runtimeParts', () => {
  it('is the desktop layout when runtime.json names nothing', () => {
    const at = join('/r', '1.0.0');
    expect(runtimeParts(at, { version: '1.0.0' }, { platform: 'win32', exists: () => true })).toEqual({
      node: join(at, 'node', 'node.exe'), ownNode: true, cli: join(at, 'fnloom', 'packages', 'cli', 'bin', 'harness.mjs'),
      hub: [join(at, 'fnloom', 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(at, 'fnloom', 'packages', 'hub', 'src', 'main.ts')], web: join(at, 'fnloom', 'packages', 'web', 'dist'), env: {},
    });
    expect(runtimeParts(at, { version: '1.0.0' }, { platform: 'linux', exists: () => false })).toBeUndefined();
    expect(runtimeParts(at, { version: '1.0.0' }, { platform: 'linux', exists: () => false, fallbackNode: '/usr/bin/node' })).toMatchObject({ node: '/usr/bin/node', ownNode: false });
  });

  it('reads runtime.json fields strictly', () => {
    expect(runtimeFields({ format: 1, version: '1.0.0', hub: ['a'], env: { X: 'y' } })).toMatchObject({ version: '1.0.0', hub: ['a'], env: { X: 'y' } });
    expect(() => runtimeFields({ format: 1 })).toThrow(/no version/);
    expect(() => runtimeFields({ version: '1.0.0', node: 3 })).toThrow(/node/);
    expect(() => runtimeFields({ version: '1.0.0', env: { X: 1 } })).toThrow(/env/);
  });
});

describe('versions and folders', () => {
  it('compares versions, an unreadable one never winning', () => {
    expect(newerRuntime('0.16.0', '0.15.9')).toBe(true);
    expect(newerRuntime('0.15.10', '0.15.9')).toBe(true);
    expect(newerRuntime('0.15.0', '0.15.0')).toBe(false);
    expect(newerRuntime('0.15.0', '0.15.0', true)).toBe(true);
    expect(newerRuntime('nonsense', '0.15.0', true)).toBe(false);
  });

  it("reads a CLI script's package version", () => {
    const root = mkdtempSync(join(tmpdir(), 'fnloom-cli-'));
    made.push(root);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.15.3' }));
    expect(cliVersion(join(root, 'packages', 'cli', 'bin', 'harness.mjs'))).toBe('0.15.3');
    expect(cliVersion(join(root, 'nowhere', 'a', 'b', 'c', 'harness.mjs'))).toBeUndefined();
  });

  it('picks ~/.fnloom, or an earlier ~/.harness when only that one is there', () => {
    const home = join('/home', 'me');
    const has = (...paths: string[]) => (path: string) => paths.includes(path);
    expect(defaultDataFolder(home, has())).toEqual({ path: join(home, '.fnloom') });
    expect(defaultDataFolder(home, has(join(home, '.harness')))).toEqual({ path: join(home, '.harness') });
    expect(defaultDataFolder(home, has(join(home, '.harness'), join(home, '.fnloom')))).toEqual({ path: join(home, '.fnloom'), unusedEarlier: join(home, '.harness') });
  });
});
