/**
 * The harness on this machine, as `harness start` runs it: where its data folder is, the admin account it made (kept
 * in `<data>/admin.json`, readable by its owner only, so `harness system install` and the other hub commands sign in
 * without being told how), the premade systems this copy of the harness carries (`systems/` beside the CLI, in the
 * repository and in the published package alike), and the script that starts the stack (`scripts/start.ts`).
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDataFolder as chooseDefaultDataFolder } from '@fnloom/hub/runtime';
import { z } from 'zod';

/** The repository (or the installed package): this file is at `packages/cli/src/local.ts` in both. */
export const FNLOOM_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * The command people type: the root `package.json`'s bin in the published package (`release.bin`, `fnloom`), else
 * `harness` (the repository's workspace bin).
 */
export const CLI_NAME: string = (() => {
  try {
    const parsed = z.object({ bin: z.record(z.string(), z.string()).optional() }).safeParse(JSON.parse(readFileSync(join(FNLOOM_ROOT, 'package.json'), 'utf8')));
    return (parsed.success ? Object.keys(parsed.data.bin ?? {})[0] : undefined) ?? 'harness';
  } catch {
    return 'harness';
  }
})();

/** The premade systems this copy of the harness carries. */
export const BUNDLED_SYSTEMS_DIR = join(FNLOOM_ROOT, 'systems');

/**
 * The heavy premade systems as package zips (`premade/<name>.zip`), in the published package only: `harness system
 * install <name>` installs one and the hub fetches the npm packages it left out into its own folder (`premade.ts`).
 */
export const PREMADE_DIR = join(FNLOOM_ROOT, 'premade');

/** Folders in `systems/` that are not systems to install: the template `harness system new` copies. */
export const NOT_INSTALLABLE = new Set(['template']);

/** The script `harness start` runs. */
export const START_SCRIPT = join(FNLOOM_ROOT, 'scripts', 'start.ts');

/** The script `harness worker` runs. */
export const WORKER_SCRIPT = join(FNLOOM_ROOT, 'scripts', 'worker.ts');

/** Where `harness start` keeps the admin account it made, inside the data folder. */
export const ADMIN_FILE = 'admin.json';

/** The admin account `harness start` made: the hub it is for (`http://127.0.0.1:<port>`) and its sign-in. */
export const AdminFile = z.object({ url: z.string(), email: z.email(), password: z.string().min(8) });
export type AdminFile = z.infer<typeof AdminFile>;

/**
 * The data folder: the option, else `FNLOOM_DATA`, else `~/.fnloom` (`~/.harness` when that one exists and `~/.fnloom`
 * doesn't: the folder versions before 0.8.0 made, kept so an existing hub keeps its data).
 */
export function dataFolder(cwd: string, option: string | undefined, environment: Readonly<Record<string, string | undefined>>, home: string = homedir()): string {
  const given = option ?? environment['FNLOOM_DATA'];
  return given === undefined || given === '' ? defaultDataFolder(home) : resolve(cwd, given);
}

/** `~/.fnloom`, or the `~/.harness` an earlier version made when only that one exists (the choice the bin and the desktop app make too). */
export function defaultDataFolder(home: string = homedir()): string {
  return chooseDefaultDataFolder(home).path;
}

/** When both `~/.fnloom` and an earlier version's `~/.harness` exist: a line saying which one is used (`~/.fnloom`). */
export function dataFolderNote(home: string = homedir()): string | undefined {
  const { path, unusedEarlier } = chooseDefaultDataFolder(home);
  return unusedEarlier === undefined ? undefined : `Using ${path}; ${unusedEarlier} from an earlier version is there too, and is not used (move what you need, or start with --data ${unusedEarlier}).`;
}

/** The admin account saved in a data folder, if there is one and it reads. */
export function readAdminFile(data: string): AdminFile | undefined {
  try {
    const parsed = AdminFile.safeParse(JSON.parse(readFileSync(join(data, ADMIN_FILE), 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Whether two hub addresses are the same hub on this machine (`localhost` and `127.0.0.1` alike, the same port). */
export function sameLocalHub(a: string, b: string): boolean {
  const key = (url: string): string | undefined => {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname === 'localhost' || parsed.hostname === '[::1]' ? '127.0.0.1' : parsed.hostname;
      return host === '127.0.0.1' ? `${host}:${parsed.port || (parsed.protocol === 'https:' ? '443' : '80')}` : undefined;
    } catch {
      return undefined;
    }
  };
  const left = key(a);
  return left !== undefined && left === key(b);
}

/** How `harness start` was asked to run. */
export interface StartOptions {
  readonly cwd: string;
  readonly port?: string | undefined;
  readonly data?: string | undefined;
  readonly root?: string | undefined;
  readonly systems?: string | undefined;
  readonly out: { line(text: string): void; warn(text: string): void };
}

/** How `harness worker` was asked to run. */
export interface WorkerOptions {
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

/** What `scripts/worker.ts` exports. */
export interface WorkerScript {
  runWorkerCommand(options: WorkerOptions): Promise<number>;
}

/** Whether a loaded module is the worker script. */
export function isWorkerScript(module: unknown): module is WorkerScript {
  return typeof module === 'object' && module !== null && 'runWorkerCommand' in module && typeof module.runWorkerCommand === 'function';
}

/** What `scripts/start.ts` exports. */
export interface StartScript {
  startHarness(options: StartOptions): Promise<number>;
}

/** Whether a loaded module is the start script (it is loaded by path, so nothing types it). */
export function isStartScript(module: unknown): module is StartScript {
  return typeof module === 'object' && module !== null && 'startHarness' in module && typeof module.startHarness === 'function';
}
