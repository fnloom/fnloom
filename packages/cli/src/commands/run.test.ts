import { join, resolve, sep } from 'node:path';
import { LINK_PROTOCOL, PACKAGE_FORMAT, SystemName, type SystemPackageManifest } from '@fnloom/core';
import { packageHome } from '@fnloom/hub/installer';
import { sealPackage, sha256, zip } from '@fnloom/hub/package';
import { RESTART_CODE, SYSTEM_ENV, linkUrl } from '@fnloom/sdk/server';
import { NETWORK_ALLOW_VAR } from '@fnloom/sdk/server/socket-guard';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli.ts';
import { BUNDLED_SYSTEMS_DIR, defaultDataFolder } from '../local.ts';
import { stopSignalFor, type RunCommand } from '../machine.ts';
import { putFolder, testIo } from '../testing.ts';
import { RUN_POLICY, hubFolder, nextSteps, restartWait, runEnv, runFolders, runSystem } from './run.ts';

const WORK = resolve(sep, 'work');
const manifest = (name: string, version = '1.0.0'): SystemPackageManifest => ({
  format: PACKAGE_FORMAT, name: SystemName.parse(name), version, description: '', protocol: LINK_PROTOCOL,
  server: { entry: 'server/main.js', external: { 'better-sqlite3': '^12.0.0' } }, instances: 'many', runsOn: 'anywhere',
});
const text = (s: string) => new TextEncoder().encode(s);
/** A package zip as `system pack` makes one. */
const packageZip = (name: string, version: string, body = `// ${version}`) => zip(sealPackage(manifest(name, version), [{ path: 'server/main.js', bytes: text(body) }]));
/** A system folder in memory, its entry `server/main.ts`. */
function folder(io: ReturnType<typeof testIo>, dir: string, name: string): void {
  putFolder(io.memory, dir, { 'system.json': JSON.stringify({ ...manifest(name), server: { entry: 'server/main.ts', external: {} } }), 'server/main.ts': '// server' });
}
/** The folder a zip's copy is unpacked into. */
const copyOf = (data: string, version: string, bytes: Uint8Array) => join(data, 'versions', `${version}-${sha256(bytes).slice(0, 12)}`);
/** `system run notes` with its folders in /work/n. */
const runNotes = (io: ReturnType<typeof testIo>, ...args: string[]) => runCli(['system', 'run', 'notes', '--hub', 'https://hub.test', '--data', 'n', ...args], io);

describe('system run: folders and environment', () => {
  it('names a hub’s folder after its link: scheme, host, port, and a link path with a hash', () => {
    const name = (hub: string) => hubFolder(linkUrl(hub));
    expect(name('https://demo.fnloom.com')).toBe('https-demo.fnloom.com');
    expect(name('http://127.0.0.1:4300')).toBe('http-127.0.0.1-4300');
    expect(name('http://[::1]:4300/')).toBe('http---1-4300');
    // plain and TLS on one host are two hubs
    expect(name('http://hub.test')).not.toBe(name('https://hub.test'));
    // a web address's path is not part of the link (both connect to wss://hub.test/link), so it is the same hub
    expect(name('https://hub.test/a')).toBe(name('https://hub.test/b'));
    // two links on one host under different paths are two hubs
    const a = name('wss://hub.test/a/link');
    const b = name('wss://hub.test/b/link');
    expect(a).toMatch(/^https-hub\.test-a-link-[0-9a-f]{8}$/);
    expect(b).not.toBe(a);
    // one folder, whatever the path: no separators, no `..`, nothing Windows refuses
    for (const hub of ['wss://hub.test/a%2F..%2F..%2Fb/link', 'wss://hub.test/..%5C..%5Cx/link', 'wss://hub.test./x./link', `wss://hub.test/${'p/'.repeat(80)}link`]) {
      const folderName = name(hub);
      expect(folderName).not.toMatch(/[\\/:*?"<>|]|\.\.|\.$/);
      expect(folderName.length).toBeLessThanOrEqual(80);
    }
  });

  it('gives the system this machine’s environment, less its identity, the guard’s allowlist and the CLI’s sign-in, then its own', () => {
    const folders = runFolders(join(WORK, 'fs'));
    const env = runEnv({
      PATH: '/bin', HOME: '/home/me', FS_SHELL: 'bash', FNLOOM_HUB: 'ws://other/link', FNLOOM_SYSTEM_NAME: 'other', FNLOOM_PAIRING_TOKEN: 'old',
      [NETWORK_ALLOW_VAR]: '127.0.0.1:1', FNLOOM_TOKEN: 'admin', FNLOOM_ADMIN_PASSWORD: 'secret', UNSET: undefined,
    }, { hub: 'wss://hub/link', name: 'fs', instance: 'main', folders });
    expect(env).toEqual({
      PATH: '/bin', HOME: '/home/me', FS_SHELL: 'bash',
      FNLOOM_HUB: 'wss://hub/link', FNLOOM_SYSTEM_NAME: 'fs', FNLOOM_INSTANCE: 'main',
      FNLOOM_SYSTEM_STATE: folders.state, FNLOOM_SYSTEM_DATA: folders.data, FNLOOM_SYSTEM_CACHE: folders.cache,
      FNLOOM_SUPERVISED: 'true', FNLOOM_RESTART_CODE: String(RESTART_CODE),
    });
    expect(runEnv({}, { hub: 'wss://hub/link', name: 'fs', instance: 'main', folders, token: 'one-time' })[SYSTEM_ENV.pairingToken]).toBe('one-time');
    expect(runEnv({}, { hub: 'wss://hub/link', name: 'fs', instance: 'main', folders, token: '' })[SYSTEM_ENV.pairingToken]).toBeUndefined();
  });

  it('passes a hang-up on as SIGTERM (the SDK stops cleanly on it), and sends nothing on Windows, where the console stops it', () => {
    expect(stopSignalFor('SIGINT', 'linux')).toBe('SIGINT');
    expect(stopSignalFor('SIGTERM', 'darwin')).toBe('SIGTERM');
    expect(stopSignalFor('SIGHUP', 'linux')).toBe('SIGTERM');
    expect(stopSignalFor('SIGINT', 'win32')).toBeUndefined();
    expect(stopSignalFor('SIGHUP', 'win32')).toBeUndefined();
  });

  it('waits longer before each restart in the window: none for the first, then doubling up to the most', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => restartWait(n))).toEqual([0, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
  });
});

describe('system run', () => {
  it('runs a premade system by name as the supervisor would, under <data>/remote/<hub>/<system>/<instance>, with no network guard', async () => {
    const io = testIo();
    folder(io, join(BUNDLED_SYSTEMS_DIR, 'fs'), 'fs');
    expect(await runCli(['system', 'run', 'fs', '--hub', 'https://demo.fnloom.com'], io)).toBe(0);
    const root = join(defaultDataFolder(), 'remote', 'https-demo.fnloom.com', 'fs', 'main');
    expect(io.machine.folders).toEqual([join(root, 'state'), join(root, 'data'), join(root, 'cache')]);
    const [launched] = io.machine.launched;
    expect(launched?.run).toBe(process.execPath);
    // the tsx loader and the entry: no network guard preloaded
    expect(launched?.args).toHaveLength(3);
    expect(launched?.args[0]).toBe('--import');
    expect(launched?.args[1]).toMatch(/^file:.*tsx/);
    expect(launched?.args[2]).toBe(join(BUNDLED_SYSTEMS_DIR, 'fs', 'server', 'main.ts'));
    expect(launched?.cwd).toBe(join(BUNDLED_SYSTEMS_DIR, 'fs'));
    expect(launched?.env).toMatchObject({ FNLOOM_HUB: 'wss://demo.fnloom.com/link', FNLOOM_SYSTEM_NAME: 'fs', FNLOOM_INSTANCE: 'main', FNLOOM_SYSTEM_STATE: join(root, 'state') });
    expect(launched?.env[SYSTEM_ENV.pairingToken]).toBeUndefined();
    expect(io.lines).toEqual([
      'running fs 1.0.0 here, connected to wss://demo.fnloom.com/link',
      `its folders: ${root} (state/ keeps its paired key, so a restart reconnects without pairing again)`,
      nextSteps('code'),
      'Ctrl+C stops it.',
    ]);
  });

  it('keeps two hubs on one host apart: their own folders, so their own keys', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    expect(await runCli(['system', 'run', 'notes', '--hub', 'wss://hub.test/one/link'], io)).toBe(0);
    expect(await runCli(['system', 'run', 'notes', '--hub', 'wss://hub.test/two/link'], io)).toBe(0);
    expect(await runCli(['system', 'run', 'notes', '--hub', 'http://hub.test'], io)).toBe(0);
    const states = io.machine.launched.map((command) => command.env[SYSTEM_ENV.state]);
    expect(new Set(states).size).toBe(3);
  });

  it('runs a folder in place, as another instance, with its folders under --data', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    expect(await runCli(['system', 'run', './notes', '--hub', 'http://127.0.0.1:4300', '--instance', 'two', '--data', 'here'], io)).toBe(0);
    const [launched] = io.machine.launched;
    expect(launched?.cwd).toBe(join(WORK, 'notes'));
    expect(launched?.env).toMatchObject({ FNLOOM_HUB: 'ws://127.0.0.1:4300/link', FNLOOM_INSTANCE: 'two', FNLOOM_SYSTEM_DATA: join(WORK, 'here', 'data') });
    expect(io.lines[0]).toBe('running notes@two 1.0.0 here, connected to ws://127.0.0.1:4300/link');
    // a folder keeps the person's own home
    expect(launched?.env['HOME']).toBe(io.env['HOME']);
  });

  it('unpacks a zip once (with its npm externals) and reuses that copy for the same zip', async () => {
    const io = testIo();
    const data = join(WORK, 'db');
    const first = packageZip('database', '1.0.0');
    io.memory.put(join(WORK, 'db.zip'), first);
    const run = () => runCli(['system', 'run', 'db.zip', '--hub', 'https://hub.test', '--data', 'db'], io);
    expect(await run()).toBe(0);
    expect(io.machine.unpacked).toEqual([copyOf(data, '1.0.0', first)]);
    expect(io.machine.launched[0]?.args[2]).toBe(join(copyOf(data, '1.0.0', first), 'server', 'main.js'));
    // the home its npm installs had (puppeteer's Chrome is kept under it), as the supervisor runs a fetched package
    expect(io.machine.launched[0]?.env['HOME']).toBe(packageHome(copyOf(data, '1.0.0', first)));
    expect(io.lines[0]).toContain('unpacking version 1.0.0');
    expect(await run()).toBe(0);
    expect(io.machine.unpacked).toHaveLength(1);
    expect(io.machine.launched[1]?.args[2]).toBe(join(copyOf(data, '1.0.0', first), 'server', 'main.js'));
  });

  it('unpacks a zip rebuilt at the same version into a copy of its own, leaving the one a run may still use', async () => {
    const io = testIo();
    const data = join(WORK, 'db');
    const first = packageZip('database', '1.0.0');
    const rebuilt = packageZip('database', '1.0.0', '// fixed');
    const run = async (bytes: Uint8Array) => {
      io.memory.now += 1;
      io.memory.put(join(WORK, 'db.zip'), bytes);
      return runCli(['system', 'run', 'db.zip', '--hub', 'https://hub.test', '--data', 'db'], io);
    };
    expect(await run(first)).toBe(0);
    expect(await run(rebuilt)).toBe(0);
    expect(io.machine.unpacked).toEqual([copyOf(data, '1.0.0', first), copyOf(data, '1.0.0', rebuilt)]);
    expect(io.machine.launched[1]?.args[2]).toBe(join(copyOf(data, '1.0.0', rebuilt), 'server', 'main.js'));
    expect(io.memory.text(join(copyOf(data, '1.0.0', rebuilt), 'server', 'main.js'))).toBe('// fixed');
    expect(await io.files.stat(copyOf(data, '1.0.0', first))).toBeDefined();
  });

  it('keeps the newest other copy, removes older ones, and leaves one it can’t remove for next time', async () => {
    const io = testIo();
    const data = join(WORK, 'db');
    const zips = ['1.0.0', '1.1.0', '1.2.0', '1.3.0'].map((version) => packageZip('database', version));
    const [v1, v2, v3, v4] = zips.map((bytes, i) => copyOf(data, `1.${String(i)}.0`, bytes));
    const run = async (bytes: Uint8Array | undefined) => {
      io.memory.now += 1;
      io.memory.put(join(WORK, 'db.zip'), bytes ?? new Uint8Array());
      return runCli(['system', 'run', 'db.zip', '--hub', 'https://hub.test', '--data', 'db'], io);
    };
    expect(await run(zips[0])).toBe(0);
    expect(await run(zips[1])).toBe(0);
    expect(await run(zips[2])).toBe(0);
    expect(await io.files.stat(v1 ?? '')).toBeUndefined();
    expect(await io.files.stat(v2 ?? '')).toBeDefined();
    expect(await io.files.stat(v3 ?? '')).toBeDefined();
    // a copy in use (a locked file on Windows) can't be removed: the run goes on
    const remove = io.memory.remove.bind(io.memory);
    io.memory.remove = (path) => (path === v2 ? Promise.reject(new Error('EBUSY: resource busy or locked')) : remove(path));
    expect(await run(zips[3])).toBe(0);
    expect(await io.files.stat(v2 ?? '')).toBeDefined();
    expect(await io.files.stat(v4 ?? '')).toBeDefined();
    expect(io.machine.launched.at(-1)?.args[2]).toBe(join(v4 ?? '', 'server', 'main.js'));
  });

  it('unpacks again a copy whose unpack was cut short', async () => {
    const io = testIo();
    const bytes = packageZip('database', '1.0.0');
    io.memory.put(join(WORK, 'db.zip'), bytes);
    // a system.json there, but no marker: the npm install never finished
    io.memory.put(join(copyOf(join(WORK, 'db'), '1.0.0', bytes), 'system.json'), JSON.stringify(manifest('database')));
    expect(await runCli(['system', 'run', 'db.zip', '--hub', 'https://hub.test', '--data', 'db'], io)).toBe(0);
    expect(io.machine.unpacked).toHaveLength(1);
  });

  it('takes the pairing token from --token, from stdin with --token -, or from FNLOOM_PAIRING_TOKEN; an empty one is none', async () => {
    const tokenOf = async (args: readonly string[], options: Parameters<typeof testIo>[0] = {}) => {
      const io = testIo(options);
      folder(io, join(WORK, 'notes'), 'notes');
      expect(await runNotes(io, ...args)).toBe(0);
      return { token: io.machine.launched[0]?.env[SYSTEM_ENV.pairingToken], io };
    };
    const typed = await tokenOf(['--token', 'typed']);
    expect(typed.token).toBe('typed');
    expect(typed.io.warnings).toEqual(['--token on the command line can be seen by other programs on this machine. Set FNLOOM_PAIRING_TOKEN instead, or pass --token - and give it on stdin.']);
    expect(typed.io.lines).toContain(nextSteps('token'));
    expect((await tokenOf(['--token', '-'], { stdin: ['', 'piped'] })).token).toBe('piped');
    const fromEnv = await tokenOf([], { env: { FNLOOM_PAIRING_TOKEN: 'from-env' } });
    expect(fromEnv.token).toBe('from-env');
    expect(fromEnv.io.warnings).toEqual([]);
    expect((await tokenOf(['--token', 'flag'], { env: { FNLOOM_PAIRING_TOKEN: 'from-env' } })).token).toBe('flag');
    expect((await tokenOf([], { env: { FNLOOM_PAIRING_TOKEN: '' } })).token).toBeUndefined();
    const empty = await tokenOf(['--token', '']);
    expect(empty.token).toBeUndefined();
    expect(empty.io.warnings).toEqual([]);
    expect(empty.io.lines).toContain(nextSteps('code'));
    // an empty --token falls back to the variable, as no --token does
    expect((await tokenOf(['--token', ' '], { env: { FNLOOM_PAIRING_TOKEN: 'from-env' } })).token).toBe('from-env');
  });

  it('stops giving the token to restarts once the system has paired and kept its key', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    io.machine.exits = [RESTART_CODE, 0];
    // the first start pairs, and keeps its key in its state folder
    io.machine.onLaunch = () => { io.memory.put(join(WORK, 'n', 'state', 'key.json'), '{}'); };
    expect(await runNotes(io, '--token', 'one-time')).toBe(0);
    expect(io.machine.launched.map((command) => command.env[SYSTEM_ENV.pairingToken])).toEqual(['one-time', undefined]);
  });

  it('says a system paired before reconnects with its key', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    io.memory.put(join(WORK, 'n', 'state', 'key.json'), '{}');
    expect(await runNotes(io)).toBe(0);
    expect(io.lines).toContain(nextSteps('paired'));
  });

  it('starts the system again when it exits with the restart code, and ends with its own exit code otherwise', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    io.machine.exits = [RESTART_CODE, RESTART_CODE, 3];
    expect(await runNotes(io)).toBe(3);
    expect(io.machine.launched).toHaveLength(3);
    expect(io.lines).toContain('notes asked to restart: starting it again');
    expect(io.lines).toContain('notes asked to restart: starting it again in 1 s');
    expect(io.machine.waits).toEqual([1_000]);
    expect(io.warnings).toEqual(['notes stopped with exit code 3']);
    // a process that never started is a failure
    io.machine.exits = [-1];
    expect(await runNotes(io)).toBe(1);
  });

  it('caps restarts in the window, waiting longer before each, and counts afresh once they are spread out', async () => {
    const command: RunCommand = { run: 'node', args: [], cwd: WORK, env: {} };
    const capped = testIo();
    capped.machine.exits = Array.from({ length: 20 }, () => RESTART_CODE);
    expect(await runSystem(capped, () => Promise.resolve(command), 'notes', { ...RUN_POLICY, clock: () => 1_000_000 })).toBe(1);
    expect(capped.machine.launched).toHaveLength(RUN_POLICY.maxRestarts + 1);
    expect(capped.machine.waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000]);
    expect(capped.warnings).toEqual(['notes asked to restart 11 times in 10 minutes: not starting it again']);
    const spread = testIo();
    spread.machine.exits = [...Array.from({ length: 15 }, () => RESTART_CODE), 0];
    let now = 0;
    expect(await runSystem(spread, () => Promise.resolve(command), 'notes', { ...RUN_POLICY, clock: () => (now += RUN_POLICY.window + 1) })).toBe(0);
    expect(spread.machine.launched).toHaveLength(16);
    expect(spread.machine.waits).toEqual([]);
  });

  it('passes a stop on and ends cleanly once the system exits, whatever code it exits with, without starting it again', async () => {
    for (const onStop of [0, RESTART_CODE, 1]) {
      const io = testIo();
      folder(io, join(WORK, 'notes'), 'notes');
      io.machine.exits = [{ onStop }];
      const running = runNotes(io);
      await vi.waitFor(() => { expect(io.machine.launched).toHaveLength(1); });
      expect(io.machine.signal('SIGTERM')).toBe(true);
      expect(await running).toBe(0);
      expect(io.machine.stops).toEqual(['SIGTERM']);
      expect(io.machine.launched).toHaveLength(1);
      expect(io.machine.kills).toBe(0);
      expect(io.warnings).toEqual([]);
      expect(io.machine.signal('SIGINT')).toBe(false);
    }
  });

  it('passes a hang-up on as a stop', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    io.machine.exits = ['hold'];
    const running = runNotes(io);
    await vi.waitFor(() => { expect(io.machine.launched).toHaveLength(1); });
    io.machine.signal('SIGHUP');
    expect(await running).toBe(0);
    expect(io.machine.stops).toEqual(['SIGHUP']);
  });

  it('ends a system that has not stopped after the grace period, or at a second signal', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    io.machine.exits = [{ onStop: 'ignore' }];
    const running = runNotes(io);
    await vi.waitFor(() => { expect(io.machine.launched).toHaveLength(1); });
    io.machine.signal('SIGINT');
    expect(await running).toBe(0);
    expect(io.machine.waits).toEqual([RUN_POLICY.grace]);
    expect(io.machine.kills).toBe(1);
    expect(io.warnings).toEqual(['notes has not stopped after 10 s: ending it']);

    const twice = testIo();
    folder(twice, join(WORK, 'notes'), 'notes');
    twice.machine.exits = [{ onStop: 'ignore' }];
    twice.machine.timersHeld = true;
    const again = runNotes(twice);
    await vi.waitFor(() => { expect(twice.machine.launched).toHaveLength(1); });
    twice.machine.signal('SIGINT');
    twice.machine.signal('SIGINT');
    expect(await again).toBe(0);
    expect(twice.machine.stops).toEqual(['SIGINT']);
    expect(twice.machine.kills).toBe(1);
  });

  it('refuses a hub address it can’t use, something that is no system, and a missing --hub', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    expect(await runCli(['system', 'run', 'notes', '--hub', 'ftp://hub.test'], io)).toBe(1);
    expect(io.warnings.at(-1)).toContain('is not a hub address');
    expect(await runCli(['system', 'run', 'nothing-here', '--hub', 'https://hub.test'], io)).toBe(1);
    expect(io.warnings.at(-1)).toContain('nothing-here is not a premade system');
    expect(await runCli(['system', 'run', 'notes'], io)).toBe(2);
    expect(io.machine.launched).toEqual([]);
  });
});
