/**
 * `fnloom worker`: run one worker process here and keep it running (started again when it replaces itself after its
 * share of tasks, or ends because a cancelled task wouldn't stop), until Ctrl+C or SIGTERM, which drain it: it finishes
 * what it runs (`FNLOOM_WORKER_DRAIN`), gives back the rest, and exits.
 *
 * - `--local`: a worker for the hub on this machine (`--data`, `--port`, as `fnloom start` was given), like the ones
 *   `fnloom start` keeps itself: it reaches the hub on its local channel with the data folder's token, and may read the
 *   content folder. Switched off under Admin › Workers, it ends.
 * - `--hub <url>`: a remote worker for a hub on another machine. The first time it joins with `--join <token>` (a
 *   token an admin made under Admin › Workers, or a pool token); a one-time token is spent, and the worker keeps a key
 *   in `--home` (default `~/.fnloom-worker`) that proves it from then on.
 *
 * The worker runs under Node's permission model when this Node runs TypeScript itself (22.18 and later): it reads
 * fnloom's own code and packages (and the content folder, or its home), writes only its home (a remote worker's key),
 * and starts no processes.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { grantedFolders, keepWorker, poolSwitch, ROOT, runComponent, stripsTypes, workerSandbox, type Child } from './stack.ts';

/** How `fnloom worker` was asked to run. */
export interface WorkerCommandOptions {
  readonly cwd: string;
  readonly local?: boolean | undefined;
  readonly hub?: string | undefined;
  readonly join?: string | undefined;
  readonly pool?: string | undefined;
  readonly labels?: string | undefined;
  readonly slots?: string | undefined;
  readonly data?: string | undefined;
  readonly port?: string | undefined;
  readonly home?: string | undefined;
  readonly ca?: string | undefined;
  readonly healthPort?: string | undefined;
  readonly id?: string | undefined;
  readonly out: { line(text: string): void; warn(text: string): void };
}

/** The environment a worker process is started with (nothing of this process's settings beyond its own). */
export function workerEnv(options: WorkerCommandOptions, environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const pick = (value: string | undefined, name: string): Record<string, string> => {
    const chosen = value ?? environment[name];
    return chosen === undefined || chosen === '' ? {} : { [name]: chosen };
  };
  const common = { ...pick(options.id, 'FNLOOM_WORKER_ID'), ...pick(options.slots, 'FNLOOM_WORKER_SLOTS'), FNLOOM_WORKER_PARENT: String(process.pid) };
  if (options.hub !== undefined) {
    return {
      ...common, FNLOOM_WORKER_HUB: options.hub, ...pick(options.join, 'FNLOOM_WORKER_JOIN'), ...pick(options.pool, 'FNLOOM_WORKER_POOL'),
      ...pick(options.labels, 'FNLOOM_WORKER_LABELS'), FNLOOM_WORKER_HOME: workerHome(options, environment), ...pick(options.ca, 'FNLOOM_WORKER_CA'),
      ...pick(options.healthPort, 'FNLOOM_WORKER_HEALTH_PORT'), ...pick(undefined, 'FNLOOM_WORKER_DRAIN'),
    };
  }
  const data = localData(options, environment);
  return {
    ...common, FNLOOM_DATA: data, FNLOOM_PORT: options.port ?? environment['FNLOOM_PORT'] ?? '4300',
    FNLOOM_WORKER_CONTENT: poolSwitch(data).contentDir ?? join(data, 'files', 'content'),
  };
}

/** A remote worker's home: `--home`, else `FNLOOM_WORKER_HOME`, else `~/.fnloom-worker`. */
function workerHome(options: WorkerCommandOptions, environment: NodeJS.ProcessEnv): string {
  return resolve(options.cwd, options.home ?? environment['FNLOOM_WORKER_HOME'] ?? join(homedir(), '.fnloom-worker'));
}

/** A local worker's data folder: `--data`, else `FNLOOM_DATA`, else `~/.fnloom`. */
function localData(options: WorkerCommandOptions, environment: NodeJS.ProcessEnv): string {
  return resolve(options.cwd, options.data ?? environment['FNLOOM_DATA'] ?? join(homedir(), '.fnloom'));
}

/** The Node flags a worker process runs with: the permission model's grants, when this Node can run it so. */
export function workerFlags(options: WorkerCommandOptions, environment: NodeJS.ProcessEnv = process.env): string[] {
  if (!stripsTypes() || (environment['FNLOOM_WORKER_SANDBOX'] ?? 'on') === 'off') return [];
  if (options.hub !== undefined) {
    const home = workerHome(options, environment);
    const ca = options.ca ?? environment['FNLOOM_WORKER_CA'];
    return workerSandbox(ROOT, ca === undefined ? [] : [resolve(options.cwd, ca)], [home]);
  }
  const data = localData(options, environment);
  return workerSandbox(ROOT, grantedFolders([join(data, 'workers'), poolSwitch(data).contentDir ?? join(data, 'files', 'content')]));
}

/** Run a worker here until Ctrl+C or SIGTERM; resolves with the exit code. */
export async function runWorkerCommand(options: WorkerCommandOptions): Promise<number> {
  const { out } = options;
  if (options.hub === undefined && options.local !== true) {
    out.warn('say where the hub is: --local for the hub on this machine, or --hub <url> for one on another machine');
    return 2;
  }
  const entry = join(ROOT, 'packages', 'hub', 'src', 'main.ts');
  const env = workerEnv(options);
  const flags = workerFlags(options);
  const data = options.hub === undefined ? env['FNLOOM_DATA'] ?? '' : '';
  const loader = flags.length === 0 ? ['--import', 'tsx/esm'] : [];
  const start = (): Child => runComponent('worker', [...flags, ...loader, entry, 'worker'], {
    cwd: ROOT, env, bare: true, output: (_name, line, stream) => { if (stream === 'err') out.warn(line); else out.line(line); },
  });
  out.line(options.hub === undefined ? `Working for the hub on this machine (data in ${data}).` : `Working for ${options.hub}${options.pool === undefined ? '' : ` in the ${options.pool} pool`}.`);
  const kept = keepWorker(start, {
    delay: 2_000, crashLog: join(options.hub === undefined ? data : env['FNLOOM_WORKER_HOME'] ?? options.cwd, 'logs', 'worker-crashes.log'), recent: () => [],
    ...(options.hub === undefined ? { allowed: () => poolSwitch(data).enabled } : {}),
  });
  await new Promise<void>((done) => {
    const stop = (): void => {
      // the worker drains itself on the same signal; this waits for it, then stops keeping it
      const child = kept.child();
      if (child !== undefined && process.platform !== 'win32') child.process.kill('SIGTERM');
      void (child?.exited ?? Promise.resolve(null)).then(async () => { await kept.stop(); done(); });
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return 0;
}
