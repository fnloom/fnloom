/**
 * The hub on this computer, as the desktop app runs it: `fnloom start` in a child process, with the Node.js runtime
 * that ships inside the app (or, in development, the repository's own CLI under this machine's Node.js).
 *
 * - **Start:** picks the port (`pickPort`: the last one, else a free one outside 4300 to 4351), then runs
 *   `<node> <cli> start --port <p> --data <data> --root <root>` with an IPC channel. It is up once it prints
 *   "fnloom is running." and its address answers; it failed if it exits first or isn't up within `startTimeout`.
 * - **Already running:** when the data folder's `admin.json` names a hub that answers (one started from a terminal,
 *   or by another copy of the app), the app uses that one instead of starting a second hub on the same data, and
 *   leaves it running when it quits.
 * - **Stop:** asks the hub to stop over the IPC channel (`stop`), which stops its systems and exits; after
 *   `stopGrace` it ends the whole process tree. If the app itself goes away, the channel closes and the hub stops on
 *   its own (`scripts/run-stack.ts`), so no hub is left behind without the app.
 * - **In the background:** while the background service runs the hub (`background.ts`), a start only waits for it to
 *   answer on its port and a stop only lets go of it; the service itself starts and stops it.
 * - **Sign-in:** `admin.json` in the data folder holds the account `fnloom start` made; the app signs in with it.
 */
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { hubArgs, hubEnv } from './hub-command.ts';
import { pickPort } from './ports.ts';
import { eachLine } from './proc.ts';

/** The account `fnloom start` keeps in `<data>/admin.json`. */
export const AdminFile = z.object({ url: z.string(), email: z.string(), password: z.string() });
export type AdminFile = z.infer<typeof AdminFile>;

/** The line `fnloom start` prints once everything is up. */
export const READY_LINE = 'fnloom is running.';

/** What the local hub is doing. */
export type LocalHubState =
  | { readonly status: 'stopped' }
  | { readonly status: 'starting'; readonly port: number }
  | { readonly status: 'running'; readonly url: string; readonly port: number; readonly external: boolean; readonly background?: boolean }
  | { readonly status: 'stopping' }
  | { readonly status: 'failed'; readonly problem: string };

/** How to run the CLI: the Node.js executable, the CLI's entry script, and folders to put first on PATH. */
export interface Runtime {
  readonly node: string;
  readonly cli: string;
  /** Put first on PATH for the hub, so `npm` (installing a heavy system) is the runtime's own. */
  readonly path: readonly string[];
}

export interface LocalHubOptions {
  /** The runtime to start the hub with, asked at each start (a hub update installs a newer one while the app runs). */
  readonly runtime: () => Runtime;
  /** The hub's data folder. */
  readonly data: () => string;
  /** The folder the fs system serves (made if missing). */
  readonly root: () => string;
  /** Whether phones and other computers on this network may reach it; false keeps it to this computer. */
  readonly network: () => boolean;
  /** The port used last, if any. */
  readonly lastPort: () => number | undefined;
  /** Told the port a start chose, to keep it. */
  readonly keepPort: (port: number) => void;
  readonly spawn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  /** Whether a hub answers at an address. */
  readonly answers: (url: string) => Promise<boolean>;
  /** End a process and everything it started, at once. */
  readonly killTree: (pid: number) => void;
  /** Make a folder (and its parents). */
  readonly makeFolder: (path: string) => void;
  /** Each line the hub prints. */
  readonly log?: (line: string, stream: 'out' | 'err') => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly pickPort?: (preferred: number | undefined) => Promise<number>;
  readonly startTimeout?: number;
  readonly stopGrace?: number;
  readonly platform?: NodeJS.Platform;
  /**
   * Set while the background service runs the hub (`background.ts`): its port. A start then only waits for that hub
   * to answer (checking every `pollEvery` ms), and a stop only lets go of it; the service starts and stops it.
   */
  readonly background?: () => { readonly port: number } | undefined;
  readonly pollEvery?: number;
}

/** How long the app waits for "fnloom is running." before giving up, in ms. */
const START_TIMEOUT = 360_000;

/** The last lines the hub printed, kept for the "couldn't start" message. */
const KEPT_LINES = 60;

export class LocalHub {
  readonly #o: LocalHubOptions;
  #state: LocalHubState = { status: 'stopped' };
  #child: ChildProcess | undefined;
  #exited: Promise<void> | undefined;
  #starting: Promise<LocalHubState> | undefined;
  /** Set by a stop that came before the hub process was started. */
  #cancelled = false;
  readonly #lines: string[] = [];
  readonly #listeners = new Set<(state: LocalHubState) => void>();

  constructor(options: LocalHubOptions) {
    this.#o = options;
  }

  get state(): LocalHubState { return this.#state; }

  /** The hub's last lines of output. */
  get recent(): readonly string[] { return this.#lines; }

  onState(listener: (state: LocalHubState) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** The sign-in `fnloom start` saved in the data folder, if it reads. */
  credentials(): AdminFile | undefined {
    return readAdmin(this.#o.data());
  }

  /** Start the hub, or use the one already running on the same data; resolves with how it went. */
  start(): Promise<LocalHubState> {
    if (this.#state.status === 'running') { return Promise.resolve(this.#state); }
    if (this.#starting !== undefined) { return this.#starting; }
    this.#starting = this.#start().finally(() => { this.#starting = undefined; });
    return this.#starting;
  }

  async #start(): Promise<LocalHubState> {
    this.#cancelled = false;
    if (this.#exited !== undefined) { await this.#exited; }
    const data = this.#o.data();
    const background = this.#o.background?.();
    if (background !== undefined) { return this.#waitForBackground(background.port); }
    const saved = readAdmin(data);
    if (saved !== undefined && await this.#o.answers(saved.url)) {
      const port = Number(new URL(saved.url).port);
      return this.#set({ status: 'running', url: saved.url, port, external: true });
    }
    const port = await (this.#o.pickPort ?? ((preferred) => pickPort(preferred)))(this.#o.lastPort());
    // stopped (or the app quit) before anything was started
    if (this.#wasCancelled()) { return this.#set({ status: 'stopped' }); }
    this.#o.keepPort(port);
    const root = this.#o.root();
    this.#o.makeFolder(data);
    this.#o.makeFolder(root);
    this.#lines.length = 0;
    this.#set({ status: 'starting', port });

    const platform = this.#o.platform ?? process.platform;
    const runtime = this.#o.runtime();
    const env = hubEnv(this.#o.env ?? process.env, runtime.path, platform, this.#o.network());

    const child = this.#o.spawn(runtime.node, hubArgs({ cli: runtime.cli, port, data, root }), {
      cwd: root, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
      // its own process group on macOS and Linux, so ending it ends everything it started (`killTree`)
      detached: platform !== 'win32',
    });
    this.#child = child;
    const url = `http://127.0.0.1:${port}`;

    return new Promise<LocalHubState>((resolve) => {
      let printedReady = false;
      let settled = false;
      const settle = (state: LocalHubState): void => {
        if (settled) { return; }
        settled = true;
        clearTimeout(timer);
        resolve(this.#set(state));
      };
      // whole lines (`proc.ts`): one split across chunks still says it is running
      const onLine = (stream: 'out' | 'err') => (line: string): void => {
        this.#lines.push(line);
        if (this.#lines.length > KEPT_LINES) { this.#lines.shift(); }
        this.#o.log?.(line, stream);
        if (!printedReady && line.includes(READY_LINE)) {
          printedReady = true;
          void this.#o.answers(url).then((ok) => {
            settle(ok ? { status: 'running', url, port, external: false } : { status: 'failed', problem: `The hub said it started, but ${url} doesn't answer.` });
          });
        }
      };
      eachLine(child.stdout, onLine('out'));
      eachLine(child.stderr, onLine('err'));
      let done: () => void = () => undefined;
      this.#exited = new Promise<void>((resolveExit) => { done = resolveExit; });
      const gone = (): void => {
        if (this.#child === child) { this.#child = undefined; this.#exited = undefined; }
        done();
      };
      // the process couldn't be started at all (no exit follows), or its IPC channel failed (the exit handler says so)
      child.on('error', (error) => {
        if (child.pid === undefined || child.exitCode !== null) { gone(); }
        settle({ status: 'failed', problem: `The hub couldn't start: ${error.message}` });
      });
      child.once('exit', (code) => {
        gone();
        if (!settled) {
          settle(this.#state.status === 'stopping' ? { status: 'stopped' } : { status: 'failed', problem: `The hub stopped while starting (exit code ${String(code)}).${this.#tail()}` });
        } else if (this.#state.status === 'running' || this.#state.status === 'stopping') {
          this.#set(this.#state.status === 'stopping' ? { status: 'stopped' } : { status: 'failed', problem: `The hub stopped (exit code ${String(code)}).${this.#tail()}` });
        }
      });
      const timer = setTimeout(() => {
        settle({ status: 'failed', problem: `The hub didn't start within ${Math.round((this.#o.startTimeout ?? START_TIMEOUT) / 1000)} seconds.${this.#tail()}` });
        void this.stop();
      }, this.#o.startTimeout ?? START_TIMEOUT);
    });
  }

  /** The background service runs the hub: wait for it to answer on its port, never starting one here. */
  async #waitForBackground(port: number): Promise<LocalHubState> {
    const url = `http://127.0.0.1:${port}`;
    this.#lines.length = 0;
    this.#set({ status: 'starting', port });
    const timeout = this.#o.startTimeout ?? START_TIMEOUT;
    const every = this.#o.pollEvery ?? 1_000;
    for (let waited = 0; ; waited += every) {
      if (this.#wasCancelled()) { return this.#set({ status: 'stopped' }); }
      // ours: the data folder's admin.json names this port (another hub may answer on it: never take that one)
      const saved = readAdmin(this.#o.data());
      const ours = saved !== undefined && hubPort(saved.url) === port;
      if (ours && await this.#o.answers(url)) { return this.#set({ status: 'running', url, port, external: true, background: true }); }
      if (waited >= timeout) {
        return this.#set({ status: 'failed', problem: `The hub running in the background didn't answer on port ${port} within ${Math.round(timeout / 1000)} seconds. Its log has the details.` });
      }
      await new Promise((done) => { setTimeout(done, every); });
    }
  }

  /** Whether a stop came while the start was waiting (it changes while `#start` awaits). */
  #wasCancelled(): boolean { return this.#cancelled; }

  /** The last few lines, for a problem message. */
  #tail(): string {
    const last = this.#lines.slice(-6);
    return last.length === 0 ? '' : `\n\n${last.join('\n')}`;
  }

  /**
   * Stop the hub this app started (one it found running stays running). Resolves once it has exited.
   */
  async stop(): Promise<void> {
    if (this.#starting !== undefined && this.#child === undefined) {
      // still choosing a port: it won't start the hub after all
      this.#cancelled = true;
      await this.#starting.catch(() => undefined);
    }
    const child = this.#child;
    if (child === undefined) {
      if (this.#state.status === 'running' && this.#state.external) { this.#set({ status: 'stopped' }); }
      return;
    }
    const exited = this.#exited ?? Promise.resolve();
    if (this.#state.status !== 'failed') { this.#set({ status: 'stopping' }); }
    try {
      if (child.connected) { child.send({ type: 'fnloom.stop' }); } else { this.#force(child); }
    } catch {
      this.#force(child);
    }
    const timer = setTimeout(() => { this.#force(child); }, this.#o.stopGrace ?? 20_000);
    await exited;
    clearTimeout(timer);
    if (this.#state.status === 'stopping' || this.#state.status === 'failed') { this.#set({ status: 'stopped' }); }
  }

  #force(child: ChildProcess): void {
    if (child.pid !== undefined && child.exitCode === null) { this.#o.killTree(child.pid); }
  }

  /** The process id of the hub this app started, while it runs. */
  get pid(): number | undefined { return this.#child?.pid; }

  /** Whether this app has a hub process running or about to (so quitting has to stop it first). */
  get active(): boolean { return this.#child !== undefined || this.#starting !== undefined; }

  #set(state: LocalHubState): LocalHubState {
    this.#state = state;
    for (const listener of this.#listeners) { listener(state); }
    return state;
  }
}

/** The port in a hub's address, if it has one. */
function hubPort(url: string): number | undefined {
  try { const port = Number(new URL(url).port); return port > 0 ? port : undefined; } catch { return undefined; }
}

/** The account saved in a data folder, if it reads. */
export function readAdmin(data: string): AdminFile | undefined {
  try {
    const parsed = AdminFile.safeParse(JSON.parse(readFileSync(join(data, 'admin.json'), 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
