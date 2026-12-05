/**
 * A worker process (`fnloom worker`): the hub's task code without its web server or store. It never opens the hub's
 * database: the hub leases the work and hands it over.
 *
 * - **Local** (`fnloom worker --local`; the launcher starts it as the hub's entry with `worker`): it finds its hub's
 *   channel from the data folder and port it was given (`paths.ts`) and says hello with the data folder's token. It may
 *   read the content folder it was granted (`FNLOOM_WORKER_CONTENT`), so the hub hands it a file's path instead of its
 *   bytes. The launcher runs it under Node's permission model (`scripts/stack.ts`).
 * - **Remote** (`fnloom worker --hub <url>`): it connects to the hub's `/workers` WebSocket, answers the hub's
 *   challenge with its proof (`FNLOOM_WORKER_JOIN`, a pool token or a one-time join token; after a one-time join, the
 *   key it made, kept in `FNLOOM_WORKER_HOME`), and serves the pool it was let into.
 *
 * Either way it runs up to `FNLOOM_WORKER_SLOTS` tasks at once. The launcher (or the `fnloom worker` command) owns it,
 * not the hub: when the hub restarts, its connection drops, or an update moves to a new hub, **it keeps running what it
 * has**, reconnects, says which leases it holds, and hands their results to whichever hub it reaches (a result is sent
 * again until the hub says it took it or didn't want it). It replaces itself with a fresh process after
 * `FNLOOM_WORKER_RECYCLE` tasks (exit code `RECYCLE_EXIT`), ends once the admin switches the local pool off
 * (`PARKED_EXIT`), and ends when its launcher is gone (`FNLOOM_WORKER_PARENT`), so it never outlives it. On SIGTERM
 * it drains: no new tasks, finishes what it runs within `FNLOOM_WORKER_DRAIN`, gives back the rest, and exits 0.
 *
 * A launcher that moves its workers to another hub sends `{ type: 'fnloom.worker.hub', channel }` over IPC.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { availableParallelism, homedir, hostname } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { HUB_INFO } from '../boot/info.ts';
import { readWorkerToken, workerChannel } from './paths.ts';
import { HubMessage, socketChannel, taskInputs, WORKER_PROTOCOL, wsChannel, type Channel, type TaskFile, type WorkerAuth, type WorkerSays } from './protocol.ts';
import { HUB_TASKS, TaskRefused } from './tasks.ts';

/** The exit code of a worker that replaced itself after its share of tasks (not a crash). */
export const RECYCLE_EXIT = 75;
/** The exit code of a local worker the admin switched off (the launcher starts none until it is on again). */
export const PARKED_EXIT = 76;
/** The exit code of a remote worker whose task wouldn't stop when cancelled (whoever started it starts it again). */
export const STUCK_EXIT = 77;

/** How often a waiting worker says how it is. */
const STATUS_EVERY = 5_000;
/** The longest wait between attempts to reach the hub. */
const RECONNECT_MAX = 2_000;
/** The longest wait between attempts after a remote hub refused this worker. */
const REFUSED_WAIT = 30_000;
/** The most progress reports a task sends per second. */
const PROGRESS_PER_SECOND = 4;
/** How often the launcher is looked for. */
const PARENT_EVERY = 2_000;

/** What a worker is started with. */
export const WorkerSettings = z.object({
  FNLOOM_DATA: z.string().default('.harness'),
  FNLOOM_PORT: z.coerce.number().int().default(4300),
  FNLOOM_WORKER_ID: z.string().min(1).max(64).optional(),
  FNLOOM_WORKER_CHANNEL: z.string().optional(),
  FNLOOM_WORKER_RECYCLE: z.coerce.number().int().min(1).default(200),
  /** The launcher's process id: the worker ends when it is gone. */
  FNLOOM_WORKER_PARENT: z.coerce.number().int().min(1).optional(),
  /** The content folder a local worker may read (it was granted it under the permission model). */
  FNLOOM_WORKER_CONTENT: z.string().optional(),
  /** A remote worker: the hub it serves (`https://hub.example:4300`). */
  FNLOOM_WORKER_HUB: z.url().optional(),
  /** A remote worker's proof: a pool token, or a one-time join token. */
  FNLOOM_WORKER_JOIN: z.string().optional(),
  FNLOOM_WORKER_POOL: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/).default('cpu'),
  FNLOOM_WORKER_LABELS: z.string().default(''),
  FNLOOM_WORKER_SLOTS: z.coerce.number().int().min(1).max(64).default(1),
  /** Where a remote worker keeps its key (made on its first join). */
  FNLOOM_WORKER_HOME: z.string().optional(),
  FNLOOM_WORKER_DRAIN: z.coerce.number().int().min(0).default(300_000),
  /** A certificate (PEM) to trust for the hub, when it uses its own. */
  FNLOOM_WORKER_CA: z.string().optional(),
  /** A remote worker: answer `/healthz` and `/readyz` on this port. */
  FNLOOM_WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
  /** How long a cancelled task has to stop on a remote worker before the worker ends itself. */
  FNLOOM_WORKER_CANCEL_GRACE: z.coerce.number().int().min(100).default(5_000),
  /** How long a result the hub hasn't acknowledged is kept to send again. */
  FNLOOM_WORKER_KEEP: z.coerce.number().int().min(1_000).default(600_000),
});
export type WorkerSettings = z.infer<typeof WorkerSettings>;

/** What a running worker lets its owner do (tests drive one in-process through it). */
export interface WorkerHandle {
  /** Stop taking tasks, finish (or give back) what runs, and close. Resolves once done. */
  drain(): Promise<void>;
  /** Close at once (what runs is dropped). */
  close(): void;
  /** Whether the hub welcomed it on its current connection. */
  readonly welcomed: boolean;
  /** The leases it runs, and those whose results it still holds. */
  readonly running: readonly string[];
  readonly holding: readonly string[];
  /** How it was let in (`paired`: it joined with a one-time token just now). */
  readonly name: string | undefined;
}

/** What a worker does to the world around it (tests replace it). */
export interface WorkerIo {
  readonly log: (event: string, data?: object) => void;
  /** End the process (default `process.exit`). */
  readonly exit: (code: number) => void;
}

/** A remote worker's kept key, and whether it has joined its hub with it. */
const KeptKey = z.object({ privateKey: z.string(), publicKey: z.string(), joined: z.array(z.string()).default([]) });

/** The pieces of a remote worker's identity. */
interface Identity {
  readonly privateKey: KeyObject;
  readonly publicKey: string;
  readonly joined: (hub: string) => boolean;
  readonly markJoined: (hub: string) => void;
  /** Forget that it joined a hub (the hub no longer knows its key): it joins again with its token. */
  readonly forget: (hub: string) => void;
}

/** The key a remote worker keeps in its home folder (made the first time). */
function identityIn(home: string): Identity {
  const file = join(home, 'worker-key.json');
  let kept: z.infer<typeof KeptKey>;
  if (existsSync(file)) {
    kept = KeptKey.parse(JSON.parse(readFileSync(file, 'utf8')));
  } else {
    const pair = generateKeyPairSync('ed25519');
    kept = {
      privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), joined: [],
    };
    mkdirSync(home, { recursive: true });
    writeFileSync(file, JSON.stringify(kept, null, 2), { mode: 0o600 });
  }
  const privateKey = createPrivateKey(kept.privateKey);
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64');
  return {
    privateKey, publicKey,
    joined: (hub) => kept.joined.includes(hub),
    markJoined: (hub) => {
      if (kept.joined.includes(hub)) return;
      kept = { ...kept, joined: [...kept.joined, hub] };
      writeFileSync(file, JSON.stringify(kept, null, 2), { mode: 0o600 });
    },
    forget: (hub) => {
      kept = { ...kept, joined: kept.joined.filter((one) => one !== hub) };
      writeFileSync(file, JSON.stringify(kept, null, 2), { mode: 0o600 });
    },
  };
}

/** A path's real path, or the path itself when it can't be read. */
function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A hub URL as the WebSocket address its workers connect to. */
export function workersUrl(hub: string): string {
  const url = new URL(hub);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/workers`;
  url.search = '';
  return url.toString();
}

/** Start a worker over the given settings; it runs until drained or closed. */
export function startWorker(settings: WorkerSettings, io: WorkerIo): WorkerHandle {
  const remote = settings.FNLOOM_WORKER_HUB;
  const id = settings.FNLOOM_WORKER_ID ?? (remote === undefined ? `local-${process.pid}` : hostname().slice(0, 64));
  let channelPath = settings.FNLOOM_WORKER_CHANNEL ?? workerChannel(settings.FNLOOM_DATA, settings.FNLOOM_PORT);
  const counts = { done: 0, failed: 0 };
  const running = new Map<string, { readonly controller: AbortController; readonly task: string; stuck?: ReturnType<typeof setTimeout> }>();
  /** Results and failures the hub hasn't acknowledged, to send again on the next connection. */
  const held = new Map<string, { readonly message: WorkerSays; readonly blobs: readonly Uint8Array[]; readonly timer: ReturnType<typeof setTimeout> }>();
  let channel: Channel | undefined;
  let welcomed = false;
  let name: string | undefined;
  let status: ReturnType<typeof setInterval> | undefined;
  let backoff = 100;
  let closed = false;
  let draining = false;
  let parked = false;
  let recycling = false;
  let stopListening: () => void = () => undefined;
  const identity = remote === undefined ? undefined : identityIn(settings.FNLOOM_WORKER_HOME ?? join(homedir(), '.fnloom-worker'));
  const hubKey = remote === undefined ? '' : new URL(remote).host;
  const contentDir = settings.FNLOOM_WORKER_CONTENT === undefined ? undefined : resolve(settings.FNLOOM_WORKER_CONTENT);
  const memoryMb = (): number => Math.round(process.memoryUsage().rss / 1_048_576);
  const { log } = io;

  const say = (message: WorkerSays, blobs: readonly Uint8Array[] = []): Promise<boolean> => (channel !== undefined && welcomed ? channel.send(message, blobs) : Promise.resolve(false));

  const reconnect = (wait?: number): void => {
    if (closed) return;
    const delay = wait ?? backoff;
    backoff = Math.min(RECONNECT_MAX, backoff * 2);
    // not unref'd: while it waits for a hub, this timer is what keeps the worker running
    setTimeout(open, delay);
  };

  /** Keep an answer until the hub acknowledges it, and send it now if connected. */
  const answer = (lease: string, message: WorkerSays, blobs: readonly Uint8Array[] = []): void => {
    const timer = setTimeout(() => { held.delete(lease); maybeEnd(); }, settings.FNLOOM_WORKER_KEEP);
    timer.unref();
    held.set(lease, { message, blobs, timer });
    void say(message, blobs);
  };

  /** End the process when nothing is left to do and it was asked to (recycle, park). */
  const maybeEnd = (): void => {
    if (running.size > 0) return;
    // what it answered reaches the hub first (it says it took it), unless there is no hub to tell
    if (parked && (held.size === 0 || !welcomed)) { log('parked'); closed = true; channel?.close(); io.exit(PARKED_EXIT); return; }
    if (recycling && held.size === 0) { log('recycled', { tasks: counts.done + counts.failed }); closed = true; channel?.close(); io.exit(RECYCLE_EXIT); }
  };

  /** The content folder's real path, once a file was read. */
  let realContent: string | undefined;
  /** Read an input the hub handed as a path: only inside the content folder this worker was granted. */
  const readFile = (file: TaskFile): Uint8Array => {
    if (contentDir === undefined) throw new TaskRefused('this worker reads no files', 'BadInput');
    // by real paths: a link inside the folder that leads out of it is outside it
    let path: string;
    try {
      path = realpathSync(resolve(file.path));
    } catch {
      throw new TaskRefused(`${file.path} can't be read`, 'BadInput');
    }
    realContent ??= realOr(contentDir);
    const inside = relative(realContent, path);
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) throw new TaskRefused(`${file.path} is outside the content folder`, 'BadInput');
    return readFileSync(path);
  };

  const run = async (message: Extract<HubMessage, { type: 'task' }>, blobs: Uint8Array[]): Promise<void> => {
    if (draining || parked || running.size >= settings.FNLOOM_WORKER_SLOTS || running.has(message.lease)) {
      void say({ type: 'fail', lease: message.lease, error: draining ? 'the worker is stopping' : 'the worker is busy', retry: true, kind: 'WorkerBusy' });
      return;
    }
    const controller = new AbortController();
    const entry: { controller: AbortController; task: string; stuck?: ReturnType<typeof setTimeout> } = { controller, task: message.task };
    running.set(message.lease, entry);
    const def = HUB_TASKS.get(message.task);
    let last = 0;
    const progress = (done: number, total?: number, note?: string): void => {
      const now = Date.now();
      if (now - last < 1_000 / PROGRESS_PER_SECOND && (total === undefined || done < total)) return;
      last = now;
      void say({ type: 'progress', lease: message.lease, done, ...(total === undefined ? {} : { total }), ...(note === undefined ? {} : { note: note.slice(0, 200) }) });
    };
    const started = Date.now();
    const cpu = process.cpuUsage();
    try {
      if (def === undefined) throw new TaskRefused(`this worker has no task ${message.task}`, 'NoTask');
      const inputs = taskInputs(blobs, message.files ?? [], readFile);
      const made = await def.run(message.input, inputs, controller.signal, progress);
      counts.done += 1;
      const used = process.cpuUsage(cpu);
      const compute = { wallMs: Date.now() - started, cpuMs: Math.round((used.user + used.system) / 1_000) };
      if (!controller.signal.aborted) answer(message.lease, { type: 'result', lease: message.lease, output: made.output, mimes: made.blobs.map((blob) => blob.mime), compute }, made.blobs.map((blob) => blob.bytes));
    } catch (error) {
      counts.failed += 1;
      const refused = error instanceof TaskRefused;
      answer(message.lease, {
        type: 'fail', lease: message.lease, error: error instanceof Error ? error.message : String(error), retry: !refused && !controller.signal.aborted,
        ...(refused ? { kind: error.kind } : error instanceof Error ? { kind: error.name } : {}),
      });
    } finally {
      clearTimeout(entry.stuck);
      running.delete(message.lease);
    }
    if (counts.done + counts.failed >= settings.FNLOOM_WORKER_RECYCLE) recycling = true;
    maybeEnd();
    void say({ type: 'status', memoryMb: memoryMb(), ...counts });
  };

  const hello = (auth: WorkerAuth | undefined): WorkerSays => ({
    type: 'hello', token: remote === undefined ? readWorkerToken(settings.FNLOOM_DATA) ?? '' : '', ...(auth === undefined ? {} : { auth }),
    id, protocol: WORKER_PROTOCOL, version: HUB_INFO.version, pid: process.pid, tasks: [...HUB_TASKS.keys()], memoryMb: memoryMb(), ...counts,
    slots: settings.FNLOOM_WORKER_SLOTS, pools: [settings.FNLOOM_WORKER_POOL], labels: settings.FNLOOM_WORKER_LABELS.split(',').map((label) => label.trim()).filter((label) => label !== ''),
    holding: [...running.keys(), ...held.keys()], ...(contentDir === undefined ? {} : { contentDir }), host: hostname().slice(0, 253), cpus: availableParallelism(),
    sandboxed: 'permission' in process && process.execArgv.some((flag) => flag === '--permission' || flag === '--experimental-permission'),
  });

  /** The proof a remote worker answers the challenge with. */
  const authFor = (nonce: string): WorkerAuth | undefined => {
    if (identity === undefined) return undefined;
    const signature = sign(null, Buffer.from(nonce), identity.privateKey).toString('base64');
    if (identity.joined(hubKey)) return { kind: 'key', key: identity.publicKey, signature };
    const token = settings.FNLOOM_WORKER_JOIN;
    if (token === undefined || token === '') return undefined;
    return { kind: 'join', token, key: identity.publicKey, signature };
  };

  const onMessage = (to: Channel, message: HubMessage, blobs: Uint8Array[]): void => {
    switch (message.type) {
      case 'challenge': {
        const auth = authFor(message.nonce);
        if (auth === undefined) { log('no-proof', { hint: 'set FNLOOM_WORKER_JOIN to a join token an admin made under Admin › Workers' }); to.close(); return; }
        void to.send(hello(auth));
        return;
      }
      case 'welcome':
        backoff = 100;
        welcomed = true;
        name = message.name;
        if (message.paired === true) identity?.markJoined(hubKey);
        log('joined', { hub: remote ?? channelPath, name: message.name, pools: message.pools, holding: running.size + held.size });
        // answers the hub may not have had: sent again
        for (const kept of held.values()) void to.send(kept.message, kept.blobs);
        if (draining) void to.send({ type: 'draining' });
        clearInterval(status);
        status = setInterval(() => { if (running.size === 0) void say({ type: 'status', memoryMb: memoryMb(), ...counts }); }, STATUS_EVERY);
        status.unref();
        return;
      case 'refused':
        log('refused', { reason: message.reason });
        // a key the hub no longer knows (it was removed): join again with the token, if there is one
        if (remote !== undefined && /unknown key|removed/i.test(message.reason) && identity !== undefined) identity.forget(hubKey);
        to.close();
        if (remote !== undefined) backoff = REFUSED_WAIT;
        return;
      case 'task':
        void run(message, blobs);
        return;
      case 'cancel': {
        const current = running.get(message.lease);
        if (current === undefined) { void say({ type: 'status', memoryMb: memoryMb(), ...counts }); return; }
        current.controller.abort();
        // a remote task that won't stop takes its worker with it (whoever started the worker starts it again)
        if (remote !== undefined) {
          current.stuck = setTimeout(() => { log('stuck', { task: current.task }); io.exit(STUCK_EXIT); }, settings.FNLOOM_WORKER_CANCEL_GRACE);
          current.stuck.unref();
        }
        return;
      }
      case 'took':
      case 'late': {
        const kept = held.get(message.lease);
        if (kept !== undefined) { clearTimeout(kept.timer); held.delete(message.lease); }
        maybeEnd();
        return;
      }
      case 'park':
        parked = true;
        log('parking', { running: running.size });
        maybeEnd();
        return;
    }
  };

  function open(): void {
    if (closed) return;
    welcomed = false;
    const events = (to: () => Channel | undefined) => ({
      frame: (frame: { message: unknown; blobs: Uint8Array[] }) => {
        const parsed = HubMessage.safeParse(frame.message);
        const current = to();
        if (!parsed.success || current === undefined) { current?.close(); return; }
        onMessage(current, parsed.data, frame.blobs);
      },
      close: () => {
        clearInterval(status);
        const current = to();
        if (current === channel) { welcomed = false; channel = undefined; reconnect(); }
      },
      bad: (error: unknown) => { log('frame.bad', { error: String(error) }); },
    });
    if (remote === undefined) {
      const token = readWorkerToken(settings.FNLOOM_DATA);
      if (token === undefined) { reconnect(); return; }
      const socket = connect(channelPath);
      const holder: { made?: Channel } = {};
      const made = socketChannel(socket, events(() => holder.made));
      holder.made = made;
      channel = made;
      socket.on('connect', () => { void made.send(hello(undefined)); });
      return;
    }
    const ca = settings.FNLOOM_WORKER_CA === undefined ? undefined : readFileSync(settings.FNLOOM_WORKER_CA);
    const ws = new WebSocket(workersUrl(remote), { ...(ca === undefined ? {} : { ca }), maxPayload: 1024 * 1024 * 1024, handshakeTimeout: 10_000 });
    const holder: { made?: Channel } = {};
    const made = wsChannel(ws, 'remote', undefined, events(() => holder.made));
    holder.made = made;
    channel = made;
  }

  // a launcher gone means this worker goes too: it never outlives the stack that started it
  const parent = settings.FNLOOM_WORKER_PARENT;
  const watch = parent === undefined ? undefined : setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EPERM') return;
      log('orphaned', { parent });
      closed = true;
      channel?.close();
      io.exit(0);
    }
  }, PARENT_EVERY);
  watch?.unref();

  let health: Server | undefined;
  if (settings.FNLOOM_WORKER_HEALTH_PORT !== undefined) {
    health = createServer((req, res) => {
      const ok = req.url === '/healthz' ? !closed : req.url === '/readyz' ? welcomed && !draining && !closed : false;
      res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({ ok, welcomed, draining, running: running.size }));
    });
    health.listen(settings.FNLOOM_WORKER_HEALTH_PORT);
    health.unref();
  }

  log('started', { remote: remote ?? null, channel: remote === undefined ? channelPath : undefined, pid: process.pid, slots: settings.FNLOOM_WORKER_SLOTS });
  open();

  const handle: WorkerHandle = {
    get welcomed() { return welcomed; },
    get running() { return [...running.keys()]; },
    get holding() { return [...held.keys()]; },
    get name() { return name; },
    close: () => {
      closed = true;
      stopListening();
      clearInterval(status);
      clearInterval(watch);
      health?.close();
      for (const one of running.values()) one.controller.abort();
      for (const kept of held.values()) clearTimeout(kept.timer);
      channel?.close();
    },
    drain: async () => {
      draining = true;
      void say({ type: 'draining' });
      log('draining', { running: running.size, ms: settings.FNLOOM_WORKER_DRAIN });
      const until = Date.now() + settings.FNLOOM_WORKER_DRAIN;
      while (running.size > 0 && Date.now() < until) await new Promise((done) => setTimeout(done, 100));
      // what didn't finish in time is given back: the hub tries it again elsewhere
      for (const [lease, one] of running) {
        one.controller.abort();
        await say({ type: 'fail', lease, error: 'the worker stopped before it finished', retry: true, kind: 'WorkerStopped' });
      }
      const sent = Date.now() + 2_000;
      while (held.size > 0 && welcomed && Date.now() < sent) await new Promise((done) => setTimeout(done, 50));
      handle.close();
    },
  };
  // a move to another hub, from the launcher
  const move = (message: unknown): void => {
    const parsed = MoveMessage.safeParse(message);
    if (!parsed.success || parsed.data.channel === channelPath) return;
    log('moving', { to: parsed.data.channel });
    channelPath = parsed.data.channel;
    channel?.close();
  };
  process.on('message', move);
  stopListening = () => { process.off('message', move); };
  return handle;
}

/** A switch of hub, from the launcher. */
const MoveMessage = z.object({ type: z.literal('fnloom.worker.hub'), channel: z.string() });

/** Run a worker until the process ends: SIGTERM drains it; the launcher's IPC channel closing ends it. */
export function runWorker(env: NodeJS.ProcessEnv = process.env): WorkerHandle {
  const settings = WorkerSettings.parse(env);
  const handle = startWorker(settings, {
    log: (event, data = {}) => { console.info(`worker.${event}`, { worker: settings.FNLOOM_WORKER_ID, ...data }); },
    exit: (code) => { process.exit(code); },
  });
  const drain = (): void => { void handle.drain().then(() => { process.exit(0); }); };
  process.once('SIGTERM', drain);
  process.once('SIGINT', drain);
  // the launcher's channel closing means the launcher is gone: so is this worker
  process.on('disconnect', () => { process.exit(0); });
  return handle;
}
