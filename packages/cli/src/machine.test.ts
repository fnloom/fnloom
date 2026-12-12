/**
 * The real machine (`nodeMachine`) on a temporary folder: reading a system folder, unpacking a package zip, making
 * folders, starting a process and getting its exit code (or -1 when it never starts), stopping and killing one, the
 * stop signals it listens for (and stops listening for), and its timers.
 */
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LINK_PROTOCOL, PACKAGE_FORMAT, SystemName, type SystemPackageManifest } from '@fnloom/core';
import { sealPackage, zip } from '@fnloom/hub/package';
import { afterAll, describe, expect, it } from 'vitest';
import { nodeMachine, type StopSignal } from './machine.ts';

const root = mkdtempSync(join(tmpdir(), 'fnloom-cli-machine-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const manifest: SystemPackageManifest = {
  format: PACKAGE_FORMAT, name: SystemName.parse('notes'), version: '1.0.0', description: '', protocol: LINK_PROTOCOL,
  server: { entry: 'server/main.js', external: {} }, instances: 'many', runsOn: 'anywhere',
};
const text = (s: string) => new TextEncoder().encode(s);
const machine = nodeMachine({});
const node = (code: string) => ({ run: process.execPath, args: ['-e', code], cwd: root, env: { PATH: process.env['PATH'] ?? '' } });

describe('nodeMachine', () => {
  it('reads a system folder’s system.json', async () => {
    const dir = join(root, 'folder');
    mkdirSync(join(dir, 'server'), { recursive: true });
    writeFileSync(join(dir, 'system.json'), JSON.stringify(manifest));
    writeFileSync(join(dir, 'server', 'main.js'), '// server');
    const found = await machine.describe(dir);
    expect(found.manifest.name).toBe('notes');
    expect(found.dir).toBe(dir);
    await expect(machine.describe(join(root, 'missing'))).rejects.toThrow();
  });

  it('unpacks a package zip into a folder', async () => {
    const dir = join(root, 'unpacked');
    const bytes = zip(sealPackage(manifest, [{ path: 'server/main.js', bytes: text('// unpacked') }]));
    const found = await machine.unpack(bytes, dir);
    expect(found.manifest.version).toBe('1.0.0');
    expect(statSync(join(dir, 'server', 'main.js')).isFile()).toBe(true);
    await expect(machine.unpack(text('not a zip'), join(root, 'bad'))).rejects.toThrow();
  });

  it('makes folders and their parents', async () => {
    const paths = [join(root, 'a', 'b', 'c'), join(root, 'd')];
    await machine.makeFolders(paths);
    for (const path of paths) { expect(statSync(path).isDirectory()).toBe(true); }
  });

  it('starts a process and settles with its exit code, or -1 when it never starts', async () => {
    expect(await machine.launch(node('process.exit(3)')).exited).toBe(3);
    expect(await machine.launch({ ...node(''), run: join(root, 'no-such-program') }).exited).toBe(-1);
  });

  it('ends a process that keeps running when it is killed', async () => {
    const child = machine.launch(node('setInterval(() => {}, 1000)'));
    child.stop('SIGHUP');
    child.kill();
    expect(await child.exited).not.toBe(0);
  });

  it('listens for the stop signals until told to stop listening', () => {
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    const before = signals.map((signal) => process.listenerCount(signal));
    const heard: StopSignal[] = [];
    const off = machine.onStop((signal) => { heard.push(signal); });
    for (const [i, signal] of signals.entries()) {
      expect(process.listenerCount(signal)).toBe((before[i] ?? 0) + 1);
      const listener = process.listeners(signal).at(-1);
      if (listener === undefined) { throw new Error(`no ${signal} listener`); }
      Reflect.apply(listener, process, [signal]);
    }
    if (process.platform === 'win32') {
      const listener = process.listeners('SIGBREAK').at(-1);
      if (listener === undefined) { throw new Error('no SIGBREAK listener'); }
      Reflect.apply(listener, process, ['SIGBREAK']);
    }
    expect(heard).toEqual(process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGINT'] : ['SIGINT', 'SIGTERM', 'SIGHUP']);
    off();
    expect(signals.map((signal) => process.listenerCount(signal))).toEqual(before);
  });

  it('runs a timer later, unless it is cancelled first', async () => {
    const fired: string[] = [];
    const cancel = machine.later(1, () => { fired.push('cancelled'); });
    cancel();
    await new Promise<void>((done) => { machine.later(1, () => { fired.push('ran'); done(); }); });
    expect(fired).toEqual(['ran']);
  });
});
