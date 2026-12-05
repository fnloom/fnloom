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
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QualifiedName, type RunId, type WorkersView } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { z } from 'zod';
import { signIn, waitFor, type SignedIn } from '../../scripts/hub-client.ts';
import { clientInfo } from '../../scripts/session.ts';
import { fsConfig, startStack, type Stack } from '../../scripts/stack.ts';
import { testPort } from './ports.ts';

const PORT = testPort(4651, 6);
const ADMIN = { email: 'workers@example.com', password: 'workers-test-password' };
const EXTENSION = fileURLToPath(new URL('./workers-extension.ts', import.meta.url));
const CONVERT_FN = QualifiedName.parse('hub/test_convert');
const ROWS = 50_000;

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
  // a 50,000-row, 10-column spreadsheet: about 2 seconds of the hub's loop to read in the hub
  const rows = Array.from({ length: ROWS }, (_, i) => ({ id: i, name: `Item ${i}`, group: `G${i % 37}`, qty: i % 91, price: (i * 7) % 1000 / 10, a: `a${i}`, b: i * 3, c: `c${i % 11}`, d: i % 2 === 0, e: `row ${i} of the budget` }));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows), 'Budget');
  XLSX.writeFile(book, sheet);
  process.env['FNLOOM_HOST'] = '127.0.0.1';
  stack = await startStack({
    port: PORT, data, admin: ADMIN, build: false, watch: false, only: new Set(['hub']),
    systems: { fs: fsConfig(data), embedder: { url: 'http://127.0.0.1:9' } },
    hubEnv: { FNLOOM_EXTENSIONS: EXTENSION, FNLOOM_HTTPS: 'false', FNLOOM_LOG_FILES: 'false', FNLOOM_WORKERS_LOCAL: '2', FNLOOM_WORKER_CANCEL_GRACE: '300' },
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
  rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}, 60_000);

describe('the hub\'s workers', { timeout: 300_000 }, () => {
  it('keep the hub responsive while a 50,000-row spreadsheet converts; with the switch off the hub converts it itself, held meanwhile', async () => {
    await setWorkers(false);
    const before = await post('convert', { file: sheet });
    expect(before.ranOn).toBe('hub');
    await setWorkers(true);
    const after = await post('convert', { file: sheet });
    expect(after.ranOn).toBe('worker');
    console.info('workers: 50,000-row spreadsheet', { inHub: { ms: before.ms, maxBlocked: before.maxBlocked }, onWorker: { ms: after.ms, maxBlocked: after.maxBlocked } });
    expect(before.maxBlocked).toBeGreaterThan(500);
    expect(after.maxBlocked).toBeLessThan(150);
    // the hold in the hub was logged with what held it
    const loop = (await view()).loop;
    expect(loop.held.some((hold) => hold.during.includes('hub/convert') && hold.ms > 500)).toBe(true);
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

  it('try a task again when its worker dies mid-task, and the launcher replaces the worker', async () => {
    await bothWorkers();
    const retried = (await view()).tasks.retried;
    const converting = post('convert', { file: sheet });
    const busy = await busyWorker();
    process.kill(busy.pid);
    const done = await converting;
    expect(done.ranOn).toBe('worker');
    expect(done.maxBlocked).toBeLessThan(150);
    expect((await view()).tasks.retried).toBeGreaterThan(retried);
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
    // the old hub's lease lapses; the new hub leases the task and a worker finishes it, nobody asking again
    await waitFor('the new hub to finish the old hub\'s task', async () => ((await view()).tasks.onWorkers >= 1 ? true : undefined), { timeout: 120_000, every: 500 });
    // the next asker gets the kept result at once
    const again = await post('convert', { file: sheet, key: 'restart' });
    expect(again.ranOn).toBe('kept');
  });
});
