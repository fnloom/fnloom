import { createServer, type Server } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deepLinkInArgs, parseDeepLink } from './deep-link.ts';
import { autostartEntry, autostartFile, setLinuxAutostart } from './login-item.ts';
import { FIRST_PORT, isReserved, pickPort, portFree, portMovedNotice } from './ports.ts';
import { dataFolder, resolveRuntime, rootFolder, stagedRuntime } from './runtime.ts';
import { localSignIn, type Fetch } from './sign-in.ts';

describe('ports', () => {
  it('never picks 4300 to 4351', async () => {
    expect(isReserved(4300)).toBe(true);
    expect(isReserved(4351)).toBe(true);
    expect(isReserved(4352)).toBe(false);
    expect(isReserved(4299)).toBe(false);
    const all = () => Promise.resolve(true);
    expect(await pickPort(4300, all)).toBe(FIRST_PORT);
    expect(await pickPort(4325, all)).toBe(FIRST_PORT);
    expect(FIRST_PORT > 4351).toBe(true);
  });

  it('keeps the last port while it is free, and moves on when it is taken', async () => {
    expect(await pickPort(4500, () => Promise.resolve(true))).toBe(4500);
    const taken = new Set([4500, FIRST_PORT, FIRST_PORT + 1]);
    expect(await pickPort(4500, (port) => Promise.resolve(!taken.has(port)))).toBe(FIRST_PORT + 2);
    expect(await pickPort(undefined, (port) => Promise.resolve(port !== FIRST_PORT))).toBe(FIRST_PORT + 1);
  });

  it('says when the port phones were given was taken, and where the hub went', () => {
    const said = portMovedNotice(4420, 4421);
    expect(said).toContain('Port 4420 is in use by another program (or another hub)');
    expect(said).toContain('now uses port 4421');
    expect(said).toContain('scan the QR code again');
  });

  it('asks the system for any port when the whole range is taken', async () => {
    expect(await pickPort(undefined, () => Promise.resolve(false), () => Promise.resolve(55_123))).toBe(55_123);
  });

  let server: Server | undefined;
  afterEach(async () => { await new Promise<void>((done) => { if (server === undefined) { done(); } else { server.close(() => { done(); }); } }); server = undefined; });

  it('sees a port something listens on as taken', async () => {
    server = createServer();
    const port = await new Promise<number>((done) => {
      server!.listen(0, '127.0.0.1', () => { const a = server!.address(); done(typeof a === 'object' && a !== null ? a.port : 0); });
    });
    expect(await portFree(port)).toBe(false);
  });
});

describe('deep links', () => {
  it('opens a page of the hub', () => {
    expect(parseDeepLink('fnloom://open/chat')).toEqual({ kind: 'open', path: '/chat' });
    expect(parseDeepLink('fnloom://open/')).toEqual({ kind: 'open', path: '/' });
    expect(parseDeepLink('fnloom://open/inbox?filter=unread')).toEqual({ kind: 'open', path: '/inbox?filter=unread' });
    expect(parseDeepLink('fnloom:open/chat')).toEqual({ kind: 'open', path: '/chat' });
    // no way out to another site: a path is always on the hub
    expect(parseDeepLink('fnloom://open//evil.test/x')).toEqual({ kind: 'open', path: '/evil.test/x' });
  });

  it('connects to a hub elsewhere', () => {
    expect(parseDeepLink('fnloom://connect?url=https%3A%2F%2Fhub.example.com%2Fchat')).toEqual({ kind: 'connect', url: 'https://hub.example.com' });
    expect(parseDeepLink('fnloom://connect?url=javascript:alert(1)')).toBeUndefined();
    expect(parseDeepLink('fnloom://connect')).toBeUndefined();
  });

  it('ignores anything else', () => {
    expect(parseDeepLink('https://fnloom.com/open/chat')).toBeUndefined();
    expect(parseDeepLink('fnloom://delete/everything')).toBeUndefined();
    expect(parseDeepLink('nonsense')).toBeUndefined();
    expect(parseDeepLink('fnloom://open/%E0%A4%A')).toBeUndefined();
  });

  it('finds the link among command-line arguments', () => {
    expect(deepLinkInArgs(['C:\\fnloom\\fnloom.exe', '--hidden', 'fnloom://open/chat'])).toBe('fnloom://open/chat');
    expect(deepLinkInArgs(['fnloom.exe'])).toBeUndefined();
  });
});

describe('launch at login on Linux', () => {
  let dir: string | undefined;
  afterEach(() => { if (dir !== undefined) { rmSync(dir, { recursive: true, force: true }); } });

  it('writes and removes the autostart entry, opening hidden', () => {
    dir = mkdtempSync(join(tmpdir(), 'fnloom-autostart-'));
    setLinuxAutostart(dir, '/opt/fnloom/fnloom', true);
    const file = autostartFile(dir);
    expect(readFileSync(file, 'utf8')).toContain('Exec=/opt/fnloom/fnloom --hidden');
    setLinuxAutostart(dir, '/opt/fnloom/fnloom', false);
    expect(existsSync(file)).toBe(false);
    setLinuxAutostart(dir, '/opt/fnloom/fnloom', false);
  });

  it('quotes a path with spaces', () => {
    expect(autostartEntry('/home/me/My Apps/fnloom.AppImage')).toContain('Exec="/home/me/My Apps/fnloom.AppImage" --hidden');
  });
});

describe('runtime', () => {
  it('runs the hub on the bundled Node.js in an installed app', () => {
    expect(resolveRuntime({ packaged: true, resources: 'C:\\fnloom\\resources', repository: '', platform: 'win32', env: {} })).toEqual({
      node: join('C:\\fnloom\\resources', 'runtime', 'node', 'node.exe'),
      cli: join('C:\\fnloom\\resources', 'runtime', 'fnloom', 'packages', 'cli', 'bin', 'harness.mjs'),
      path: [join('C:\\fnloom\\resources', 'runtime', 'node')],
    });
    expect(resolveRuntime({ packaged: true, resources: '/Applications/fnloom.app/Contents/Resources', repository: '', platform: 'darwin', env: {} })).toMatchObject({
      node: join('/Applications/fnloom.app/Contents/Resources', 'runtime', 'node', 'bin', 'node'),
      path: [join('/Applications/fnloom.app/Contents/Resources', 'runtime', 'node', 'bin')],
    });
  });

  it('runs the repository\'s CLI in development', () => {
    expect(resolveRuntime({ packaged: false, resources: '', repository: '/src/fnloom', platform: 'linux', env: {} })).toEqual({ node: 'node', cli: join('/src/fnloom', 'packages', 'cli', 'bin', 'harness.mjs'), path: [] });
    expect(resolveRuntime({ packaged: false, resources: '', repository: '/src/fnloom', platform: 'linux', env: { FNLOOM_DESKTOP_NODE: '/opt/node22/bin/node' } }).node).toBe('/opt/node22/bin/node');
  });

  it('keeps data in the usual place unless told otherwise', () => {
    expect(dataFolder(undefined, {}, '/home/me')).toBe(join('/home/me', '.fnloom'));
    expect(dataFolder(undefined, { FNLOOM_DATA: '' }, '/home/me')).toBe(join('/home/me', '.fnloom'));
    expect(dataFolder(undefined, { FNLOOM_DATA: '/tmp/x' }, '/home/me')).toBe(resolve('/tmp/x'));
    expect(dataFolder('/chosen', { FNLOOM_DATA: '/tmp/x' }, '/home/me')).toBe(resolve('/chosen'));
    expect(rootFolder(undefined, {}, '/home/me/Documents')).toBe(join('/home/me/Documents', 'fnloom'));
    expect(rootFolder(undefined, { FNLOOM_DESKTOP_ROOT: '/tmp/files' }, '/docs')).toBe(resolve('/tmp/files'));
  });
});

describe('signing in to the local hub', () => {
  const tokens = { access: 'a', refresh: 'r', expiresIn: 900_000, user: { id: 'usr_1' } };

  it('posts the account to the hub\'s signIn and hands back its tokens', async () => {
    const calls: { url: string; body: string }[] = [];
    const fetcher: Fetch = (url, init) => { calls.push({ url, body: init.body }); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(tokens) }); };
    expect(await localSignIn('http://127.0.0.1:4420', { email: 'admin@fnloom.local', password: 'pw' }, fetcher)).toEqual(tokens);
    expect(calls).toEqual([{ url: 'http://127.0.0.1:4420/api/signIn', body: JSON.stringify({ email: 'admin@fnloom.local', password: 'pw' }) }]);
  });

  it('gives nothing when the hub refuses or cannot be reached', async () => {
    const refused: Fetch = () => Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({ reason: 'no' }) });
    const down: Fetch = () => Promise.reject(new Error('ECONNREFUSED'));
    const odd: Fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ hello: 1 }) });
    expect(await localSignIn('http://127.0.0.1:1', { email: 'a@b.c', password: 'x' }, refused)).toBeUndefined();
    expect(await localSignIn('http://127.0.0.1:1', { email: 'a@b.c', password: 'x' }, down)).toBeUndefined();
    expect(await localSignIn('http://127.0.0.1:1', { email: 'a@b.c', password: 'x' }, odd)).toBeUndefined();
  });
});

describe('a runtime an update installed', () => {
  const files = (map: Record<string, string>) => ({ read: (path: string) => { const found = map[path]; if (found === undefined) throw new Error('missing'); return found; }, exists: (path: string) => path in map || path.endsWith('node.exe') || path.endsWith('harness.mjs') });
  const at = join('/d', 'runtimes', '1.1.0');
  const app = { node: join('/app', 'runtime', 'node', 'node.exe'), cli: join('/app', 'runtime', 'fnloom', 'packages', 'cli', 'bin', 'harness.mjs'), path: [join('/app', 'runtime', 'node')] };
  /** A data folder whose checked runtime is 1.1.0, and the app's own package at `appVersion`. */
  const installed = (appVersion: string, verified = 'm') => files({
    [join('/d', 'runtimes', 'current.json')]: JSON.stringify({ version: '1.1.0', path: at, manifestSha256: 'm', since: 1 }),
    [join(at, '.verified')]: JSON.stringify({ manifestSha256: verified }),
    [join(at, 'runtime.json')]: JSON.stringify({ format: 1, version: '1.1.0' }),
    [join('/app', 'runtime', 'fnloom', 'package.json')]: JSON.stringify({ version: appVersion }),
  });
  it('is preferred when it is checked and newer than the app', () => {
    expect(stagedRuntime('/d', app, 'win32', installed('1.0.0'))).toEqual({ node: join(at, 'node', 'node.exe'), cli: join(at, 'fnloom', 'packages', 'cli', 'bin', 'harness.mjs'), path: [join(at, 'node')] });
  });
  it('is left alone once the app is as new or newer (an app update after a hub update)', () => {
    expect(stagedRuntime('/d', app, 'win32', installed('1.1.0'))).toBeUndefined();
    expect(stagedRuntime('/d', app, 'win32', installed('1.2.0'))).toBeUndefined();
  });
  it('is left alone when the version of the app itself cannot be read', () => {
    const unreadable = installed('1.0.0');
    const read = (path: string) => { if (path === join('/app', 'runtime', 'fnloom', 'package.json')) throw new Error('missing'); return unreadable.read(path); };
    expect(stagedRuntime('/d', app, 'win32', { ...unreadable, read })).toBeUndefined();
    expect(stagedRuntime('/d', app, 'win32', { ...unreadable, read: (path) => path.endsWith('package.json') ? '{}' : unreadable.read(path) })).toBeUndefined();
  });
  it('is left alone when it is not checked, missing, or the installed package itself', () => {
    expect(stagedRuntime('/d', app, 'win32', installed('1.0.0', 'other'))).toBeUndefined();
    expect(stagedRuntime('/d', app, 'linux', files({}))).toBeUndefined();
    expect(stagedRuntime('/d', app, 'linux', files({ [join('/d', 'runtimes', 'current.json')]: JSON.stringify({ path: '' }) }))).toBeUndefined();
    expect(resolveRuntime({ packaged: false, resources: '', repository: '/src/fnloom', platform: 'linux', env: {}, data: '/nowhere' }).node).toBe('node');
  });
});

