/**
 * The stack's supervisor checks every system it runs on its own timer: they share one systems list per check round,
 * so a hub with six systems is asked once every few seconds, not six times (run 3 of the install test saw 72 a minute).
 * And the fs root `fnloom start` sets up is named after the folder it serves.
 */
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, resolve, sep } from 'node:path';
import { InstanceName, SystemName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { bareEnv, fsConfig, installedLaunch, instanceIn, keepWorker, rootNameOf, shared, stripsTypes, WORKER_PARKED_EXIT, workerSandbox, type Child, type SystemSeen } from './stack.ts';

/** A pretend worker process: `exit(code)` ends it. */
function fakeWorker(): Child & { exit(code: number): void } {
  let done: (code: number | null) => void = () => undefined;
  const exited = new Promise<number | null>((resolve) => { done = resolve; });
  const proc: { exitCode: number | null; pid: undefined; kill(): boolean } = { exitCode: null, pid: undefined, kill() { proc.exitCode = 0; done(0); return true; } };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the few members halt() reads
  return { name: 'worker', process: proc as unknown as ChildProcess, exited, exit(code) { proc.exitCode = code; done(code); } };
}

describe('the local workers the stack keeps', () => {
  it('does not start a second worker when it was restarted while waiting after a crash', async () => {
    const started: Array<ReturnType<typeof fakeWorker>> = [];
    const kept = keepWorker(() => { const w = fakeWorker(); started.push(w); return w; }, { delay: 100, crashLog: join(mkdtempSync(join(tmpdir(), 'fnloom-keep-')), 'crashes.log'), recent: () => [] });
    started[0]?.exit(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // an update moved the hub while the crashed one waited to be replaced
    await kept.restart();
    expect(started).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 200));
    // the wait ended: no third one, and the one kept is the restarted one
    expect(started).toHaveLength(2);
    expect(kept.child()).toBe(started[1]);
    await kept.stop();
  });

  it('starts none while the admin has the pool switched off, and none again after one ended because it was', async () => {
    const started: Array<ReturnType<typeof fakeWorker>> = [];
    let on = false;
    const kept = keepWorker(() => { const w = fakeWorker(); started.push(w); return w; }, {
      delay: 50, crashLog: join(mkdtempSync(join(tmpdir(), 'fnloom-keep-')), 'crashes.log'), recent: () => [], allowed: () => on, poll: 20,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(started).toHaveLength(0);
    on = true;
    await expect.poll(() => started.length).toBe(1);
    // the hub parked it: it ends, and no other starts while the switch is off
    on = false;
    started[0]?.exit(WORKER_PARKED_EXIT);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(started).toHaveLength(1);
    expect(kept.child()).toBeUndefined();
    on = true;
    await expect.poll(() => started.length).toBe(2);
    await kept.stop();
  });

  it('runs a worker under the permission model: fnloom’s code, its token’s folder and the content folder to read, nothing to write', () => {
    const root = mkdtempSync(join(tmpdir(), 'fnloom-root-'));
    const flags = workerSandbox(root, [join(root, 'data', 'workers'), join(root, 'data', 'files', 'content')]);
    expect(flags[0]).toBe('--permission');
    expect(flags).toContain(`--allow-fs-read=${resolve(root)}`);
    expect(flags).toContain(`--allow-fs-read=${resolve(root, 'data', 'files', 'content')}`);
    expect(flags.some((flag) => flag.startsWith('--allow-fs-write') || flag.startsWith('--allow-child-process') || flag.startsWith('--allow-worker'))).toBe(false);
    expect(workerSandbox(root, [], [join(root, 'home')])).toContain(`--allow-fs-write=${resolve(root, 'home')}`);
    expect(stripsTypes({ node: '22.20.0' }, {})).toBe(true);
    expect(stripsTypes({ node: '22.11.0' }, {})).toBe(false);
  });

  it('gives a worker only what Node.js and the system need, none of the launcher settings', () => {
    const env = bareEnv({ PATH: '/bin', SystemRoot: 'C:/Windows', TEMP: '/tmp', 'ProgramFiles(x86)': 'C:/P',FNLOOM_DATABASE_URL: 'postgres://u:secret@db', OPENROUTER_API_KEY: 'k', FNLOOM_ADMIN_PASSWORD: 'p', NODE_OPTIONS: '--require x' });
    expect(Object.keys(env).sort()).toEqual(['PATH', 'ProgramFiles(x86)', 'SystemRoot', 'TEMP']);
  });
});

describe('the supervisor\'s shared systems list', () => {
  it('asks once per round however many checks share it, again once the round has passed, and again after a failure', async () => {
    const time = { now: 0 };
    let asked = 0;
    let fail = false;
    const list = shared(() => { asked += 1; return fail ? Promise.reject(new Error('busy')) : Promise.resolve(asked); }, 5_000, () => time.now);
    // six systems' checks, their timers a little apart
    for (const at of [0, 150, 168, 176, 2_133, 2_144]) {
      time.now = at;
      expect(await list()).toBe(1);
    }
    expect(asked).toBe(1);
    time.now = 5_000;
    expect(await list()).toBe(2);
    // a minute of checks every second: one ask per round, twelve in all
    for (let at = 5_000; at < 65_000; at += 1_000) { time.now = at; await list(); }
    expect(asked).toBe(13);
    // a failed list isn't kept: the next check asks again
    fail = true;
    time.now = 70_000;
    await expect(list()).rejects.toThrow('busy');
    fail = false;
    expect(await list()).toBe(15);
  });
});

describe('when the stack calls a system ready', () => {
  const schedule = SystemName.parse('schedule');
  const view = (status: SystemSeen['status'], lastSeenAt: number | undefined): SystemSeen => {
    const seen = lastSeenAt === undefined ? {} : { lastSeenAt };
    return { name: schedule, status, needsConfig: false, configType: { name: 'object' }, ...seen, instances: [{ instance: InstanceName.parse('main'), status, config: { value: {}, version: 1, setBy: 'act_admin', setAt: 1 }, ...seen }] };
  };
  const BOOT = 10_000;

  it('waits for a connection made since it started the hub, not a row a killed hub left saying connected', () => {
    // the row from before the restart: connected, last seen before this boot
    expect(instanceIn([view('connected', BOOT - 5_000)], schedule, undefined, BOOT)?.ready).toBe(false);
    expect(instanceIn([view('connected', BOOT - 5_000)], schedule, InstanceName.parse('main'), BOOT)?.ready).toBe(false);
    // it connected in this boot
    expect(instanceIn([view('connected', BOOT + 6_000)], schedule, undefined, BOOT)?.ready).toBe(true);
    expect(instanceIn([view('connected', BOOT + 6_000)], schedule, InstanceName.parse('main'), BOOT)?.ready).toBe(true);
    // never seen, or disconnected (the hub reconciles stale rows at boot), is not ready
    expect(instanceIn([view('connected', undefined)], schedule, undefined, BOOT)?.ready).toBe(false);
    expect(instanceIn([view('disconnected', BOOT + 6_000)], schedule, undefined, BOOT)?.ready).toBe(false);
    // a stack that didn't start the hub takes the status as it is
    expect(instanceIn([view('connected', BOOT - 5_000)], schedule, undefined)?.ready).toBe(true);
  });
});

describe('the fs root fnloom start sets up', () => {
  it('is named after the folder it serves, or files when the folder has no name of its own', () => {
    expect(rootNameOf(join(sep, 'home', 'you', 'workspace'))).toBe('workspace');
    expect(rootNameOf(join(sep, 'home', 'you', 'My Project'))).toBe('My-Project');
    expect(rootNameOf(join(sep, 'home', 'you', 'notes.v2'))).toBe('notes.v2');
    expect(rootNameOf(parse(process.cwd()).root)).toBe('files');
    expect(fsConfig(join(sep, 'w'), rootNameOf(join(sep, 'w'))).roots.map((r) => r.name)).toEqual(['w']);
    // the repository's own stacks (dev, e2e) keep the name their paths use
    expect(fsConfig(join(sep, 'w')).roots.map((r) => r.name)).toEqual(['harness']);
  });

  it('indexes a folder given only when the person chooses, and the repository stacks whole', () => {
    expect(fsConfig(join(sep, 'w'), 'w', 'none').roots.map((r) => r.index)).toEqual(['none']);
    expect(fsConfig(join(sep, 'w'), 'w', 'on-read').roots.map((r) => r.index)).toEqual(['on-read']);
    expect(fsConfig(join(sep, 'w')).roots.map((r) => r.index)).toEqual(['all']);
  });
});

describe('installedLaunch', () => {
  /** A data folder whose current runtime is `version`, checked. */
  const dataWith = (version: string): { data: string; path: string } => {
    const data = mkdtempSync(join(tmpdir(), 'fnloom-stack-runtime-'));
    const path = join(data, 'runtimes', version);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'runtime.json'), JSON.stringify({ format: 1, version, node: process.execPath, hub: ['{root}/hub.mjs'] }));
    writeFileSync(join(path, '.verified'), JSON.stringify({ manifestSha256: 'm-1' }));
    writeFileSync(join(data, 'runtimes', 'current.json'), JSON.stringify({ version, path, manifestSha256: 'm-1', since: 1 }));
    return { data, path };
  };

  it('starts the hub from an installed runtime as new as this package or newer, never an older one', () => {
    const logged: string[] = [];
    const log = (event: string): void => { logged.push(event); };
    const newer = dataWith('2.0.0');
    expect(installedLaunch(newer.data, '1.0.0', log)).toMatchObject({ version: '2.0.0', node: process.execPath, args: [`${newer.path}/hub.mjs`] });
    expect(installedLaunch(newer.data, '2.0.0', log)?.version).toBe('2.0.0');
    // updated by hand past it (npm install -g): this package's own hub runs, and the log says why
    expect(installedLaunch(newer.data, '2.1.0', log)).toBeUndefined();
    expect(logged).toEqual(['launcher.runtime.older']);
    expect(installedLaunch(mkdtempSync(join(tmpdir(), 'fnloom-stack-runtime-')), '1.0.0', log)).toBeUndefined();
  });
});
