/**
 * The workers module's factory: the workers' connections (the local pool's channel unless `FNLOOM_WORKERS=off`, and
 * remote workers on `/workers` unless `FNLOOM_WORKERS_REMOTE=off`), the worker tasks on the `worker.cpu` queue of the
 * job queue's ports, the event-loop watch, and the admin's switch (the `workers` hub option, read at start and read
 * again every few seconds, so a switch made on another hub on the same data reaches this one).
 *
 * As the hub starts it listens for its workers and starts leasing tasks; a run that is cancelled takes its tasks with
 * it. The switch is written to `<data>/workers/pool.json` too, where the launcher reads it: switched off, the local
 * workers end (once they finish what they run) and the launcher starts none until it is on again. Stopping holds
 * first, then lets the workers go (they reconnect to the next hub, keeping what they run).
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import {
  RunId, WORKERS_DEFAULT, WORKERS_OPTION, type ComputePrices, type LedgerEntry, type Run, WorkersSetting, type ActorId, type WorkerPoolView, type WorkersView,
} from '@fnloom/core';
import type { ModuleFactory } from '../boot/index.ts';
import { HUB_INFO } from '../boot/info.ts';
import { contentBytes } from '../link/packages.ts';
import { LoopWatch } from '../metrics/loop.ts';
import { CPU_POOL, WorkerBroker } from './broker.ts';
import { DEAD_QUEUE, HubTasks, WORKER_QUEUE } from './hub-tasks.ts';
import type { WorkersServices } from './index.ts';
import { LeaseTokens, leaseSecret } from './leases.ts';
import { HashOutput } from './tasks.ts';
import { HUB_WORK_ACTOR } from '../execution/ai.ts';
import { ensureWorkerToken, poolFile, workerChannel } from './paths.ts';
import { hubOptionsRemoteStore, parsePoolTokens, readPoolTokenDir, RemoteWorkers, workersUpgrade, WORKERS_PATH } from './remote.ts';

/** How often the admin's switch is read again (another hub on the same data may have changed it). */
export const WORKERS_OPTION_EVERY = 5_000;
/** How often the pool tokens folder is read again. */
const TOKEN_DIR_EVERY = 30_000;
/** How long a hub that just started waits for its workers to come back before it runs their work itself. */
const STARTUP_WAIT = 5_000;
/** The routes an autoscaler reads the pools' depth on. */
export const DEPTH_PATH = '/internal/workers/depth';
export const METRICS_PATH = '/internal/workers/metrics';

/** Read a setting now and again every `every` ms until stopped; a failed read keeps the value before. */
export function followSetting(load: () => Promise<void>, every: number, onError: (error: unknown) => void): () => void {
  const timer = setInterval(() => { load().catch(onError); }, every);
  timer.unref();
  return () => { clearInterval(timer); };
}

/** Write the switch where the launcher reads it (`<data>/workers/pool.json`), atomically. */
export function writePoolFile(data: string, value: { readonly enabled: boolean; readonly contentDir?: string | undefined }): void {
  const file = poolFile(data);
  mkdirSync(join(data, 'workers'), { recursive: true });
  const staged = `${file}.${process.pid}.tmp`;
  writeFileSync(staged, JSON.stringify({ ...value, at: Date.now() }));
  renameSync(staged, file);
}

/** Prometheus text for the pools' queues (and the model-call queue per model, when given). */
export function poolMetrics(pools: readonly WorkerPoolView[], models: Readonly<Record<string, number>> = {}, running: Readonly<Record<string, number>> = {}): string {
  const lines: string[] = [];
  const gauge = (name: string, help: string, rows: ReadonlyArray<readonly [string, number]>): void => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const [labels, value] of rows) lines.push(`${name}{${labels}} ${String(value)}`);
  };
  const label = (key: string, value: string): string => `${key}="${value.replace(/["\\\n]/g, '_')}"`;
  // a model id as a Kubernetes selector can match it: letters, digits, `_`, `.` and `-`, at most 63
  const selectable = (value: string): string => value.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 63);
  gauge('fnloom_worker_queue_depth', 'Tasks waiting in a worker pool\'s queue.', pools.map((pool) => [label('pool', pool.name), pool.queued]));
  gauge('fnloom_worker_oldest_wait_seconds', 'How long the oldest waiting task of a pool has waited.', pools.map((pool) => [label('pool', pool.name), pool.oldestWaitMs / 1_000]));
  gauge('fnloom_worker_in_flight', 'Tasks of a pool leased now.', pools.map((pool) => [label('pool', pool.name), pool.inFlight]));
  gauge('fnloom_workers_connected', 'Workers connected for a pool.', pools.map((pool) => [label('pool', pool.name), pool.workers]));
  const byModel = (counts: Readonly<Record<string, number>>): Array<readonly [string, number]> => Object.entries(counts).map(([model, count]) => [`${label('model', model)},${label('model_label', selectable(model))}`, count]);
  gauge('fnloom_llm_queue_depth', 'Model calls waiting or running, per model.', byModel(models));
  // every model with calls, at zero when none runs, so an autoscaler always has a number
  gauge('fnloom_llm_in_flight', 'Model calls running now, per model.', byModel(Object.fromEntries(Object.keys({ ...models, ...running }).map((model) => [model, running[model] ?? 0]))));
  return `${lines.join('\n')}\n`;
}

/** A finished task, as metering reports it. */
export interface ComputeTask {
  readonly task: string;
  readonly pool: string;
  readonly wallMs: number;
  readonly cpuMs?: number | undefined;
  readonly run?: string | undefined;
}

/** Whether a pool's workers are GPU workers (priced by their running time): `gpu`, `gpu-…`, `gpu.…`. */
export function gpuPool(pool: string): boolean {
  return pool === 'gpu' || pool.startsWith('gpu-') || pool.startsWith('gpu.');
}

/**
 * A finished task as a compute line for the spend ledger, when the admin priced compute: a GPU pool's by its running
 * time, a CPU pool's by its CPU time (its running time when it ran in the hub). Charged to the run's person, or the hub
 * for its own work; undefined when that kind of compute has no price.
 */
export function computeLine(event: ComputeTask, prices: ComputePrices | undefined, run?: Pick<Run, 'id' | 'actor' | 'fn' | 'system' | 'session'>): Omit<LedgerEntry, 'id' | 'at'> | undefined {
  const gpu = gpuPool(event.pool);
  const perHour = gpu ? prices?.gpuHour : prices?.cpuHour;
  if (perHour === undefined || perHour === 0) return undefined;
  const computeMs = gpu ? event.wallMs : event.cpuMs ?? event.wallMs;
  return {
    cost: (computeMs / 3_600_000) * perHour, tokens: 0, actor: run?.actor ?? HUB_WORK_ACTOR, purpose: 'compute', computeMs, model: `compute:${event.pool}`,
    ...(run === undefined ? {} : { run: run.id, fn: run.fn, system: run.system, ...(run.session === undefined ? {} : { session: run.session }) }),
  };
}

/** Builds the workers module. */
export const workersModule: ModuleFactory<'workers'> = ({ hub, jobQueue, hubHost }) => {
  const { settings, log } = hub;
  const tuning = settings.workersEnv;
  const data = settings.hubEnv.FNLOOM_DATA;
  const ports = jobQueue ?? hub.store.ports;
  // content on this machine's disk can be handed to a local worker as a path (under the permission model it may read it)
  const contentDir = settings.resourcesEnv.FNLOOM_CONTENT_AT === 'files' ? resolve(settings.hubEnv.FNLOOM_FILES_DIR, 'content') : undefined;
  let leases: LeaseTokens | undefined;
  // pool tokens: from the setting, and from a folder of one file per pool, read again now and then (rotated Secrets)
  const fromSetting = parsePoolTokens(tuning.FNLOOM_WORKER_POOL_TOKENS);
  let fromDir: { at: number; tokens: ReturnType<typeof readPoolTokenDir> } = { at: 0, tokens: [] };
  const poolTokens = (): ReadonlyArray<{ readonly pool: string; readonly hash: string }> => {
    const dir = tuning.FNLOOM_WORKER_POOL_TOKENS_DIR;
    if (dir === undefined) return fromSetting;
    if (Date.now() - fromDir.at > TOKEN_DIR_EVERY) fromDir = { at: Date.now(), tokens: readPoolTokenDir(dir) };
    return [...fromSetting, ...fromDir.tokens];
  };
  const remote: RemoteWorkers = new RemoteWorkers({
    store: hubOptionsRemoteStore(hub.store), clock: () => hub.clock(), log, poolTokens, hubUrl: settings.hubEnv.FNLOOM_URL,
    broker: (): WorkerBroker | undefined => broker,
  });
  const holder: { tasks?: HubTasks } = {};
  const broker: WorkerBroker | undefined = tuning.FNLOOM_WORKERS === 'off' ? undefined : new WorkerBroker({
    log, clock: () => hub.clock(), token: ensureWorkerToken(data), version: HUB_INFO.version, grace: tuning.FNLOOM_WORKER_CANCEL_GRACE,
    leases: () => leases, load: (hash) => contentBytes(hub.api.content, hash), contentDir,
    remote: tuning.FNLOOM_WORKERS_REMOTE === 'on' ? remote : undefined, reconnectGrace: tuning.FNLOOM_WORKER_RECONNECT_GRACE,
    // after a restart its workers come back within a couple of seconds, some still running a task: wait for them
    startupWait: tuning.FNLOOM_WORKERS_LOCAL > 0 ? STARTUP_WAIT : 0,
    onOrphan: (item, result) => holder.tasks?.keepOrphan(item, result) ?? Promise.resolve(false),
    // auditable: who joined, left or was refused
    events: {
      joined: (event) => { hub.bus.publish('worker.joined', event); },
      left: (event) => { hub.bus.publish('worker.left', event); },
      refused: (event) => { hub.bus.publish('worker.refused', event); },
    },
  });
  let setting: { value: WorkersSetting; setBy?: ActorId; updatedAt?: number } = { value: WORKERS_DEFAULT };
  const loop = new LoopWatch({ log, clock: () => hub.clock(), threshold: tuning.FNLOOM_LOOP_HELD, profile: tuning.FNLOOM_LOOP_PROFILE === 'on' });
  const paused = (pool: string): boolean => setting.value.paused?.includes(pool) ?? false;
  const tasks = new HubTasks({
    ports: { queue: ports.queue(WORKER_QUEUE), store: ports.work.store, pubsub: ports.work.pubsub },
    content: { put: (bytes, mime) => hub.api.content.put(bytes, mime), bytes: (hash) => contentBytes(hub.api.content, hash) },
    broker, settings: { ...tuning, poll: settings.executionEnv.FNLOOM_QUEUE_POLL }, enabled: () => setting.value.enabled, paused, log,
    boot: hubHost?.boot ?? 'this-hub', ...(hubHost === undefined ? {} : { alive: (boot: string) => hubHost.alive(boot) }),
    ...(contentDir === undefined ? {} : { contentPath: (hash: string) => (/^[0-9a-f]{64}$/.test(hash) ? join(contentDir, hash) : undefined) }),
    dead: ports.queue(DEAD_QUEUE),
    events: {
      poisoned: (event) => { hub.bus.publish('worker.task.poisoned', event); },
      task: (event) => {
        hub.bus.publish('worker.task', event);
        void chargeCompute(event).catch((error: unknown) => { log.warn('workers.compute.failed', { task: event.task, error: error instanceof Error ? error.message : String(error) }); });
      },
    },
    runProgress: (run, report) => { void hub.execution.runs.progress(RunId.parse(run), report).catch(() => undefined); },
  });
  holder.tasks = tasks;
  const hubTasks = tasks;
  /**
   * A finished task as a compute line in the spend ledger, when the admin priced compute: a GPU pool's by its running
   * time, a CPU pool's by its CPU time (its running time when it ran in the hub). Charged to the run's person, or the
   * hub for its own work, and counted by their budgets like model spend.
   */
  const chargeCompute = async (event: ComputeTask): Promise<void> => {
    const run = event.run === undefined ? undefined : await hub.execution.runs.get(RunId.parse(event.run));
    const line = computeLine(event, setting.value.compute, run);
    if (line !== undefined) await hub.execution.ledger.record(line);
  };
  /** The switch as it was last applied (the local pool parked when it went off). */
  let applied: boolean | undefined;
  const apply = (): void => {
    const enabled = setting.value.enabled && tuning.FNLOOM_WORKERS !== 'off';
    if (applied === enabled) return;
    applied = enabled;
    try {
      writePoolFile(data, { enabled, contentDir });
    } catch (error) {
      log.warn('workers.pool-file.failed', { error: error instanceof Error ? error.message : String(error) });
    }
    if (!enabled) broker?.park();
  };
  const load = async (): Promise<void> => {
    const row = await hub.store.table('hubOptions').get(WORKERS_OPTION);
    setting = row?.key === WORKERS_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: WORKERS_DEFAULT };
    apply();
  };
  const pools = async (): Promise<WorkerPoolView[]> => {
    // every pool the hub knows, at zero when idle, so an autoscaler always has a number
    const names = new Set<string>([CPU_POOL, ...(setting.value.paused ?? []), ...poolTokens().map((one) => one.pool), ...(broker?.views().flatMap((one) => one.pools) ?? [])]);
    return Promise.all([...names].sort().map(async (name) => {
      const depth = await hubTasks.depth(name);
      const slots = broker?.slots(name) ?? { total: 0, used: 0 };
      const workers = broker?.views().filter((one) => one.pools.includes(name)).length ?? 0;
      return { name, ...depth, workers, slots: slots.total, used: slots.used, paused: paused(name) };
    }));
  };
  /** Installed systems' replicas, per instance. */
  const replicaCounts = async (): Promise<Array<{ system: string; instance: string; count: number }>> => {
    const installed = await hub.link.supervisor.list().catch(() => []);
    const counts = new Map<string, { system: string; instance: string; count: number }>();
    for (const one of installed) {
      if (one.replicaOf === undefined) continue;
      const key = `${one.name}/${one.replicaOf}`;
      counts.set(key, { system: one.name, instance: one.replicaOf, count: (counts.get(key)?.count ?? 0) + 1 });
    }
    return [...counts.values()];
  };
  const view = async (): Promise<WorkersView> => {
    const workers = broker?.views() ?? [];
    const keys = new Set(broker?.identities() ?? []);
    return {
      ...setting, mode: tuning.FNLOOM_WORKERS, local: tuning.FNLOOM_WORKERS === 'off' ? 0 : tuning.FNLOOM_WORKERS_LOCAL,
      workers, tasks: await hubTasks.view(), loop: loop.view(), pools: await pools(), dead: await hubTasks.deadLetters(), replicas: await replicaCounts(),
      remote: { on: broker !== undefined && tuning.FNLOOM_WORKERS_REMOTE === 'on', ...await remote.views(keys) },
    };
  };
  const save = async (value: WorkersSetting, by: ActorId): Promise<WorkersView> => {
    const parsed = WorkersSetting.parse(value);
    const before = new Set(setting.value.paused ?? []);
    const after = new Set(parsed.paused ?? []);
    for (const pool of after) if (!before.has(pool)) await hubTasks.pause(pool, true);
    for (const pool of before) if (!after.has(pool)) await hubTasks.pause(pool, false);
    const updatedAt = hub.clock();
    await hub.store.table('hubOptions').put({ key: WORKERS_OPTION, value: parsed, setBy: by, updatedAt });
    setting = { value: parsed, setBy: by, updatedAt };
    log.info('workers.set', { enabled: parsed.enabled, paused: parsed.paused ?? [], by });
    apply();
    return view();
  };
  const authorized = (req: IncomingMessage): boolean => {
    const token = tuning.FNLOOM_WORKERS_METRICS_TOKEN;
    const given = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
    if (token === undefined) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const route = {
    async serve(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
      if (path !== DEPTH_PATH && path !== METRICS_PATH) return false;
      if (tuning.FNLOOM_WORKERS_METRICS_TOKEN === undefined) { res.writeHead(404).end(); return true; }
      if (!authorized(req)) { res.writeHead(401, { 'www-authenticate': 'Bearer' }).end(); return true; }
      const all = await pools();
      if (path === METRICS_PATH) {
        const models = await modelDepth().catch(() => ({}));
        const running = await hub.execution.pools.inFlight().catch(() => ({}));
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'cache-control': 'no-store' }).end(poolMetrics(all, models, running));
        return true;
      }
      const name = new URL(req.url ?? '/', 'http://hub').searchParams.get('pool') ?? CPU_POOL;
      const found = all.find((one) => one.name === name) ?? { name, queued: 0, oldestWaitMs: 0, inFlight: 0, workers: 0, slots: 0, used: 0, paused: false };
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ pool: found.name, queued: found.queued, oldestWaitMs: found.oldestWaitMs, inFlight: found.inFlight, workers: found.workers }));
      return true;
    },
  };
  /** Model calls waiting per model (the `model:` tag on the model-call queue), for model-server pools. */
  const modelDepth = (): Promise<Readonly<Record<string, number>>> => hub.execution.pools.queueDepth();
  /** Ends the wait for the local channel when the hub stops. */
  const listening = new AbortController();
  let stopCancels: (() => void) | undefined;
  let stopFollowing: (() => void) | undefined;
  const services: WorkersServices = {
    tasks: hubTasks, loop, remote, route,
    upgrades: {
      [WORKERS_PATH]: workersUpgrade({
        broker: () => broker, on: () => tuning.FNLOOM_WORKERS_REMOTE === 'on', heartbeat: settings.httpEnv.FNLOOM_WS_HEARTBEAT,
        maxPayload: tuning.FNLOOM_WORKER_MAX_INPUT_MB * 1024 * 1024,
      }),
    },
    intake: { hold: () => { hubTasks.hold(); }, resume: () => { hubTasks.resume(); }, held: () => hubTasks.held },
    view,
    set: save,
    pause: async (pool, on, by) => {
      const list = new Set(setting.value.paused ?? []);
      if (on) list.add(pool); else list.delete(pool);
      return save({ ...setting.value, paused: [...list].sort() }, by);
    },
    retry: async (id) => { await hubTasks.retryDead(id); return view(); },
    drop: async (id) => { await hubTasks.dropDead(id); return view(); },
    hash: async (bytes) => {
      if (bytes.length < tuning.FNLOOM_WORKER_HASH_MIN) return undefined;
      if (!setting.value.enabled || broker === undefined) return undefined;
      const done = await hubTasks.direct('hub/hash', {}, [bytes]);
      const parsed = HashOutput.safeParse(done.output);
      return parsed.success ? parsed.data.hash : undefined;
    },
  };
  return {
    services,
    hooks: {
      work: {
        up: async () => {
          loop.start();
          leases = new LeaseTokens(await leaseSecret(ports.work.store));
          await load();
          stopFollowing = followSetting(load, WORKERS_OPTION_EVERY, (error) => { log.warn('workers.setting.read.failed', {}, error); });
          if (broker !== undefined) {
            const channel = workerChannel(data, settings.hubEnv.FNLOOM_PORT);
            // another hub on this data and port has the channel (the old hub of an update's handover, until it exits):
            // this one takes it as soon as it is let go, and the workers reconnect to it; meanwhile work runs in the hub
            void broker.listenWhenFree(channel, {
              signal: listening.signal,
              waiting: (error) => { log.warn('workers.channel.waiting', { channel, error: error instanceof Error ? error.message : String(error) }); },
            }).then((listened) => {
              if (listened) log.info('workers.listening', { channel, local: tuning.FNLOOM_WORKERS_LOCAL, enabled: setting.value.enabled, remote: tuning.FNLOOM_WORKERS_REMOTE });
            }, (error: unknown) => { log.warn('workers.channel.failed', { channel, error: error instanceof Error ? error.message : String(error) }); });
          }
          // big content is hashed on a worker
          hub.api.content.useHasher?.((bytes) => services.hash(bytes));
          // a cancelled run takes its queued and running tasks with it, on every hub
          stopCancels = hub.execution.runs.onSettled((run) => {
            if (run.status === 'cancelled') void hubTasks.cancelRun(run.id).catch((error: unknown) => { log.warn('workers.cancel.failed', { run: run.id }, error); });
          });
          hubTasks.start();
        },
        pre: () => { hubTasks.hold(); stopCancels?.(); stopFollowing?.(); return Promise.resolve(); },
        post: async () => {
          listening.abort();
          // the workers go first: what they run goes back on the queue (no attempt spent) and they keep running it, so
          // the next hub takes it over; then the queue stops
          await broker?.close();
          await hubTasks.stop();
          loop.stop();
        },
      },
    },
  };
};

