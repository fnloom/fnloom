/**
 * Boots the whole harness on this machine: builds the web app, starts the hub (which serves the build), signs in as
 * the single admin account, pairs the fs, web, input, widgets, code, api, claude, tasks, hooks, (when listed) google-calendar and
 * outlook-calendar,
 * (when its config is given) ollama, (when listed) schedule and
 * (one process per configured database instance) database systems with one-time pairing tokens the first time, starts them, and configures
 * each with its config. `npm run dev` and the e2e tests both use it; `stop()` stops every process it started. With
 * `restart`, each process is supervised: restarted when it crashes or stops answering, with why in the crash log.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { networkInterfaces } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InstanceName, SystemName, type Json, type SystemView } from '@fnloom/core';
import { Type } from '@aeye/gin';
import { encodeValue, type ConfigOf } from '@fnloom/sdk';
import { SYSTEM_ENV } from '@fnloom/sdk/server';
import type { DatabaseContract } from '../systems/database/shared/index.ts';
import type { fs } from '../systems/fs/shared/index.ts';
import type { CalendarContract } from '../systems/google-calendar/shared/index.ts';
import type { OllamaConfigInput } from '../systems/ollama/shared/index.ts';
import type { OutlookContract } from '../systems/outlook-calendar/shared/index.ts';
import type { WebContract } from '../systems/web/shared/index.ts';
import { logCrash, Supervisor, type SuperviseOptions } from './supervise.ts';
import { signIn, waitFor, type Credentials, type SignedIn } from './hub-client.ts';
import { clearHandovers, LauncherControl, readHandovers, type HubSlot } from './launcher/control.ts';
import { FrontDoor, loadProxyKey } from './launcher/front-door.ts';
import { LauncherHubs, resumeHandover } from './launcher/instances.ts';
import { newerRuntime } from '../packages/hub/src/updates/installed-runtime.ts';
import { isVerified, readCurrent, runtimeLaunch, type RuntimeLaunch } from '../packages/hub/src/updates/stage.ts';
import { controlAddress } from '../packages/hub/src/updates/wire.ts';

/** The repository root. */
export const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** Resolved as packages are, so they are found where npm put them (beside an installed package, not inside it). */
const resolvePackage = createRequire(import.meta.url).resolve;
const TSX = resolvePackage('tsx/cli');
const VITE = join(dirname(resolvePackage('vite/package.json')), 'bin', 'vite.js');

/** The systems the stack runs, with the config each gets once it has connected. */
export interface StackSystems {
  readonly fs: ConfigOf<(typeof fs)['defs']>;
  /** The web system's config; absent, its defaults (it reads `TAVILY_API_KEY` from the environment). */
  readonly web?: ConfigOf<WebContract['defs']>;
  /** The Google Calendar system's config (an older OAuth client, or `{}`: the hub signs people in); absent, it isn't started. */
  readonly calendar?: ConfigOf<CalendarContract['defs']>;
  /** The Outlook Calendar system's config (an older Entra app, or `{}`: the hub signs people in); absent, it isn't started. */
  readonly outlook?: ConfigOf<OutlookContract['defs']>;
  /** The Ollama system's config (where its Ollama runs); absent, it isn't started. */
  readonly ollama?: OllamaConfigInput;
  /** The database fleet: one process per instance (by instance name), each with its database's config; absent, none runs. */
  readonly databases?: Readonly<Record<string, ConfigOf<DatabaseContract['defs']>>>;
}

/** The process each system runs as: its own name, but `web-system` for the web system (`web` is the app's build). */
export const SYSTEM_COMPONENTS = { fs: 'fs', web: 'web-system', input: 'input', widgets: 'widgets', artifacts: 'artifacts', images: 'images', code: 'code', api: 'api', calendar: 'calendar', outlook: 'outlook', database: 'database', claude: 'claude', ollama: 'ollama', schedule: 'schedule', tasks: 'tasks', hooks: 'hooks' } as const satisfies Record<Exclude<keyof StackSystems, 'databases'> | 'input' | 'widgets' | 'artifacts' | 'images' | 'code' | 'api' | 'database' | 'claude' | 'schedule' | 'tasks' | 'hooks', string>;

/** A process the stack runs (`worker`: each of the hub's local workers). */
export type ComponentName = 'web' | 'hub' | 'worker' | (typeof SYSTEM_COMPONENTS)[keyof typeof SYSTEM_COMPONENTS];

/** How to boot the stack. */
export interface StackOptions {
  /** The hub's port; the web app is served by the hub on the same port. */
  readonly port: number;
  /** The data folder (database, files, keys, logs, system state). */
  readonly data: string;
  readonly admin: Credentials;
  /** Build the web app first (`vite build`). */
  readonly build: boolean;
  /** Restart the hub and systems when their source changes (`tsx watch`). */
  readonly watch: boolean;
  /**
   * A bundled hub to run with plain Node instead of the hub's source (`npm run live`), and the built web app it serves.
   * Never watched.
   */
  readonly pinned?: { readonly hub: string; readonly web: string };
  /** Which of hub, fs, web-system, input, widgets, artifacts, images, code, api, claude, calendar, outlook, ollama, schedule, tasks, hooks and database to run (`web` is the build step). */
  readonly only: ReadonlySet<ComponentName>;
  readonly systems: StackSystems;
  /** Extra environment for the hub (models, tunables). */
  readonly hubEnv?: Readonly<Record<string, string>>;
  /** Where the hub runs, and so whose `.env` it reads (the repository's when absent): a live check keeps it out this way. */
  readonly hubCwd?: string;
  /** Extra environment for every system. */
  readonly systemEnv?: Readonly<Record<string, string>>;
  /** Where each process's output goes. */
  readonly output: (component: ComponentName, line: string, stream: 'out' | 'err') => void;
  /** How long to wait for the hub and each system. */
  readonly timeout?: number;
  /** Supervise each process (dev): restart it when it crashes or stops answering, logging why to `<data>/logs/crashes.log`. */
  readonly restart?: Omit<SuperviseOptions, 'log'>;
  /**
   * Run the hub so it can be updated in place (`fnloom start`): the launcher serves its control channel, runs an
   * update's installer, and stops one hub and starts another (`scripts/launcher/control.ts`). The hub starts from the
   * runtime `runtimes/current.json` names when it is verified, else from this package.
   */
  readonly updates?: { readonly version: string };
  /**
   * The hub's local workers (`FNLOOM_WORKERS_LOCAL`; none when absent or 0): processes the stack keeps beside the hub,
   * not the hub's children, so a hub restart doesn't end them. Each is started again when it exits (at once after it
   * replaced itself after its share of tasks, else after a short delay, logged as a crash).
   */
  readonly workers?: { readonly count: number; readonly memoryMb?: number; readonly recycle?: number; readonly sandbox?: boolean };
  /** Worker replicas to start per premade system (`{ web: 2 }`): extra copies serving only its fns routed to replicas. */
  readonly replicas?: Readonly<Record<string, number>>;
}

/** A running stack. */
export interface Stack {
  /** The hub on this machine. */
  readonly url: string;
  /** The hub at each of this machine's network addresses (Wi-Fi, VPN), for other devices. */
  readonly lanUrls: readonly string[];
  /** Signed in as the admin. */
  readonly admin: SignedIn;
  /** The launcher's control (with `updates`). */
  readonly launcher?: LauncherControl;
  /** The hub process (with `updates`). */
  readonly hub?: HubSlot;
  stop(): Promise<void>;
}

/** This machine's IPv4 addresses other devices can reach (every interface but loopback). */
export function lanAddresses(): string[] {
  return Object.values(networkInterfaces()).flat().flatMap((n) => (n?.family === 'IPv4' && !n.internal ? [n.address] : []));
}

/** How many of a process's last output lines the crash log keeps. */
const RECENT_LINES = 40;

/** A started child process and the promise of its exit code. */
export interface Child {
  readonly name: ComponentName;
  readonly process: ChildProcess;
  readonly exited: Promise<number | null>;
}

/**
 * What a process that must not see the launcher's secrets gets of its environment (a local worker: no database
 * password, no model keys): what Node.js and the operating system need to run, nothing of fnloom's or anyone's settings.
 */
const BARE_ENV = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS|LANG|LC_ALL|LC_CTYPE|TZ|USER|USERNAME|LOGNAME|SHELL|XDG_RUNTIME_DIR)$/i;

/** The bare environment: only the names `BARE_ENV` allows. */
export function bareEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(env).flatMap(([key, value]) => (value !== undefined && BARE_ENV.test(key) ? [[key, value]] : [])));
}

/** Spawn a Node script, routing its output line by line (`bare`: with only the bare environment plus `env`). */
export function runComponent(name: ComponentName, args: readonly string[], options: { cwd: string; env: Readonly<Record<string, string>>; output: StackOptions['output']; node?: string; bare?: boolean }): Child {
  const child = spawn(options.node ?? process.execPath, [...args], { cwd: options.cwd, env: { ...(options.bare === true ? bareEnv() : process.env), ...options.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = (stream: 'out' | 'err') => (chunk: Buffer) => {
    for (const line of chunk.toString().split(/\r?\n/)) { if (line !== '') { options.output(name, line, stream); } }
  };
  child.stdout.on('data', lines('out'));
  child.stderr.on('data', lines('err'));
  const exited = new Promise<number | null>((done) => { child.on('exit', (code) => { done(code); }); });
  return { name, process: child, exited };
}

/**
 * Stop a child and wait for it (killing it hard after `grace` ms). On Windows signals can't be sent and `tsx` runs the
 * script in a grandchild, so the whole process tree is ended with `taskkill /T`.
 */
export async function halt(child: Child, grace: number): Promise<void> {
  if (child.process.exitCode !== null) { return; }
  const pid = child.process.pid;
  if (process.platform === 'win32' && pid !== undefined) {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    await child.exited;
    return;
  }
  child.process.kill('SIGTERM');
  const timer = setTimeout(() => { child.process.kill('SIGKILL'); }, grace);
  await child.exited;
  clearTimeout(timer);
}

/** The exit code of a worker that replaced itself after its share of tasks (`packages/hub/src/workers/worker-main.ts`). */
export const WORKER_RECYCLE_EXIT = 75;

/** The exit code of a local worker the admin switched off: none is started until the switch is on again. */
export const WORKER_PARKED_EXIT = 76;

/** What `keepWorker` is told. */
export interface KeepWorkerOptions {
  readonly delay: number;
  readonly crashLog: string;
  readonly recent: () => readonly string[];
  /** Whether a worker may run now (the admin's switch, `<data>/workers/pool.json`); default always. */
  readonly allowed?: () => boolean;
  /** How often `allowed` is looked at again while it says no. */
  readonly poll?: number;
}

/**
 * Keep one local worker running: started again whenever it exits until `stop()`. A worker that replaced itself
 * (`WORKER_RECYCLE_EXIT`) starts again at once; one the admin switched off (`WORKER_PARKED_EXIT`), or any worker while
 * `allowed` says no, waits until it says yes; any other exit is a crash, logged with its last lines, and waits `delay`.
 * `restart()` starts a fresh one at once and stops the old one (after an update put the hub on another version, so the
 * workers run the same version as the hub).
 */
export function keepWorker(start: () => Child, options: KeepWorkerOptions): { stop(): Promise<void>; restart(): Promise<void>; readonly child: () => Child | undefined } {
  let stopped = false;
  const isStopped = (): boolean => stopped;
  const allowed = options.allowed ?? (() => true);
  let child: Child | undefined;
  /** The wait while the switch is off, if waiting. */
  let parked: ReturnType<typeof setInterval> | undefined;
  const launch = (): void => {
    if (stopped || child !== undefined || parked !== undefined) return;
    if (!allowed()) {
      parked = setInterval(() => {
        if (stopped || !allowed()) return;
        clearInterval(parked);
        parked = undefined;
        launch();
      }, options.poll ?? 2_000);
      parked.unref();
      return;
    }
    const current = start();
    child = current;
    watch(current);
  };
  const watch = (current: Child): void => {
    void current.exited.then(async (code) => {
      if (stopped || current !== child) return;
      if (code !== WORKER_RECYCLE_EXIT && code !== WORKER_PARKED_EXIT) {
        logCrash(options.crashLog, current.name, `it exited with code ${String(code)}`, options.recent());
        await new Promise((done) => setTimeout(done, options.delay));
      }
      // stopped, or restarted while it waited: a fresh one already runs, so this one isn't replaced twice
      if (isStopped() || current !== child) return;
      child = undefined;
      launch();
    });
  };
  launch();
  return {
    child: () => child,
    stop: async () => {
      stopped = true;
      clearInterval(parked);
      if (child !== undefined) await halt(child, 10_000);
    },
    restart: async () => {
      if (stopped) return;
      const old = child;
      child = undefined;
      launch();
      if (old !== undefined) await halt(old, 10_000);
    },
  };
}

/** The admin's switch as the hub wrote it for the launcher (`<data>/workers/pool.json`); on when there is none yet. */
export function poolSwitch(data: string): { readonly enabled: boolean; readonly contentDir?: string } {
  try {
    const read: unknown = JSON.parse(readFileSync(join(data, 'workers', 'pool.json'), 'utf8'));
    if (typeof read !== 'object' || read === null) return { enabled: true };
    const enabled = 'enabled' in read ? read.enabled !== false : true;
    const contentDir = 'contentDir' in read && typeof read.contentDir === 'string' ? read.contentDir : undefined;
    return { enabled, ...(contentDir === undefined ? {} : { contentDir }) };
  } catch {
    return { enabled: true };
  }
}

/** Whether this Node runs TypeScript itself (type stripping: 22.18 and later), which a sandboxed worker needs. */
export function stripsTypes(versions: { readonly node: string } = process.versions, features: object = process.features): boolean {
  if ('typescript' in features) return features.typescript === 'strip' || features.typescript === 'transform';
  const [major = 0, minor = 0] = versions.node.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 18);
}

/**
 * Folders a worker is granted, made now if they aren't there yet: Node's permission model checks a grant against the
 * path as it was when the process started, so a folder made later (the hub makes `workers` with its token, and the
 * content folder, after the workers start) stays out of reach on Windows, and the worker can't read its token or a
 * task's input.
 */
export function grantedFolders(folders: readonly string[]): readonly string[] {
  for (const folder of folders) mkdirSync(folder, { recursive: true });
  return folders;
}

/**
 * The Node flags that run a worker under the permission model: it may read fnloom's own code and packages and the
 * folders in `reads` (a local worker: its data folder's `workers` folder, with its token, and the content folder, for
 * inputs handed to it by path), write only `writes` (a remote worker: its home, with its key), and start no processes
 * or threads.
 *
 * That is the boundary: fnloom's folder is granted whole (Node resolves its code from all over it), so a `.env` or a
 * data folder kept inside it is readable by a worker too. An installed fnloom keeps its data in `~/.fnloom`, outside it.
 */
export function workerSandbox(root: string, extraReads: readonly string[], writes: readonly string[] = []): string[] {
  const reads = new Set<string>([resolve(root), ...extraReads.map((path) => resolve(path)), ...writes.map((path) => resolve(path))]);
  // packages linked from elsewhere (workspaces, a checkout whose node_modules are links): their real folders
  const modules = join(root, 'node_modules');
  for (const name of safeList(modules)) {
    const entries = name.startsWith('@') ? safeList(join(modules, name)).map((one) => join(name, one)) : [name];
    for (const entry of entries) {
      const real = safeReal(join(modules, entry));
      if (real === undefined || real.startsWith(resolve(root))) continue;
      reads.add(dirname(name.startsWith('@') ? dirname(real) : real));
    }
  }
  return ['--permission', ...[...reads].map((path) => `--allow-fs-read=${path}`), ...writes.map((path) => `--allow-fs-write=${resolve(path)}`)];
}

function safeList(dir: string): string[] {
  try { return readdirSync(dir).filter((name) => !name.startsWith('.')); } catch { return []; }
}

function safeReal(path: string): string | undefined {
  try { return realpathSync(path); } catch { return undefined; }
}

/** Whether an error is the hub shedding load (503), which passes once its startup work (indexing catch-up) settles. */
function isBusy(error: unknown): boolean {
  return error instanceof Error && 'status' in error && error.status === 503;
}

/** Run a hub call, retrying while the hub is busy, for up to `timeout`. */
async function whileBusy<T>(call: () => Promise<T>, timeout: number): Promise<T> {
  const until = Date.now() + timeout;
  for (;;) {
    try {
      return await call();
    } catch (error) {
      if (!isBusy(error) || Date.now() > until) { throw error; }
      await new Promise((done) => setTimeout(done, 1_000));
    }
  }
}

/**
 * One answer shared by every ask within `fresh` ms of the one that fetched it (a failed fetch isn't kept). The
 * supervisor checks each system it runs on its own timer, every few seconds: they share one systems list instead of
 * each asking the hub for the whole list.
 */
export function shared<T>(fetch: () => Promise<T>, fresh: number, clock: () => number = Date.now): () => Promise<T> {
  let last: { readonly at: number; readonly answer: Promise<T> } | undefined;
  return () => {
    if (last === undefined || clock() - last.at >= fresh) {
      const answer = fetch();
      const kept = { at: clock(), answer };
      last = kept;
      answer.catch(() => { if (last === kept) { last = undefined; } });
    }
    return last.answer;
  };
}

/** The hub's systems, listed (retrying while it is busy). */
type SystemsList = () => Promise<readonly SystemView[]>;

/** What the stack reads of a system in the hub's systems list. */
export type SystemSeen = Pick<SystemView, 'name' | 'status' | 'needsConfig' | 'configType' | 'lastSeenAt'> & {
  readonly instances: ReadonlyArray<Pick<SystemView['instances'][number], 'instance' | 'status' | 'config' | 'lastSeenAt'>>;
};

/** One instance of a system as the stack sees it: its status, whether it needs config, and whether it is ready. */
export interface InstanceSeen {
  readonly status: SystemView['status'];
  readonly needsConfig: boolean;
  readonly ready: boolean;
}

/**
 * One instance of a system (its default instance when `instance` is absent) in a systems list, or undefined. Ready
 * means connected (or waiting for config once its contract has arrived) on a connection made since `since` (when the
 * stack started the hub): a row left saying connected by a hub that was killed is not a connection of this boot.
 */
export function instanceIn(views: readonly SystemSeen[], name: SystemName, instance: InstanceName | undefined, since?: number): InstanceSeen | undefined {
  const view = views.find((s) => s.name === name);
  if (view === undefined) { return undefined; }
  const fresh = (lastSeenAt: number | undefined): boolean => since === undefined || (lastSeenAt !== undefined && lastSeenAt >= since);
  // needs-config only counts once its contract (and so its config type) has arrived
  const ready = (status: SystemView['status'], lastSeenAt: number | undefined): boolean =>
    (status === 'connected' || (status === 'needs-config' && view.configType !== undefined)) && fresh(lastSeenAt);
  if (instance === undefined) { return { status: view.status, needsConfig: view.needsConfig, ready: ready(view.status, view.lastSeenAt) }; }
  const found = view.instances.find((i) => i.instance === instance);
  return found === undefined ? undefined : { status: found.status, needsConfig: found.config === undefined, ready: ready(found.status, found.lastSeenAt) };
}

/** One instance of a system as the hub sees it now (see `instanceIn`). */
async function instanceOf(systems: SystemsList, name: SystemName, instance: InstanceName | undefined, since?: number): Promise<InstanceSeen | undefined> {
  return instanceIn(await systems(), name, instance, since);
}

/** The config type of a system contract a module exports (`<contract>.defs.config`), or undefined. */
function configTypeOf(contract: unknown): Type | undefined {
  if (typeof contract !== 'object' || contract === null || !('defs' in contract)) { return undefined; }
  const { defs } = contract;
  if (typeof defs !== 'object' || defs === null || !('config' in defs)) { return undefined; }
  // a gin type, as every contract's config is (`system({ config })`)
  return defs.config instanceof Type ? defs.config : undefined;
}

/** Boot the stack. */
export async function startStack(options: StackOptions): Promise<Stack> {
  const timeout = options.timeout ?? 60_000;
  const data = resolve(ROOT, options.data);
  mkdirSync(data, { recursive: true });
  const children: Array<{ stop(): Promise<void> }> = [];
  let launcher: { control: LauncherControl; slot: LauncherHubs; door: FrontDoor } | undefined;
  const pool: Array<ReturnType<typeof keepWorker>> = [];
  // the runtime the hub runs when an update installed one (with `updates`); the workers run the same
  let hubRuntime: RuntimeLaunch | undefined;
  const stop = async (): Promise<void> => {
    // systems first, so they don't see the hub go away and start reconnecting
    for (const child of [...children].reverse()) { await child.stop(); }
    children.length = 0;
  };
  const crashLog = join(data, 'logs', 'crashes.log');
  // the last lines each process printed, for the crash log
  const recent = new Map<ComponentName, string[]>();
  const output: StackOptions['output'] = (component, line, stream) => {
    const lines = recent.get(component) ?? [];
    lines.push(line);
    if (lines.length > RECENT_LINES) { lines.shift(); }
    recent.set(component, lines);
    options.output(component, line, stream);
  };
  /**
   * Start a process: supervised when `restart` is set (`alive` says whether it answers), else once. A system runs in its
   * own folder, as the hub and fs start installed ones, so `serve` finds its `system.json` and its context folder.
   */
  const launch = (name: ComponentName, args: readonly string[], env: Readonly<Record<string, string>>, alive: () => Promise<boolean | undefined>, cwd = ROOT): void => {
    const start = (): Child => runComponent(name, args, { cwd, env, output });
    if (options.restart === undefined) {
      const child = start();
      children.push({ stop: () => halt(child, 10_000) });
      return;
    }
    children.push(new Supervisor<Child>({
      name, start, alive, exited: (child) => child.exited, halt: (child) => halt(child, 10_000), recent: () => recent.get(name) ?? [],
    }, { ...options.restart, log: crashLog }));
  };

  try {
    if (options.only.has('web') && options.build) {
      const build = runComponent('web', [VITE, 'build'], { cwd: join(ROOT, 'packages', 'web'), env: {}, output: options.output });
      if (await build.exited !== 0) { throw new Error('the web build failed'); }
    }

    const url = `http://127.0.0.1:${options.port}`;
    const lanUrls = lanAddresses().map((address) => `http://${address}:${options.port}`);
    // the hub's local workers, started first so they are stopped last: they belong to the stack, not to the hub, and
    // reach it again by themselves after it restarts. With `updates` they run the runtime the hub runs (an installed
    // update's, once there is one), and are started again on it when an update swaps the hub's version.
    const workers = options.only.has('hub') ? options.workers?.count ?? 0 : 0;
    for (let i = 1; i <= workers; i += 1) {
      const entry = join(ROOT, 'packages', 'hub', 'src', 'main.ts');
      const own = options.pinned !== undefined ? [options.pinned.hub, 'worker'] : options.watch ? [TSX, 'watch', entry, 'worker'] : [TSX, entry, 'worker'];
      const memory = options.workers?.memoryMb;
      // under Node's permission model when this Node runs TypeScript itself (no loader, which would need more rights)
      const sandboxed = options.workers?.sandbox !== false && options.pinned === undefined && !options.watch && stripsTypes();
      if (i === 1 && !sandboxed) {
        // said once: the Workers page shows each such worker as having full access too
        const why = options.workers?.sandbox === false ? 'switched off' : options.pinned !== undefined ? 'a pinned runtime' : options.watch ? 'watch mode' : `Node ${process.versions.node} (22.18 or later runs it)`;
        output('worker', `workers.sandbox.off: the local workers run without Node's permission model (${why}), so they can read and write what this user can`, 'err');
      }
      const env = {
        FNLOOM_DATA: data, FNLOOM_PORT: String(options.port), FNLOOM_WORKER_ID: `local-${i}`,
        // it ends when this launcher is gone, however it went
        FNLOOM_WORKER_PARENT: String(process.pid),
        ...(options.workers?.recycle === undefined ? {} : { FNLOOM_WORKER_RECYCLE: String(options.workers.recycle) }),
        ...(memory === undefined ? {} : { NODE_OPTIONS: `--max-old-space-size=${memory}` }),
      };
      // a worker gets only what it needs: none of the launcher's environment (a database password, model keys), and it
      // reads no .env of its own (main.ts takes only the worker's settings from one)
      const worker = keepWorker(() => {
        const runtime = hubRuntime;
        // the content folder it may read (the hub says where, once it has run; else the default under the data folder)
        const content = poolSwitch(data).contentDir ?? resolve(options.hubEnv?.['FNLOOM_FILES_DIR'] ?? join(data, 'files'), 'content');
        const started = { ...env, FNLOOM_WORKER_CONTENT: content };
        if (runtime !== undefined) return runComponent('worker', [...runtime.args, 'worker'], { cwd: options.hubCwd ?? ROOT, env: { ...runtime.env, ...started }, output, node: runtime.node, bare: true });
        if (sandboxed) return runComponent('worker', [...workerSandbox(ROOT, grantedFolders([join(data, 'workers'), content])), entry, 'worker'], { cwd: options.hubCwd ?? ROOT, env: started, output, bare: true });
        return runComponent('worker', own, { cwd: options.hubCwd ?? ROOT, env: started, output, bare: true });
      }, {
        delay: options.restart?.delay ?? 1_000, crashLog, recent: () => recent.get('worker') ?? [],
        // the admin switched the pool off: no local workers until it is on again
        allowed: () => poolSwitch(data).enabled,
      });
      pool.push(worker);
      children.push(worker);
    }
    // a system is ready once it has connected to the hub this stack starts: a connection seen from now on
    const since = options.only.has('hub') ? Date.now() : undefined;
    if (options.only.has('hub')) {
      const entry = join(ROOT, 'packages', 'hub', 'src', 'main.ts');
      const args = options.pinned !== undefined ? [options.pinned.hub] : options.watch ? [TSX, 'watch', entry] : [TSX, entry];
      // every address unless FNLOOM_HOST says otherwise (the desktop app keeps its hub to this computer when asked to)
      const host = process.env['FNLOOM_HOST'] ?? '0.0.0.0';
      const thisComputerOnly = host === '127.0.0.1' || host === 'localhost' || host === '::1';
      const hubEnv = {
        ...(options.pinned === undefined ? {} : { FNLOOM_WEB_DIST: options.pinned.web }),
        FNLOOM_PORT: String(options.port), FNLOOM_HOST: host, FNLOOM_DATA: data, FNLOOM_URL: thisComputerOnly ? url : lanUrls[0] ?? url,
        FNLOOM_ADMIN_EMAIL: options.admin.email, FNLOOM_ADMIN_PASSWORD: options.admin.password, ...options.hubEnv,
      };
      if (options.updates === undefined) {
        launch('hub', args, hubEnv, async () => (await fetch(`${url}/readyz`)).ok, options.hubCwd);
      } else {
        launcher = await updatableHub({
          data, url, port: options.port, host, own: { version: options.updates.version, args }, env: hubEnv, cwd: options.hubCwd ?? ROOT, output,
          log: (event, fields) => { options.output('hub', `${event} ${JSON.stringify(fields ?? {})}`, 'out'); },
          // the workers follow the hub onto the version it now runs (they were started before it, on this package)
          swapped: (runtime) => { hubRuntime = runtime; for (const worker of pool) { void worker.restart(); } },
        });
        children.push({ stop: async () => { await launcher?.control.stop(); await launcher?.slot.stopAll(); await launcher?.door.close(); } });
      }
    }
    await waitFor('the hub to be ready', async () => ((await fetch(`${url}/readyz`)).ok ? true : undefined), { timeout });
    const admin = await signIn(url, options.admin);
    const listed: SystemsList = () => whileBusy(() => admin.hub.call('systems'), timeout);
    // the supervisor's checks share one list per check round (each system has its own timer)
    const checked = shared(listed, options.restart?.every ?? 0);

    const link = `ws://127.0.0.1:${options.port}/link`;
    // each system's contract is loaded only when it runs, so a copy of the harness without a system's folder (the
    // published package leaves the heavy ones out: they install as package zips) runs the others
    const configOf = (folder: string, exported: string, value: unknown) => async (): Promise<Json> => {
      const loaded: unknown = await import(pathToFileURL(join(ROOT, 'systems', folder, 'shared', 'index.ts')).href);
      const found: unknown = typeof loaded === 'object' && loaded !== null ? Reflect.get(loaded, exported) : undefined;
      const config = configTypeOf(found);
      if (config === undefined) { throw new Error(`systems/${folder}/shared/index.ts exports no ${exported} contract`); }
      return encodeValue(config, value);
    };
    const entryOf = (folder: string): string => join(ROOT, 'systems', folder, 'server', 'main.ts');
    const systems = [
      { name: 'fs', entry: entryOf('fs'), config: configOf('fs', 'fs', options.systems.fs) },
      { name: 'web', entry: entryOf('web'), config: configOf('web', 'web', options.systems.web ?? {}) },
      { name: 'input', entry: entryOf('input'), config: configOf('input', 'input', {}) },
      { name: 'widgets', entry: entryOf('widgets'), config: configOf('widgets', 'widgets', {}) },
      { name: 'artifacts', entry: entryOf('artifacts'), config: configOf('artifacts', 'artifacts', {}) },
      { name: 'images', entry: entryOf('images'), config: configOf('images', 'images', {}) },
      { name: 'code', entry: entryOf('code'), config: configOf('code', 'code', {}) },
      { name: 'api', entry: entryOf('api'), config: configOf('api', 'api', {}) },
      // Claude Code sessions may start in any folder beside this repository
      { name: 'claude', entry: entryOf('claude'), config: configOf('claude', 'claude', { folders: [{ path: dirname(ROOT), label: basename(dirname(ROOT)) }] }) },
      // scheduled runs, with the default limits; it runs only when listed (`only`)
      { name: 'schedule', entry: entryOf('schedule'), config: configOf('schedule', 'schedule', {}) },
      // tasks for people and agents, with the default limits
      { name: 'tasks', entry: entryOf('tasks'), config: configOf('tasks', 'tasks', {}) },
      // hooks: fns that run when events happen, with the default limits
      { name: 'hooks', entry: entryOf('hooks'), config: configOf('hooks', 'hooks', {}) },
      ...(options.systems.calendar === undefined ? [] : [{
        name: 'calendar', system: 'google-calendar', entry: entryOf('google-calendar'), config: configOf('google-calendar', 'googleCalendar', options.systems.calendar),
      } as const]),
      ...(options.systems.outlook === undefined ? [] : [{
        name: 'outlook', system: 'outlook-calendar', entry: entryOf('outlook-calendar'), config: configOf('outlook-calendar', 'outlookCalendar', options.systems.outlook),
      } as const]),
      ...(options.systems.ollama === undefined ? [] : [{
        name: 'ollama', entry: entryOf('ollama'), config: configOf('ollama', 'ollama', options.systems.ollama),
      } as const]),
      ...Object.entries(options.systems.databases ?? {}).map(([instance, config]) => ({
        name: 'database', instance: InstanceName.parse(instance), entry: entryOf('database'), config: configOf('database', 'database', config),
      } as const)),
    ] as const satisfies ReadonlyArray<{ name: keyof typeof SYSTEM_COMPONENTS; system?: string; instance?: InstanceName; entry: string; config: () => Promise<Json> }>;
    // worker replicas (`FNLOOM_SYSTEM_REPLICAS`): extra copies of a system that serve only its fns routed to replicas,
    // each an instance of its own (`worker-1`, ...), paired and configured like the system
    const withReplicas = systems.flatMap((system) => [
      { ...system, role: undefined },
      ...('instance' in system ? [] : Array.from({ length: options.replicas?.[system.name] ?? 0 }, (_, i) => ({ ...system, instance: InstanceName.parse(`worker-${i + 1}`), role: 'worker' as const }))),
    ]);
    for (const system of withReplicas) {
      const component = SYSTEM_COMPONENTS[system.name];
      if (!options.only.has(component)) { continue; }
      const name = SystemName.parse('system' in system ? system.system : system.name);
      const instance = 'instance' in system ? system.instance : undefined;
      const label = instance === undefined ? system.name : `${system.name} ${instance}`;
      const known = await instanceOf(listed, name, instance);
      // an instance the hub already knows reconnects with its key; a new one pairs with a one-time token made for its system's name
      const token = known === undefined || known.status === 'removed'
        ? (await whileBusy(() => admin.hub.call('createPairingToken', { name, expiresIn: 600_000 }), timeout)).token
        : undefined;
      launch(component, options.watch ? [TSX, 'watch', system.entry] : [TSX, system.entry], {
        [SYSTEM_ENV.hub]: link, [SYSTEM_ENV.state]: join(data, 'dev-systems', instance === undefined ? system.name : `${system.name}-${instance}`),
        ...(instance === undefined ? {} : { [SYSTEM_ENV.instance]: instance }),
        ...(token === undefined ? {} : { [SYSTEM_ENV.pairingToken]: token }),
        ...(system.role === undefined ? {} : { [SYSTEM_ENV.role]: system.role }),
        ...options.systemEnv,
      }, async () => {
        // the hub not answering (restarting, or its loop held) says nothing about the system: its link is down because
        // the hub's is, so it isn't counted against the system (restarting every system then only made it worse)
        const seen = await instanceOf(checked, name, instance).then((found) => ({ found }), () => undefined);
        if (seen === undefined) { return undefined; }
        const status = seen.found?.status;
        return status === 'connected' || status === 'needs-config';
      }, dirname(dirname(system.entry)));
      const seen = await waitFor(`${label} to connect`, async () => {
        const view = await instanceOf(listed, name, instance, since);
        return view?.ready === true ? view : undefined;
      }, { timeout });
      // a new instance gets its config even when its defaults let it start without one (the ollama system's)
      if (seen.needsConfig || token !== undefined) {
        const config = await system.config();
        const result =await whileBusy(() => admin.hub.call('configureSystem', { system: name, config, ...(instance === undefined ? {} : { instance }) }), timeout);
        if ('problems' in result) { throw new Error(`${label} config refused: ${result.problems.join('; ')}`); }
        await waitFor(`${label} to be configured`, async () => ((await instanceOf(listed, name, instance))?.status === 'connected' ? true : undefined), { timeout });
      }
    }
    return { url, lanUrls, admin, ...(launcher === undefined ? {} : { launcher: launcher.control, hub: launcher.slot }), stop: async () => { admin.close(); await stop(); } };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * The fs config the dev and e2e stacks use: one writable root at `folder` named `name` (`harness` unless given),
 * indexed as `index` says (all unless given; `fnloom start` gives none, so a person's folder is indexed only when they
 * choose), and its own source folder. Only a new fs instance is given it, so an existing install keeps its root's name
 * (its paths and comments use it).
 */
export function fsConfig(folder: string, name = 'harness', index: 'all' | 'on-read' | 'none' = 'all'): StackSystems['fs'] {
  return { roots: [{ name, path: folder, writable: true, index }], self: join(ROOT, 'systems', 'fs') };
}

/**
 * The name of the root over a folder someone started in: the folder's own name (characters a path segment would
 * trip on made dashes), else `files` (a drive's root, or nothing left).
 */
export function rootNameOf(folder: string): string {
  const named = basename(resolve(folder)).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '');
  return named === '' || named === '.' || named === '..' ? 'files' : named;
}

/**
 * The hub as `fnloom start` runs it when it can be updated in place: the launcher's front door owns the public port
 * and each hub process listens on a private port behind it (`launcher/front-door.ts`, `launcher/instances.ts`), so an
 * update can start the new version beside the old one and switch new connections to it, or stop one and start another
 * while connections wait at the door. Each hub start gets a new control address, and the launcher's own control channel
 * is named to it. It starts from the runtime `runtimes/current.json` names, else from this package.
 */
async function updatableHub(options: {
  readonly data: string; readonly url: string; readonly port: number; readonly host: string;
  readonly own: { readonly version: string; readonly args: readonly string[] }; readonly env: Readonly<Record<string, string>>;
  readonly cwd: string; readonly output: StackOptions['output']; readonly log: (event: string, fields?: Record<string, unknown>) => void;
  /** Called when the active hub runs another runtime than the one before (an update, or a rollback). */
  readonly swapped?: (launch: RuntimeLaunch | undefined) => void;
}): Promise<{ control: LauncherControl; slot: LauncherHubs; door: FrontDoor }> {
  // a handover the launcher before this one was in the middle of (`handover.json`): its hubs know its control address
  const left = readHandovers(options.data);
  const address = left.find((one) => one.launcher !== undefined)?.launcher ?? LauncherControl.address(options.data);
  const proxyKey = loadProxyKey(options.data);
  const door = new FrontDoor({ host: options.host, port: options.port, log: options.log, proxyKey });
  await door.listen();
  const hubs = new LauncherHubs({
    ownVersion: options.own.version, door, log: options.log, controlAddress: () => controlAddress(options.data, 'hub'),
    ...(options.swapped === undefined ? {} : { swapped: options.swapped }),
    spawn: ({ launch, port, control, standby }) => {
      // the web app of the hub running now: windows still on it load its files from the new hub after the switch
      const before = hubs.get('active');
      const previousWeb = before === undefined ? options.env['FNLOOM_WEB_DIST'] : before.launch?.web ?? options.env['FNLOOM_WEB_DIST'];
      const env = {
        ...options.env, ...(launch?.env ?? {}), ...(launch?.web === undefined ? {} : { FNLOOM_WEB_DIST: launch.web }),
        // behind the door: this computer only, on its own port; FNLOOM_PORT stays the public one
        FNLOOM_HOST: '127.0.0.1', FNLOOM_LISTEN_PORT: String(port), FNLOOM_DOOR_HOST: options.host, FNLOOM_PROXY_HEADER: 'true', FNLOOM_PROXY_KEY: proxyKey,
        FNLOOM_CONTROL_PATH: control, FNLOOM_LAUNCHER_CONTROL: address, ...(standby ? { FNLOOM_HANDOVER: 'standby' } : {}),
        ...(previousWeb === undefined || previousWeb === (launch?.web ?? options.env['FNLOOM_WEB_DIST']) ? {} : { FNLOOM_WEB_PREVIOUS: previousWeb }),
      };
      const child = runComponent('hub', launch === undefined ? options.own.args : launch.args, { cwd: options.cwd, env, output: options.output, ...(launch === undefined ? {} : { node: launch.node }) });
      return { pid: child.process.pid, running: () => child.process.exitCode === null && child.process.signalCode === null, stop: () => halt(child, 30_000) };
    },
  });
  const control = new LauncherControl({ data: options.data, slot: hubs, log: options.log, ownVersion: options.own.version });
  await control.start(address);
  const launch = installedLaunch(options.data, options.own.version, options.log);
  // a handover the launcher before this one was in the middle of is finished or undone first (`handover.json`)
  let adopted = false;
  for (const saved of left) {
    const kept = saved.step === 'switched' ? saved.processes.to : saved.processes.from;
    adopted = await resumeHandover(hubs, saved, {
      launch: launch?.version === kept?.version ? launch : undefined, log: options.log, alive: processAlive,
      kill: (pid) => killTree(pid),
    }) || adopted;
  }
  clearHandovers(options.data);
  if (!adopted) await hubs.start(launch, launch?.version ?? options.own.version);
  return { control, slot: hubs, door };
}

/**
 * The runtime an update installed (`runtimes/current.json`), when it is there, verified and not older than this package
 * (the same version too: it carries its own environment and web app); undefined runs this package's own hub. An older
 * one stays unused after this package was updated by hand (`npm install -g`) past it.
 */
export function installedLaunch(data: string, own: string, log: (event: string, fields?: Record<string, unknown>) => void): RuntimeLaunch | undefined {
  const installed = readCurrent(data);
  if (installed === undefined || installed.path === '' || !isVerified(installed.path, installed.manifestSha256)) return undefined;
  if (!newerRuntime(installed.version, own, true)) {
    log('launcher.runtime.older', { path: installed.path, version: installed.version, own });
    return undefined;
  }
  try { return runtimeLaunch(installed.path); } catch (error) { log('launcher.runtime.unusable', { path: installed.path, error: String(error) }); return undefined; }
}

/** Whether a process runs. */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return error instanceof Error && 'code' in error && error.code === 'EPERM'; }
}

/** End a process and its children (a hub under tsx runs in a child), and wait until it has gone. */
async function killTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    await new Promise((done) => { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('exit', done); });
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
  }
  for (let i = 0; i < 100 && processAlive(pid); i += 1) await new Promise((done) => setTimeout(done, 100));
}
