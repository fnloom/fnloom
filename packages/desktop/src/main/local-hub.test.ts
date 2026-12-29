import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalHub, READY_LINE, type LocalHubOptions, type LocalHubState } from './local-hub.ts';

/** A child process that does what each test tells it. */
class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4242;
  exitCode: number | null = null;
  connected = true;
  readonly sent: unknown[] = [];
  /** What the child does when asked to stop. */
  onStop: (() => void) | undefined = () => { this.exit(0); };

  send(message: unknown): boolean {
    this.sent.push(message);
    queueMicrotask(() => { this.onStop?.(); });
    return true;
  }

  print(line: string): void { this.stdout.write(`${line}\n`); }

  exit(code: number): void {
    if (this.exitCode !== null) { return; }
    this.exitCode = code;
    this.connected = false;
    this.emit('exit', code);
  }
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fnloom-desktop-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

interface Rig {
  readonly hub: LocalHub;
  readonly spawned: { command: string; args: readonly string[]; options: SpawnOptions; child: FakeChild }[];
  readonly killed: number[];
  readonly kept: number[];
  readonly states: LocalHubState['status'][];
}

function rig(overrides: Partial<LocalHubOptions> = {}, answers: (url: string) => boolean = () => true): Rig {
  const spawned: Rig['spawned'] = [];
  const killed: number[] = [];
  const kept: number[] = [];
  const hub = new LocalHub({
    runtime: () => ({ node: '/app/runtime/node/node.exe', cli: '/app/runtime/fnloom/packages/cli/bin/harness.mjs', path: ['/app/runtime/node'] }),
    data: () => join(dir, 'data'),
    root: () => join(dir, 'files'),
    network: () => true,
    lastPort: () => undefined,
    keepPort: (port) => { kept.push(port); },
    spawn: (command, args, options) => {
      const child = new FakeChild();
      spawned.push({ command, args, options, child });
      return child as unknown as ChildProcess;
    },
    answers: (url) => Promise.resolve(answers(url)),
    killTree: (pid) => { killed.push(pid); for (const s of spawned) { if (s.child.pid === pid) { s.child.exit(1); } } },
    makeFolder: (path) => { mkdirSync(path, { recursive: true }); },
    pickPort: () => Promise.resolve(4420),
    env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', FNLOOM_HOST: '0.0.0.0' },
    platform: 'linux',
    ...overrides,
  });
  const states: LocalHubState['status'][] = [];
  hub.onState((state) => { states.push(state.status); });
  return { hub, spawned, killed, kept, states };
}

/** Wait until the fake child was spawned. */
async function spawnedChild(r: Rig): Promise<FakeChild> {
  await vi.waitFor(() => { expect(r.spawned.length).toBeGreaterThan(0); });
  const last = r.spawned.at(-1);
  if (last === undefined) { throw new Error('nothing spawned'); }
  return last.child;
}

describe('LocalHub', () => {
  it('runs fnloom start with the runtime, the port it picked and the folders, and is running once it says so and answers', async () => {
    const r = rig();
    const started = r.hub.start();
    const child = await spawnedChild(r);
    child.print('hub      hub.listening');
    child.print(`\u001b[32m${READY_LINE}\u001b[0m`);
    expect(await started).toEqual({ status: 'running', url: 'http://127.0.0.1:4420', port: 4420, external: false });

    const { command, args, options } = r.spawned[0]!;
    expect(command).toBe('/app/runtime/node/node.exe');
    expect(args).toEqual(['/app/runtime/fnloom/packages/cli/bin/harness.mjs', 'start', '--port', '4420', '--data', join(dir, 'data'), '--root', join(dir, 'files')]);
    expect(options.cwd).toBe(join(dir, 'files'));
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe', 'ipc']);
    const env = options.env as Record<string, string | undefined>;
    expect(env['PATH']).toBe('/app/runtime/node:/usr/bin');
    expect(env['ELECTRON_RUN_AS_NODE']).toBeUndefined();
    // on the network: the stack's own default (every address)
    expect(env['FNLOOM_HOST']).toBeUndefined();
    expect(r.kept).toEqual([4420]);
    expect(r.states).toEqual(['starting', 'running']);
    expect(r.hub.recent).toContain(READY_LINE);
  });

  it('sees the ready line and keeps characters whole when the output comes in pieces', async () => {
    const r = rig();
    const started = r.hub.start();
    const child = await spawnedChild(r);
    const half = Math.floor(READY_LINE.length / 2);
    child.stdout.write('hub listening on the café ');
    // a two-byte character cut between chunks, then the ready line cut in two
    const cafe = Buffer.from('é\n', 'utf8');
    child.stdout.write(cafe.subarray(0, 1));
    child.stdout.write(Buffer.concat([cafe.subarray(1), Buffer.from(READY_LINE.slice(0, half))]));
    child.stdout.write(`${READY_LINE.slice(half)}\r\n`);
    expect((await started).status).toBe('running');
    expect(r.hub.recent).toEqual(['hub listening on the café é', READY_LINE]);
  });

  it('asks which runtime to use at each start (a hub update installs a newer one while the app runs)', async () => {
    let node = '/app/runtime/node/node.exe';
    const r = rig({ runtime: () => ({ node, cli: '/cli.mjs', path: [] }) });
    const first = r.hub.start();
    (await spawnedChild(r)).print(READY_LINE);
    await first;
    await r.hub.stop();
    node = '/data/runtimes/2.0.0/node/node.exe';
    const second = r.hub.start();
    await vi.waitFor(() => { expect(r.spawned.length).toBe(2); });
    r.spawned.at(1)?.child.print(READY_LINE);
    await second;
    expect(r.spawned.map((s) => s.command)).toEqual(['/app/runtime/node/node.exe', '/data/runtimes/2.0.0/node/node.exe']);
  });

  it('keeps the hub to this computer when the network is off', async () => {
    const r = rig({ network: () => false });
    void r.hub.start();
    await spawnedChild(r);
    expect((r.spawned[0]!.options.env as Record<string, string>)['FNLOOM_HOST']).toBe('127.0.0.1');
  });

  it('fails, with its last lines, when the hub exits while starting', async () => {
    const r = rig();
    const started = r.hub.start();
    const child = await spawnedChild(r);
    child.stderr.write('The hub in /data already has its admin account\n');
    await new Promise((done) => { setImmediate(done); });
    child.exit(1);
    const state = await started;
    expect(state.status).toBe('failed');
    expect(state.status === 'failed' && state.problem).toContain('exit code 1');
    expect(state.status === 'failed' && state.problem).toContain('already has its admin account');
  });

  it('fails when it says it started but its address does not answer', async () => {
    const r = rig({}, () => false);
    const started = r.hub.start();
    const child = await spawnedChild(r);
    child.print(READY_LINE);
    expect((await started).status).toBe('failed');
  });

  it('uses a hub already running on the same data instead of starting another, and leaves it running', async () => {
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'admin.json'), JSON.stringify({ url: 'http://127.0.0.1:4300', email: 'admin@fnloom.local', password: 'p4ssword-long' }));
    const r = rig({}, (url) => url === 'http://127.0.0.1:4300');
    expect(await r.hub.start()).toEqual({ status: 'running', url: 'http://127.0.0.1:4300', port: 4300, external: true });
    expect(r.spawned).toHaveLength(0);
    expect(r.hub.credentials()).toEqual({ url: 'http://127.0.0.1:4300', email: 'admin@fnloom.local', password: 'p4ssword-long' });
    await r.hub.stop();
    expect(r.killed).toEqual([]);
    expect(r.hub.state.status).toBe('stopped');
  });

  it('starts its own when the saved hub does not answer', async () => {
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'admin.json'), JSON.stringify({ url: 'http://127.0.0.1:4300', email: 'admin@fnloom.local', password: 'p4ssword-long' }));
    const r = rig({}, (url) => url !== 'http://127.0.0.1:4300');
    void r.hub.start();
    await spawnedChild(r);
    expect(r.spawned).toHaveLength(1);
  });

  it('stops by asking over the IPC channel, and is stopped once the hub exits', async () => {
    const r = rig();
    const started = r.hub.start();
    const child = await spawnedChild(r);
    child.print(READY_LINE);
    await started;
    await r.hub.stop();
    expect(child.sent).toEqual([{ type: 'fnloom.stop' }]);
    expect(r.killed).toEqual([]);
    expect(r.hub.state.status).toBe('stopped');
    expect(r.hub.pid).toBeUndefined();
    expect(r.states).toEqual(['starting', 'running', 'stopping', 'stopped']);
  });

  it('ends the whole process tree when the hub does not stop within the grace period', async () => {
    const r = rig({ stopGrace: 20 });
    const started = r.hub.start();
    const child = await spawnedChild(r);
    child.onStop = undefined;
    child.print(READY_LINE);
    await started;
    await r.hub.stop();
    expect(r.killed).toEqual([4242]);
    expect(r.hub.state.status).toBe('stopped');
  });

  it('gives up on a hub that does not start in time, and ends it', async () => {
    const r = rig({ startTimeout: 30 });
    const started = r.hub.start();
    await spawnedChild(r);
    const state = await started;
    expect(state.status).toBe('failed');
    expect(state.status === 'failed' && state.problem).toContain('didn\'t start within');
    await vi.waitFor(() => { expect(r.spawned[0]!.child.exitCode).not.toBeNull(); });
  });

  it('says so when a running hub stops on its own', async () => {
    const r = rig();
    const started = r.hub.start();
    const child = await spawnedChild(r);
    child.print(READY_LINE);
    await started;
    child.exit(3);
    expect(r.hub.state.status).toBe('failed');
    expect(r.hub.state.status === 'failed' && r.hub.state.problem).toContain('exit code 3');
  });

  it('starts nothing when stopped while it is still choosing a port', async () => {
    let choose: (port: number) => void = () => undefined;
    const r = rig({ pickPort: () => new Promise<number>((resolve) => { choose = resolve; }) });
    const started = r.hub.start();
    expect(r.hub.active).toBe(true);
    const stopped = r.hub.stop();
    choose(4420);
    await stopped;
    expect((await started).status).toBe('stopped');
    expect(r.spawned).toHaveLength(0);
    expect(r.hub.active).toBe(false);
  });

  it('can start again after the process could not be started at all', async () => {
    const r = rig();
    const started = r.hub.start();
    const child = await spawnedChild(r);
    Object.defineProperty(child, 'pid', { value: undefined });
    child.emit('error', new Error('spawn ENOENT'));
    expect((await started).status).toBe('failed');
    expect(r.hub.active).toBe(false);
    await r.hub.stop();
    void r.hub.start();
    await vi.waitFor(() => { expect(r.spawned).toHaveLength(2); });
  });

  it('is stopped, not failed, when stopped while starting', async () => {
    const r = rig();
    const started = r.hub.start();
    await spawnedChild(r);
    await r.hub.stop();
    expect((await started).status).toBe('stopped');
    expect(r.hub.state.status).toBe('stopped');
  });

  it('starts once when asked twice at the same time', async () => {
    const r = rig();
    const one = r.hub.start();
    const two = r.hub.start();
    const child = await spawnedChild(r);
    child.print(READY_LINE);
    expect(await one).toEqual(await two);
    expect(r.spawned).toHaveLength(1);
  });

  it('puts the runtime first on PATH with ; on Windows, whatever the variable is called', async () => {
    const r = rig({ platform: 'win32', env: { Path: 'C:\\Windows' } });
    void r.hub.start();
    await spawnedChild(r);
    expect((r.spawned[0]!.options.env as Record<string, string>)['Path']).toBe('/app/runtime/node;C:\\Windows');
  });
});

describe('LocalHub with the hub in the background', () => {
  const admin = (port: number): void => {
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'admin.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, email: 'a@b.c', password: 'p' }));
  };

  it('never starts a hub: waits for its own one to answer on the service\'s port', async () => {
    let up = false;
    const r = rig({ background: () => ({ port: 4425 }), pollEvery: 1 }, () => up);
    const started = r.hub.start();
    await vi.waitFor(() => { expect(r.states).toContain('starting'); });
    admin(4425);
    up = true;
    expect(await started).toEqual({ status: 'running', url: 'http://127.0.0.1:4425', port: 4425, external: true, background: true });
    expect(r.spawned).toHaveLength(0);
    // a stop only lets go of it
    await r.hub.stop();
    expect(r.hub.state.status).toBe('stopped');
    expect(r.killed).toEqual([]);
  });

  it('takes no other hub that answers on that port (another data folder)', async () => {
    admin(4999);
    const r = rig({ background: () => ({ port: 4425 }), pollEvery: 1, startTimeout: 30 }, () => true);
    const state = await r.hub.start();
    expect(state.status).toBe('failed');
    expect(r.spawned).toHaveLength(0);
  });

  it('stops waiting when stopped', async () => {
    const r = rig({ background: () => ({ port: 4425 }), pollEvery: 5 }, () => false);
    const started = r.hub.start();
    await vi.waitFor(() => { expect(r.states).toContain('starting'); });
    await r.hub.stop();
    expect((await started).status).toBe('stopped');
  });
});
