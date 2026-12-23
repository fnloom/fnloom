/**
 * `npm run bench:heavy`: how long the hub's heavy work holds its event loop, in the hub (as before workers) and handed
 * to a local worker process (as now). It makes its own corpus in a temporary folder: a 50,000-row × 10-column
 * spreadsheet, a 50 MB system zip's worth of files, and 100,000 vectors of 768 dimensions in a SQLite file; then for
 * each piece of work prints how long it took and the longest the loop went without running a 5 ms timer.
 *
 *   npm run bench:heavy                 every piece
 *   npm run bench:heavy -- sheet zip    some of them (sheet, zip, vectors)
 *
 * Nothing here touches a running hub or its data: the worker is started on a channel of the bench's own.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { memoryPubSub, memoryQueue, memoryStore } from '@ayepi/work';
import { createLogger } from '@ayepi/log';
import { workbookFile } from '@fnloom/sdk/server/documents/testing';
import { WorkerBroker } from '../packages/hub/src/workers/broker.ts';
import { workersEnv } from '../packages/hub/src/workers/env.ts';
import { HubTasks } from '../packages/hub/src/workers/hub-tasks.ts';
import { ensureWorkerToken, workerChannel } from '../packages/hub/src/workers/paths.ts';
import { TASK_VERSION } from '../packages/hub/src/workers/tasks.ts';
import { SqliteStore } from '../packages/hub/src/store/sqlite.ts';
import { ROOT } from './stack.ts';

const TSX = createRequire(import.meta.url).resolve('tsx/cli');
const which = new Set(process.argv.slice(2).filter((arg) => !arg.startsWith('-')));
const wanted = (name: string): boolean => which.size === 0 || which.has(name);

/** Run `work`, measuring how long it took and the longest the loop was held meanwhile. */
async function measured(work: () => Promise<unknown>): Promise<{ ms: number; maxBlocked: number }> {
  let last = performance.now();
  let maxBlocked = 0;
  const timer = setInterval(() => { const now = performance.now(); maxBlocked = Math.max(maxBlocked, now - last); last = now; }, 5);
  const started = performance.now();
  await work();
  const ms = performance.now() - started;
  await new Promise((resolve) => setTimeout(resolve, 20));
  clearInterval(timer);
  return { ms: Math.round(ms), maxBlocked: Math.round(maxBlocked) };
}

const folder = mkdtempSync(join(tmpdir(), 'fnloom-bench-'));
const log = createLogger({ level: 'warn' });
const channel = workerChannel(folder, 4_699);
const broker = new WorkerBroker({ log, clock: Date.now, token: ensureWorkerToken(folder), version: TASK_VERSION, grace: 5_000 });
await broker.listen(channel);
let onWorkers = true;
const tasks = new HubTasks({
  ports: { queue: memoryQueue(), store: memoryStore(), pubsub: memoryPubSub() }, content: { put: () => Promise.resolve({ hash: '' }), bytes: () => Promise.reject(new Error('no content')) },
  broker, settings: { ...workersEnv.parse(), FNLOOM_WORKER_MIN_BYTES: 0, poll: 20 }, enabled: () => onWorkers, log, boot: 'bench',
});
tasks.start();
const worker = spawn(process.execPath, [TSX, join(ROOT, 'packages', 'hub', 'src', 'main.ts'), 'worker'], {
  env: { ...process.env, FNLOOM_DATA: folder, FNLOOM_WORKER_CHANNEL: channel, FNLOOM_WORKER_ID: 'bench' }, stdio: 'ignore',
});
const rows: Array<Record<string, string | number>> = [];
const row = (work: string, where: string, result: { ms: number; maxBlocked: number }): void => { rows.push({ work, where, ms: result.ms, 'longest hold (ms)': result.maxBlocked }); };

try {
  for (let i = 0; i < 200 && !broker.serves('hub/convert'); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  if (!broker.serves('hub/convert')) throw new Error('the worker did not connect');

  if (wanted('sheet')) {
    const items = Array.from({ length: 50_000 }, (_, i) => [i, `Item ${i}`, `G${i % 37}`, i % 91, (i * 7) % 1000 / 10, `a${i}`, i * 3, `c${i % 11}`, i % 2 === 0, `row ${i}`]);
    const bytes = workbookFile({ Sheet: [['id', 'name', 'group', 'qty', 'price', 'a', 'b', 'c', 'd', 'e'], ...items] });
    const input = { type: 'excel', location: 'bench.xlsx', name: 'bench.xlsx', maxRows: 5_000 };
    for (const [where, on] of [['in its own process', false], ['on a worker', true]] as const) {
      onWorkers = on;
      row(`50,000-row spreadsheet (${(bytes.length / 1_048_576).toFixed(1)} MB)`, where, await measured(() => tasks.run('hub/convert', input, { bytes: [bytes] })));
    }
  }

  if (wanted('zip')) {
    // 50 MB of files, half text and half random bytes
    const files = Array.from({ length: 100 }, (_, i) => ({ path: `server/part-${i}.js`, bytes: i % 2 === 0 ? new TextEncoder().encode('export const line = "some code";\n'.repeat(15_000)) : new Uint8Array(randomBytes(500_000)) }));
    for (const [where, on] of [['in the hub', false], ['on a worker', true]] as const) {
      onWorkers = on;
      row('zip a 50 MB system', where, await measured(() => tasks.run('hub/zip', { paths: files.map((file) => file.path) }, { bytes: files.map((file) => file.bytes) })));
    }
  }

  if (wanted('vectors')) {
    const size = 768;
    const vector = (n: number): number[] => Array.from({ length: size }, (_, i) => Math.sin((n + 1) * 0.37 * (i + 1)));
    for (const [where, thread] of [['in the hub', false], ['on its thread', true]] as const) {
      const store = SqliteStore.open({ file: join(folder, `vectors-${String(thread)}.sqlite`), dimensions: { 'bench/vectors': size }, tuning: { FNLOOM_VECTOR_THREAD: thread }, log });
      await store.migrate();
      for (let from = 0; from < 100_000; from += 2_000) {
        await store.vectors.upsert('bench/vectors', Array.from({ length: 2_000 }, (_, i) => ({ kind: 'context' as const, key: `v/${from + i}`, vector: vector(from + i) })));
      }
      await store.vectors.nearest('bench/vectors', vector(1), 20);
      row('3 searches, 100,000 vectors × 768', where, await measured(async () => { for (const n of [3, 500, 9_999]) await store.vectors.nearest('bench/vectors', vector(n), 20); }));
      await store.close();
    }
  }
  console.table(rows);
} finally {
  worker.kill();
  await tasks.stop();
  await broker.close();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
