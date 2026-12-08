import { join, resolve, sep } from 'node:path';
import { LINK_PROTOCOL, PACKAGE_FORMAT, SystemName, type SystemPackageManifest } from '@fnloom/core';
import { sealPackage, zip } from '@fnloom/hub/package';
import { RESTART_CODE, SYSTEM_ENV } from '@fnloom/sdk/server';
import { NETWORK_ALLOW_VAR } from '@fnloom/sdk/server/socket-guard';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli.ts';
import { BUNDLED_SYSTEMS_DIR, defaultDataFolder } from '../local.ts';
import { putFolder, testIo } from '../testing.ts';
import { hubFolder, nextSteps, runEnv, runFolders } from './run.ts';

const WORK = resolve(sep, 'work');
const manifest = (name: string, version = '1.0.0'): SystemPackageManifest => ({
  format: PACKAGE_FORMAT, name: SystemName.parse(name), version, description: '', protocol: LINK_PROTOCOL,
  server: { entry: 'server/main.js', external: { 'better-sqlite3': '^12.0.0' } }, instances: 'many',
});
const text = (s: string) => new TextEncoder().encode(s);
/** A package zip as `system pack` makes one. */
const packageZip = (name: string, version: string) => zip(sealPackage(manifest(name, version), [{ path: 'server/main.js', bytes: text(`// ${version}`) }]));
/** A system folder in memory, its entry `server/main.ts`. */
function folder(io: ReturnType<typeof testIo>, dir: string, name: string): void {
  putFolder(io.memory, dir, { 'system.json': JSON.stringify({ ...manifest(name), server: { entry: 'server/main.ts', external: {} } }), 'server/main.ts': '// server' });
}

describe('system run: folders and environment', () => {
  it('names a hub’s folder after its host, with its port when it has one', () => {
    expect(hubFolder('https://demo.fnloom.com')).toBe('demo.fnloom.com');
    expect(hubFolder('http://127.0.0.1:4300')).toBe('127.0.0.1-4300');
    expect(hubFolder('http://[::1]:4300/')).toBe('--1-4300');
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
  });
});

describe('system run', () => {
  it('runs a premade system by name as the supervisor would, under ~/.fnloom/remote/<hub>/<system>/<instance>, with no network guard', async () => {
    const io = testIo();
    folder(io, join(BUNDLED_SYSTEMS_DIR, 'fs'), 'fs');
    expect(await runCli(['system', 'run', 'fs', '--hub', 'https://demo.fnloom.com'], io)).toBe(0);
    const root = join(defaultDataFolder(), 'remote', 'demo.fnloom.com', 'fs', 'main');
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

  it('runs a folder in place, as another instance, with its folders under --data', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    expect(await runCli(['system', 'run', './notes', '--hub', 'http://127.0.0.1:4300', '--instance', 'two', '--data', 'here'], io)).toBe(0);
    const [launched] = io.machine.launched;
    expect(launched?.cwd).toBe(join(WORK, 'notes'));
    expect(launched?.env).toMatchObject({ FNLOOM_HUB: 'ws://127.0.0.1:4300/link', FNLOOM_INSTANCE: 'two', FNLOOM_SYSTEM_DATA: join(WORK, 'here', 'data') });
    expect(io.lines[0]).toBe('running notes@two 1.0.0 here, connected to ws://127.0.0.1:4300/link');
  });

  it('unpacks a zip once per version (with its npm externals), reuses it, and drops the old version for a new one', async () => {
    const io = testIo();
    const data = join(WORK, 'db');
    io.memory.put(join(WORK, 'db.zip'), packageZip('database', '1.0.0'));
    const run = () => runCli(['system', 'run', 'db.zip', '--hub', 'https://hub.test', '--data', 'db'], io);
    expect(await run()).toBe(0);
    expect(io.machine.unpacked).toEqual([join(data, 'versions', '1.0.0')]);
    expect(io.machine.launched[0]?.args[2]).toBe(join(data, 'versions', '1.0.0', 'server', 'main.js'));
    expect(io.lines[0]).toContain('unpacking version 1.0.0');
    expect(await run()).toBe(0);
    expect(io.machine.unpacked).toHaveLength(1);
    expect(io.machine.launched[1]?.args[2]).toBe(join(data, 'versions', '1.0.0', 'server', 'main.js'));
    io.memory.put(join(WORK, 'db.zip'), packageZip('database', '1.1.0'));
    expect(await run()).toBe(0);
    expect(io.machine.unpacked).toEqual([join(data, 'versions', '1.0.0'), join(data, 'versions', '1.1.0')]);
    expect(await io.files.stat(join(data, 'versions', '1.0.0'))).toBeUndefined();
    expect(io.memory.text(join(data, 'versions', '1.1.0', 'server', 'main.js'))).toBe('// 1.1.0');
  });

  it('unpacks again a version whose unpack was cut short', async () => {
    const io = testIo();
    io.memory.put(join(WORK, 'db.zip'), packageZip('database', '1.0.0'));
    // a system.json there, but no marker: the npm install never finished
    io.memory.put(join(WORK, 'db', 'versions', '1.0.0', 'system.json'), JSON.stringify(manifest('database')));
    expect(await runCli(['system', 'run', 'db.zip', '--hub', 'https://hub.test', '--data', 'db'], io)).toBe(0);
    expect(io.machine.unpacked).toHaveLength(1);
  });

  it('takes the pairing token from --token, from stdin with --token -, or from FNLOOM_PAIRING_TOKEN, and says what the admin does next', async () => {
    const tokenOf = async (args: readonly string[], options: Parameters<typeof testIo>[0] = {}) => {
      const io = testIo(options);
      folder(io, join(WORK, 'notes'), 'notes');
      expect(await runCli(['system', 'run', 'notes', '--hub', 'https://hub.test', '--data', 'n', ...args], io)).toBe(0);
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
  });

  it('says a system paired before reconnects with its key', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    io.memory.put(join(WORK, 'n', 'state', 'key.json'), '{}');
    expect(await runCli(['system', 'run', 'notes', '--hub', 'https://hub.test', '--data', 'n'], io)).toBe(0);
    expect(io.lines).toContain(nextSteps('paired'));
  });

  it('starts the system again when it exits with the restart code, and ends with its own exit code otherwise', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    io.machine.exits = [RESTART_CODE, RESTART_CODE, 3];
    expect(await runCli(['system', 'run', 'notes', '--hub', 'https://hub.test', '--data', 'n'], io)).toBe(3);
    expect(io.machine.launched).toHaveLength(3);
    expect(io.lines.filter((line) => line === 'notes asked to restart: starting it again')).toHaveLength(2);
    expect(io.warnings).toEqual(['notes stopped with exit code 3']);
    // a process that never started is a failure
    io.machine.exits = [-1];
    expect(await runCli(['system', 'run', 'notes', '--hub', 'https://hub.test', '--data', 'n'], io)).toBe(1);
  });

  it('passes Ctrl+C and SIGTERM on to the system, ends cleanly once it stops, and stops listening for them', async () => {
    const io = testIo();
    folder(io, join(WORK, 'notes'), 'notes');
    io.machine.exits = ['hold'];
    const running = runCli(['system', 'run', 'notes', '--hub', 'https://hub.test', '--data', 'n'], io);
    await vi.waitFor(() => { expect(io.machine.launched).toHaveLength(1); });
    expect(io.machine.signal('SIGTERM')).toBe(true);
    expect(await running).toBe(0);
    expect(io.machine.stops).toEqual(['SIGTERM']);
    expect(io.machine.launched).toHaveLength(1);
    expect(io.machine.signal('SIGINT')).toBe(false);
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
