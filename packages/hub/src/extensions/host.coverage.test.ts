/**
 * What the hub hosts for extensions: their web folders served at `/extensions/<name>/<file>` (never a dotfile, a path
 * that leaves the folder, a folder that is gone, or a non-GET), the context their factories are given (the license
 * entered here, when the loader passed one), the systems they carry (the first to carry a name wins; a file read only
 * from inside its folder), and the hub with no extensions.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SystemName } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { rig } from '../api/testing/rig.ts';
import { contextOf, ExtensionBundleRoute, noExtensions } from './host.ts';
import type { LoadedExtension } from './index.ts';
import { carriedFile, ExtensionSystems } from './systems.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fnloom-ext-host-'));
  dirs.push(dir);
  return dir;
}

/** A response that keeps what was written. */
function response() {
  const out: { status: number; headers: Record<string, unknown>; body: Buffer | undefined; ended: boolean } = { status: 0, headers: {}, body: undefined, ended: false };
  const res = {
    writeHead: (status: number, headers: Record<string, unknown>) => { out.status = status; out.headers = headers; return res; },
    end: (body?: Buffer) => { out.body = body; out.ended = true; return res; },
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the route calls only writeHead and end
  return { res: res as unknown as ServerResponse, out };
}

// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the route reads only the method
const request = (method: string) => ({ method }) as IncomingMessage;

function loaded(name: string, web?: { dir: string; entry: string }, licenses?: LoadedExtension['licenses']): LoadedExtension {
  return { extension: { name, version: '1.0.0', ...(web === undefined ? {} : { web }) }, settings: {}, granted: [], ...(licenses === undefined ? {} : { licenses }) };
}

describe('the extensions’ web folders', () => {
  it('serves a file inside an extension’s folder, its headers alone for HEAD', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'app.js'), 'export const x = 1;');
    const route = new ExtensionBundleRoute([loaded('example-pro', { dir, entry: 'assets/app.js' }), loaded('no-web')]);
    const got = response();
    await expect(route.serve(request('GET'), got.res, '/extensions/example-pro/assets/app.js')).resolves.toBe(true);
    expect(got.out.status).toBe(200);
    expect(got.out.headers).toMatchObject({ 'content-length': 19, 'cache-control': 'no-cache' });
    expect(String(got.out.headers['content-type'])).toContain('javascript');
    expect(got.out.body?.toString()).toBe('export const x = 1;');
    const head = response();
    await expect(route.serve(request('HEAD'), head.res, '/extensions/example-pro/assets/app.js')).resolves.toBe(true);
    expect(head.out.body).toBeUndefined();
  });

  it('leaves alone other paths, other methods, dotfiles, folders, missing files, bad escapes, unknown extensions and a folder that is gone', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, '.secret'), 'no');
    mkdirSync(join(dir, 'sub'));
    const gone = join(tempDir(), 'gone');
    const route = new ExtensionBundleRoute([loaded('example-pro', { dir, entry: 'index.js' }), loaded('vanished', { dir: gone, entry: 'index.js' })]);
    const tries: [string, string][] = [
      ['GET', '/api/thing'], ['POST', '/extensions/example-pro/index.js'], ['GET', '/extensions/example-pro'], ['GET', '/extensions/example-pro/.secret'],
      ['GET', '/extensions/example-pro/sub'], ['GET', '/extensions/example-pro/missing.js'], ['GET', '/extensions/example-pro/%E0%A4%A'],
      ['GET', '/extensions/nobody/index.js'], ['GET', '/extensions/vanished/index.js'], ['GET', '/extensions/example-pro/..%2F..%2Fetc'],
    ];
    for (const [method, path] of tries) {
      const got = response();
      expect(await route.serve(request(method), got.res, path), `${method} ${path}`).toBe(false);
      expect(got.out.ended).toBe(false);
    }
  });
});

describe('an extension’s context', () => {
  it('reads the license entered here and the list of licenses taken back, when the loader passed them', async () => {
    const r = await rig();
    const asked: string[] = [];
    const context = contextOf(loaded('example-pro', undefined, { entered: () => 'fl1.token', revoked: (token) => { asked.push(token); return token === 'bad' ? 'taken back' : undefined; } }), r.hub);
    expect(context.hub).toBe(r.hub);
    expect(context.enteredLicense?.()).toBe('fl1.token');
    expect(context.licenseRevoked?.('bad')).toBe('taken back');
    expect(context.licenseRevoked?.('good')).toBeUndefined();
    expect(asked).toEqual(['bad', 'good']);
    const bare = contextOf(loaded('plain'), r.hub);
    expect(bare.enteredLicense).toBeUndefined();
    expect(bare.licenseRevoked).toBeUndefined();
  });

  it('is the public build’s capabilities with no extensions', () => {
    const none = noExtensions();
    expect(none.loaded).toEqual([]);
    expect(none.capabilities.has('people.manage')).toBe(false);
  });
});

describe('the systems extensions carry', () => {
  it('keeps the first extension’s system of a name, refuses a relative folder, and reads files only inside a system’s folder', async () => {
    const first = tempDir();
    const second = tempDir();
    writeFileSync(join(first, 'system.json'), '{"name":"github"}');
    mkdirSync(join(first, 'dist'));
    writeFileSync(join(first, 'dist', 'contract.json'), '{}');
    writeFileSync(join(second, 'system.json'), '{"name":"other"}');
    const systems = new ExtensionSystems();
    systems.add([{ name: SystemName.parse('github'), dir: first, capability: 'context.sources-company' }]);
    systems.add([{ name: SystemName.parse('github'), dir: second }, { name: SystemName.parse('gitlab'), dir: second }]);
    expect(() => { systems.add([{ name: SystemName.parse('drive'), dir: 'relative/dir' }]); }).toThrow('must name an absolute folder');
    expect(systems.get('github')?.dir).toBe(first);
    expect(systems.get('drive')).toBeUndefined();
    expect(systems.list().map((one) => one.name)).toEqual(['github', 'gitlab']);

    expect(new TextDecoder().decode(await carriedFile('github', 'system.json', systems))).toBe('{"name":"github"}');
    expect(new TextDecoder().decode(await carriedFile('github', 'dist/contract.json', systems))).toBe('{}');
    expect(await carriedFile('github', 'missing.json', systems)).toBeUndefined();
    expect(await carriedFile('github', '../outside.json', systems)).toBeUndefined();
    expect(await carriedFile('github', '.', systems)).toBeUndefined();
    expect(await carriedFile('dropbox', 'system.json', systems)).toBeUndefined();
    // the process's registry is used when none is given: it carries nothing in tests
    expect(await carriedFile('github', 'system.json')).toBeUndefined();
  });
});
