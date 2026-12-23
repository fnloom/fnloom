/**
 * The hub's workers, whole (`npm run test:updates`): a real stack as `fnloom start` runs it (`startStack`), its hub
 * and two local workers the launcher keeps, with a test extension (`workers-extension.ts`) that runs the hub's heavy
 * work and measures how long the hub's event loop was held meanwhile. It proves:
 *
 * - the hub stays responsive while a 50,000-row spreadsheet converts on a worker, and was held about two seconds while
 *   the same conversion ran in the hub (the admin's switch off: the fallback);
 * - vector searches over 100,000 vectors run on the store's thread, not on the hub's loop;
 * - cancelling a run cancels its conversion: the worker that can't stop is ended, and the launcher starts another;
 * - a worker that dies mid-task: the task is tried again and finishes, and the launcher replaces the worker;
 * - a hub restart keeps the workers (the launcher owns them), and a task the old hub had leased finishes on the new
 *   one, its result kept for the next asker.
 *
 * Ports above 4600 (`ports.ts`), a temporary data folder, no model and no network beyond this machine.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QualifiedName, type RunId, type WorkersView } from '@fnloom/core';
import { workbookFile } from '@fnloom/sdk/server/documents/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { signIn, waitFor, type SignedIn } from '../../scripts/hub-client.ts';
import { clientInfo } from '../../scripts/session.ts';
import { fsConfig, startStack, type Stack } from '../../scripts/stack.ts';
import { testPort } from './ports.ts';

const PORT = testPort(4961, 6);
const ADMIN = { email: 'workers@example.com', password: 'workers-test-password' };
const EXTENSION = fileURLToPath(new URL('./workers-extension.ts', import.meta.url));
const CONVERT_FN = QualifiedName.parse('hub/test_convert');
const ROWS = 50_000;
const METRICS_TOKEN = 'a-metrics-token-only-the-autoscaler-has-0123';

const data = mkdtempSync(join(tmpdir(), 'fnloom-workers-'));
const log = join(data, 'processes.log');
const sheet = join(data, 'budget.xlsx');
let stack: Stack | undefined;
let admin: SignedIn;

/** What a measured route answers. */
const Measured = z.object({ ranOn: z.string().optional(), ms: z.number(), maxBlocked: z.number(), hits: z.array(z.number()).optional(), error: z.string().optional() }).loose();

/** Post to a test route. */
async function post(action: string, input: object = {}): Promise<z.infer<typeof Measured>> {
  const response = await fetch(`http://127.0.0.1:${PORT}/_test/workers/${action}`, { method: 'POST', body: JSON.stringify(input) });
  return Measured.parse(await response.json());
}

/** The hub's pid. */
async function hubPid(): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${PORT}/_test/workers/pid`);
  return z.object({ pid: z.number() }).parse(await response.json()).pid;
}

/**
 * Call the hub, retrying while it sheds load: right after it converted in the hub (held for seconds) it answers 503
 * until its loop has been healthy for a moment.
 */
async function unshed<T>(call: () => Promise<T>): Promise<T> {
  const until = Date.now() + 30_000;
  for (;;) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof Error && 'status' in error && error.status === 503) || Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

/** Switch handing work to workers. */
async function setWorkers(enabled: boolean): Promise<void> {
  await unshed(() => admin.hub.call('setWorkers', { enabled }));
}

/** The Workers page as an admin sees it. */
function view(): Promise<WorkersView> {
  return unshed(() => admin.hub.call('workers', {}));
}

/** Wait until a worker is running a task; it. */
async function busyWorker(): Promise<WorkersView['workers'][number]> {
  return waitFor('a worker to be busy', async () => (await view()).workers.find((worker) => worker.state === 'busy'), { timeout: 30_000, every: 100 });
}

/** Wait until the launcher has both workers connected, and return them. */
async function bothWorkers(): Promise<WorkersView['workers']> {
  return waitFor('both workers to connect', async () => {
    const workers = (await view()).workers.filter((worker) => worker.state !== 'stopping');
    return workers.length === 2 ? workers : undefined;
  }, { timeout: 60_000, every: 250 });
}

beforeAll(async () => {
  // a 50,000-row, 10-column spreadsheet: about 2 seconds of parsing
  const rows = Array.from({ length: ROWS }, (_, i) => [i, `Item ${i}`, `G${i % 37}`, i % 91, (i * 7) % 1000 / 10, `a${i}`, i * 3, `c${i % 11}`, i % 2 === 0, `row ${i} of the budget`]);
  writeFileSync(sheet, workbookFile({ Budget: [['id', 'name', 'group', 'qty', 'price', 'a', 'b', 'c', 'd', 'e'], ...rows] }));
  process.env['FNLOOM_HOST'] = '127.0.0.1';
  stack = await startStack({
    port: PORT, data, admin: ADMIN, build: false, watch: false, only: new Set(['hub']),
    systems: { fs: fsConfig(data) },
    hubEnv: { FNLOOM_EXTENSIONS: EXTENSION, FNLOOM_HTTPS: 'false', FNLOOM_LOG_FILES: 'false', FNLOOM_WORKERS_LOCAL: '2', FNLOOM_WORKER_CANCEL_GRACE: '300', FNLOOM_WORKERS_METRICS_TOKEN: METRICS_TOKEN },
    // as `fnloom start` runs it: the hub supervised (restarted when it dies), the workers kept by the launcher
    restart: { delay: 500, every: 2_000, misses: 60 },
    workers: { count: 2 },
    // a cold start under tsx on a busy machine can take minutes
    timeout: 480_000,
    output: (component, line) => { appendFileSync(log, `${component} ${line}\n`); },
  });
  admin = stack.admin;
  await bothWorkers();
}, 600_000);

afterAll(async () => {
  if (stack !== undefined) {
    admin.close();
    await stack.stop();
  }
  if (process.env['FNLOOM_E2E_KEEP_LOG'] !== undefined) copyFileSync(log, process.env['FNLOOM_E2E_KEEP_LOG']);
  rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}, 60_000);

describe('the hub\'s workers', { timeout: 300_000 }, () => {
  it('keep the hub responsive while a 50,000-row spreadsheet converts; with the switch off a process of its own does, and the hub stays responsive', async () => {
    await setWorkers(false);
    const before = await post('convert', { file: sheet });
    expect(before.ranOn).toBe('hub');
    await setWorkers(true);
    // switched off, the local workers ended; switched on, the launcher starts them again
    await bothWorkers();
    const after = await post('convert', { file: sheet });
    expect(after.ranOn).toBe('worker');
    console.info('workers: 50,000-row spreadsheet', { inHub: { ms: before.ms, maxBlocked: before.maxBlocked }, onWorker: { ms: after.ms, maxBlocked: after.maxBlocked } });
    // the longest hold left is copying the input and collecting garbage (70–180 ms on a loaded machine), not the parse
    expect(after.maxBlocked).toBeLessThan(300);
    // about 2 seconds of parsing: with no worker it runs in a process the hub starts, never on the hub's own loop
    expect(before.maxBlocked).toBeLessThan(300);
    expect((await view()).loop.held.some((hold) => hold.during.includes('hub/convert') && hold.ms > 500)).toBe(false);
    expect((await view()).tasks.onWorkers).toBeGreaterThanOrEqual(1);
  });

  it('run vector searches over 100,000 vectors off the hub\'s loop', async () => {
    await fetch(`http://127.0.0.1:${PORT}/_test/workers/vectors`, { method: 'POST', body: JSON.stringify({ count: 100_000 }) });
    const inline = await post('search', { mode: 'inline' });
    const thread = await post('search', { mode: 'thread' });
    console.info('workers: three searches, 100,000 vectors × 768', { inline: { ms: inline.ms, maxBlocked: inline.maxBlocked }, thread: { ms: thread.ms, maxBlocked: thread.maxBlocked } });
    expect(thread.hits).toEqual([20, 20, 20]);
    expect(inline.hits).toEqual([20, 20, 20]);
    expect(thread.maxBlocked).toBeLessThan(inline.maxBlocked);
    expect(thread.maxBlocked).toBeLessThan(200);
  });

  it('cancel a run\'s conversion with the run: the worker that can\'t stop is ended and the launcher starts another', async () => {
    const workersBefore = await bothWorkers();
    const before = (await view()).tasks.cancelled;
    const session = await admin.hub.call('createSession', { title: 'workers' });
    const started = await admin.hub.call('invoke', { session: session.id, fn: CONVERT_FN, args: { file: sheet }, client: clientInfo() }, { transport: 'http' });
    const busy = await busyWorker();
    await admin.hub.call('control', { session: session.id, action: 'cancel', runs: [started.run] });
    const run: RunId = started.run;
    await waitFor('the run to be cancelled', async () => ((await admin.hub.call('run', { run })).status === 'cancelled' ? true : undefined), { timeout: 30_000, every: 200 });
    await waitFor('the task to count as cancelled', async () => ((await view()).tasks.cancelled > before ? true : undefined), { timeout: 30_000, every: 200 });
    // deep in the spreadsheet parser it can't stop: ended after the grace period, and the launcher started a new one
    const replaced = await waitFor('the busy worker to be replaced', async () => {
      const now = (await view()).workers.find((worker) => worker.id === busy.id);
      return now !== undefined && now.pid !== busy.pid ? now : undefined;
    }, { timeout: 60_000, every: 250 });
    expect(replaced.pid).not.toBe(busy.pid);
    const other = workersBefore.find((worker) => worker.id !== busy.id);
    expect((await view()).workers.find((worker) => worker.id === other?.id)?.pid).toBe(other?.pid);
  });

  it('read a file in a process of its own when its worker dies mid-task, rather than give it another worker, and the launcher replaces the worker', async () => {
    await bothWorkers();
    const before = (await view()).tasks;
    const converting = post('convert', { file: sheet });
    const busy = await busyWorker();
    process.kill(busy.pid);
    const done = await converting;
    expect(done.ranOn).toBe('hub');
    expect(done.error).toBeUndefined();
    expect(done.maxBlocked).toBeLessThan(300);
    const after = (await view()).tasks;
    expect(after.inHub).toBe(before.inHub + 1);
    expect(after.onWorkers).toBe(before.onWorkers);
    await waitFor('the dead worker to be replaced', async () => {
      const now = (await view()).workers.find((worker) => worker.id === busy.id);
      return now !== undefined && now.pid !== busy.pid ? true : undefined;
    }, { timeout: 60_000, every: 250 });
  });

  it('keep the workers through a hub restart, and finish a task the old hub had leased', async () => {
    const workers = await bothWorkers();
    const oldHub = await hubPid();
    // a conversion through the content store (so any hub can run it, and its result is kept by key)
    void post('convert', { file: sheet, key: 'restart' }).catch(() => undefined);
    await busyWorker();
    process.kill(oldHub);
    // the launcher starts the hub again; the workers are the same processes, connected to the new hub
    await waitFor('the hub to come back', async () => {
      try { return (await hubPid()) !== oldHub ? true : undefined; } catch { return undefined; }
    }, { timeout: 120_000, every: 500 });
    admin.close();
    admin = await signIn(`http://127.0.0.1:${PORT}`, ADMIN);
    const after = await bothWorkers();
    expect(after.map((worker) => worker.pid).sort()).toEqual(workers.map((worker) => worker.pid).sort());
    // the worker kept running it through the restart: the new hub takes it over, or takes the result it brought, once
    // the old hub's lease lapses (nobody asking again)
    await waitFor('the new hub to finish the old hub\'s task', async () => {
      const tasks = (await view()).tasks;
      return tasks.onWorkers + tasks.resumed >= 1 ? true : undefined;
    }, { timeout: 120_000, every: 500 });
    // the next asker gets the kept result at once
    const again = await post('convert', { file: sheet, key: 'restart' });
    expect(again.ranOn).toBe('kept');
  });
});

describe('the workers, guarded and spread', { timeout: 300_000 }, () => {
  it('run the launcher\'s workers under Node\'s permission model', async () => {
    const workers = await bothWorkers();
    expect(workers.every((worker) => worker.sandboxed === true)).toBe(true);
  });

  it('end the local workers when the admin switches the pool off, and start them again when it is on', async () => {
    await bothWorkers();
    await setWorkers(false);
    await waitFor('the local workers to end', async () => ((await view()).workers.length === 0 ? true : undefined), { timeout: 60_000, every: 250 });
    // still none a while later: the launcher starts none while it is off
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect((await view()).workers).toEqual([]);
    await setWorkers(true);
    await bothWorkers();
  });

  it('answer an autoscaler\'s depth only with its token', async () => {
    const depth = await fetch(`http://127.0.0.1:${PORT}/internal/workers/depth?pool=cpu`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
    expect(depth.status).toBe(200);
    expect(await depth.json()).toMatchObject({ pool: 'cpu', workers: 2 });
    const metrics = await fetch(`http://127.0.0.1:${PORT}/internal/workers/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
    expect(await metrics.text()).toContain('fnloom_workers_connected{pool="cpu"} 2');
    expect((await fetch(`http://127.0.0.1:${PORT}/internal/workers/metrics`)).status).toBe(401);
  });

  it('take a remote worker that joins with a token, and carry on when it is killed mid-task', async () => {
    await bothWorkers();
    const made = await unshed(() => admin.hub.call('addWorkerToken', { name: 'Other machine', reusable: false }));
    const home = mkdtempSync(join(tmpdir(), 'fnloom-remote-worker-'));
    const cli = fileURLToPath(new URL('../../packages/cli/src/main.ts', import.meta.url));
    const start = () => spawn(process.execPath, ['--import', 'tsx/esm', cli, 'worker', '--hub', `http://127.0.0.1:${PORT}`, '--join', made.token, '--home', home, '--id', 'other'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    });
    const first = start();
    first.stdout.on('data', (chunk: Buffer) => { appendFileSync(log, `remote ${chunk.toString()}`); });
    first.stderr.on('data', (chunk: Buffer) => { appendFileSync(log, `remote ${chunk.toString()}`); });
    const remote = await waitFor('the remote worker to join', async () => (await view()).workers.find((worker) => worker.placement === 'remote'), { timeout: 120_000, every: 250 });
    expect(remote).toMatchObject({ name: 'Other machine', sandboxed: true });
    expect((await view()).remote.workers).toEqual([expect.objectContaining({ name: 'Other machine', connected: true })]);
    // killed hard (its command and its worker): the hub lets it go, and work goes on with the local workers
    killTree(first.pid);
    await waitFor('the remote worker to be gone', async () => ((await view()).workers.some((worker) => worker.placement === 'remote') ? undefined : true), { timeout: 60_000, every: 250 });
    expect((await post('convert', { file: sheet })).ranOn).toBe('worker');
    // started again, it proves itself with the key it kept (its token is spent)
    const second = start();
    await waitFor('the remote worker to come back on its key', async () => (await view()).workers.find((worker) => worker.placement === 'remote'), { timeout: 120_000, every: 250 });
    killTree(second.pid);
    rmSync(home, { recursive: true, force: true });
  });

  it('end a worker whose launcher is gone, however it went', async () => {
    const launcher = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const entry = fileURLToPath(new URL('../../packages/hub/src/main.ts', import.meta.url));
    const orphan = spawn(process.execPath, ['--import', 'tsx/esm', entry, 'worker'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: 'ignore',
      env: { ...process.env, FNLOOM_DATA: data, FNLOOM_PORT: String(PORT), FNLOOM_WORKER_ID: 'orphan', FNLOOM_WORKER_PARENT: String(launcher.pid) },
    });
    const exited = new Promise<number | null>((resolve) => { orphan.on('exit', (code) => { resolve(code); }); });
    await waitFor('the extra worker to join', async () => ((await view()).workers.some((worker) => worker.id === 'orphan') ? true : undefined), { timeout: 120_000, every: 250 });
    launcher.kill('SIGKILL');
    expect(await Promise.race([exited, new Promise((resolve) => setTimeout(() => { resolve('still running'); }, 15_000))])).toBe(0);
  });
});

/** End a process and its children, hard. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); } }
}
