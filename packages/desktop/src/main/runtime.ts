/**
 * Where the pieces are. An installed app carries, in its resources folder (`process.resourcesPath`):
 *
 *   runtime/node/      the Node.js distribution the hub runs on (node, npm and npx), so nothing has to be installed
 *   runtime/fnloom/    the `fnloom` npm package with its dependencies installed for that Node.js
 *
 * In development (`npm run desktop:dev`) the hub runs from this repository (`packages/cli/bin/harness.mjs`) on the
 * Node.js on PATH (`FNLOOM_DESKTOP_NODE` names another, `FNLOOM_DESKTOP_CLI` another CLI).
 *
 * A newer runtime a hub update installed in the data folder runs instead (`resolveRuntime`, through the one resolver in
 * `@fnloom/hub/runtime`), and the data folder is chosen as the `fnloom` command chooses it.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { cliVersion, defaultDataFolder, installedRuntime, type DataFolderChoice } from '@fnloom/hub/runtime';
import type { Runtime } from './local-hub.ts';

export type { DataFolderChoice };

export interface RuntimeContext {
  readonly packaged: boolean;
  /** `process.resourcesPath` of the installed app. */
  readonly resources: string;
  /** The repository root (development). */
  readonly repository: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The hub's data folder: a runtime an update installed there (`runtimes/current.json`) is preferred. */
  readonly data?: string;
}

/** How the resolver reads files (tests give their own). */
export interface RuntimeFiles {
  readonly read?: (path: string) => string;
  readonly exists?: (path: string) => boolean;
}

/**
 * The runtime an update installed in the data folder (`runtimes/current.json`), when it is checked (its `.verified`
 * note names the same manifest), carries its Node.js, and is newer than `own` (the app's runtime, whose version is its
 * package's): its own Node.js and CLI. Hub updates need no app update, signed or not; an app update to a newer version
 * runs that version (`@fnloom/hub/runtime` decides, as the CLI and `fnloom start` do).
 */
export function stagedRuntime(data: string, own: Runtime, platform: NodeJS.Platform, files: RuntimeFiles = {}): Runtime | undefined {
  const found = installedRuntime(data, { own: cliVersion(own.cli, files.read), platform, ...files });
  if (found === undefined) return undefined;
  // npm and npx sit beside its node
  return { node: found.node, cli: found.cli, path: found.ownNode ? [dirname(found.node)] : [] };
}

/** The Node.js and CLI the app itself carries (in development, the repository's), whatever an update installed. */
export function appRuntime(context: RuntimeContext): Runtime {
  if (!context.packaged) {
    return {
      node: context.env['FNLOOM_DESKTOP_NODE'] ?? 'node',
      // FNLOOM_DESKTOP_CLI runs another checkout's CLI (a worktree without its own node_modules)
      cli: context.env['FNLOOM_DESKTOP_CLI'] ?? join(context.repository, 'packages', 'cli', 'bin', 'harness.mjs'),
      path: [],
    };
  }
  const nodeHome = join(context.resources, 'runtime', 'node');
  const windows = context.platform === 'win32';
  return {
    node: windows ? join(nodeHome, 'node.exe') : join(nodeHome, 'bin', 'node'),
    cli: join(context.resources, 'runtime', 'fnloom', 'packages', 'cli', 'bin', 'harness.mjs'),
    // npm and npx sit beside node.exe on Windows, in bin/ elsewhere
    path: [windows ? nodeHome : join(nodeHome, 'bin')],
  };
}

/**
 * The Node.js and CLI the local hub runs with: a newer runtime an update installed in the data folder, else the app's
 * own. Resolved again at each start, so a hub update made while the app runs is run by the next start.
 */
export function resolveRuntime(context: RuntimeContext): Runtime {
  const own = appRuntime(context);
  return (context.data === undefined ? undefined : stagedRuntime(context.data, own, context.platform)) ?? own;
}

/**
 * The hub's data folder: the one chosen in the app, else `FNLOOM_DATA`, else the usual `~/.fnloom` (`~/.harness` when only
 * that one exists: the folder versions before 0.8.0 made). When both exist, `~/.fnloom` is used and the choice says so.
 */
export function chooseDataFolder(chosen: string | undefined, env: Readonly<Record<string, string | undefined>>, home: string = homedir(), exists: (path: string) => boolean = existsSync): DataFolderChoice {
  const given = chosen ?? env['FNLOOM_DATA'];
  if (given !== undefined && given !== '') return { path: resolve(given) };
  return defaultDataFolder(home, exists);
}

/** The hub's data folder (`chooseDataFolder`'s path). */
export function dataFolder(chosen: string | undefined, env: Readonly<Record<string, string | undefined>>, home: string = homedir(), exists: (path: string) => boolean = existsSync): string {
  return chooseDataFolder(chosen, env, home, exists).path;
}

/** The line logged once at start when an earlier `~/.harness` is there and not used; undefined otherwise. */
export function dataFolderNote(choice: DataFolderChoice): string | undefined {
  return choice.unusedEarlier === undefined ? undefined : `data folder: using ${choice.path}; the earlier ${choice.unusedEarlier} is there too and is not used`;
}

/** The folder the fs system serves: the one chosen in the app, else `FNLOOM_DESKTOP_ROOT`, else `Documents/fnloom`. */
export function rootFolder(chosen: string | undefined, env: Readonly<Record<string, string | undefined>>, documents: string): string {
  const given = chosen ?? env['FNLOOM_DESKTOP_ROOT'];
  return given === undefined || given === '' ? join(documents, 'fnloom') : resolve(given);
}
