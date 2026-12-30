/**
 * Which runtime runs: the one an update installed in the data folder (`runtimes/current.json`), or the program's own.
 * One resolver for every launcher, so they all agree:
 *
 * - the `fnloom` command's bin (`packages/cli/bin/harness.mjs`) re-runs itself on an installed runtime that is newer;
 * - the desktop app and its background service (`packages/desktop/src/main/runtime.ts`) run the hub with it;
 * - `fnloom start` (`scripts/stack.ts`, through `runtimeLaunch` in `stage.ts`) starts its hub from it.
 *
 * An installed runtime is used only when `current.json` names a folder whose `.verified` note names the same manifest,
 * its `runtime.json` reads, its Node.js and CLI are there, and it is newer than the caller (`own`), or the same with
 * `orSame`. An older one never wins, and neither does any when either version can't be read: after `npm i -g fnloom@<newer>` or an
 * app update, the newer program runs, though a hub self-update staged an older runtime before.
 *
 * It also picks the data folder those launchers look in (`defaultDataFolder`: `~/.fnloom`, or an earlier `~/.harness`).
 *
 * It needs only Node's own modules and `@fnloom/core/version-order`, so the CLI's bin loads it before the CLI itself
 * and the desktop app bundles it (exported as `@fnloom/hub/runtime`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { compareVersions } from '@fnloom/core/version-order';

/** The fields of a runtime folder's `runtime.json` the resolver reads (`RuntimeDescriptor` in `@fnloom/core`). */
export interface RuntimeFields {
  readonly version: string;
  /** The Node.js binary (default: `node/node.exe` or `node/bin/node`; absent there, `fallbackNode`). */
  readonly node?: string | undefined;
  /** The node arguments that start the hub (`{root}` is the runtime folder). */
  readonly hub?: readonly string[] | undefined;
  /** The CLI script (default: `fnloom/packages/cli/bin/harness.mjs`). */
  readonly cli?: string | undefined;
  /** The built web app (default: `fnloom/packages/web/dist`, when it is there). */
  readonly web?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

/** Where a runtime's pieces are. */
export interface RuntimeParts {
  readonly node: string;
  /** Whether `node` is the runtime's own Node.js (not `fallbackNode`): its folder then goes first on PATH, for npm. */
  readonly ownNode: boolean;
  readonly cli: string;
  /** The node arguments that start its hub. */
  readonly hub: readonly string[];
  readonly web?: string;
  readonly env: Readonly<Record<string, string>>;
}

/** An installed runtime that is to run. */
export interface InstalledRuntime extends RuntimeParts {
  readonly version: string;
  /** Its folder. */
  readonly path: string;
}

/** How to look at files and the platform (tests give their own). */
export interface RuntimeLookup {
  readonly platform?: NodeJS.Platform;
  /** The Node.js to use when the runtime carries none and names none; unset, such a runtime isn't used. */
  readonly fallbackNode?: string;
  readonly read?: (path: string) => string;
  readonly exists?: (path: string) => boolean;
}

export interface InstalledRuntimeOptions extends RuntimeLookup {
  /**
   * The version of the program asking. An installed runtime is used only when it is newer (or the same, with `orSame`);
   * undefined (the program's version can't be read), none is: the program runs its own.
   */
  readonly own: string | undefined;
  /** Use an installed runtime of the same version as `own` too (it carries its own environment and web app). */
  readonly orSame?: boolean;
}

const readText = (path: string): string => readFileSync(path, 'utf8');

/** A field of a parsed JSON object, or undefined. */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && key in value ? Reflect.get(value, key) : undefined;
}

/** An optional string field; throws when it is there and isn't a string. */
function optionalText(value: unknown, key: string): string | undefined {
  const got = field(value, key);
  if (got === undefined) return undefined;
  if (typeof got !== 'string') throw new Error(`runtime.json: ${key} is not a string`);
  return got;
}

/** The fields of a parsed `runtime.json`; throws when they aren't what it holds. */
export function runtimeFields(value: unknown): RuntimeFields {
  const version = field(value, 'version');
  if (typeof version !== 'string' || version === '') throw new Error('runtime.json names no version');
  const hubGiven = field(value, 'hub');
  let hub: string[] | undefined;
  if (hubGiven !== undefined) {
    if (!Array.isArray(hubGiven)) throw new Error('runtime.json: hub is not a list of strings');
    hub = hubGiven.map((arg: unknown) => { if (typeof arg !== 'string') throw new Error('runtime.json: hub is not a list of strings'); return arg; });
  }
  const envGiven = field(value, 'env');
  let env: Record<string, string> | undefined;
  if (envGiven !== undefined) {
    if (typeof envGiven !== 'object' || envGiven === null) throw new Error('runtime.json: env is not a map of strings');
    env = {};
    for (const [name, text] of Object.entries(envGiven)) {
      if (typeof text !== 'string') throw new Error('runtime.json: env is not a map of strings');
      env[name] = text;
    }
  }
  return { version, node: optionalText(value, 'node'), cli: optionalText(value, 'cli'), web: optionalText(value, 'web'), hub, env };
}

/**
 * Where a runtime folder's pieces are, from its `runtime.json` fields (`{root}` in a path or hub argument is the folder;
 * relative paths are inside it). What it doesn't name is the desktop layout: `node/`, and the package in `fnloom/`.
 * Undefined when it carries no Node.js, names none, and no `fallbackNode` is given.
 */
export function runtimeParts(path: string, fields: RuntimeFields, lookup: RuntimeLookup = {}): RuntimeParts | undefined {
  const exists = lookup.exists ?? existsSync;
  const platform = lookup.platform ?? process.platform;
  const root = (text: string): string => text.replace(/\{root\}/g, path);
  const at = (text: string): string => resolve(path, root(text));
  const bundled = platform === 'win32' ? join(path, 'node', 'node.exe') : join(path, 'node', 'bin', 'node');
  const ownNode = fields.node !== undefined || exists(bundled);
  const node = fields.node !== undefined ? at(fields.node) : ownNode ? bundled : lookup.fallbackNode;
  if (node === undefined) return undefined;
  const pkg = join(path, 'fnloom');
  const builtWeb = join(pkg, 'packages', 'web', 'dist');
  const web = fields.web !== undefined ? at(fields.web) : exists(builtWeb) ? builtWeb : undefined;
  return {
    node, ownNode,
    cli: fields.cli !== undefined ? at(fields.cli) : join(pkg, 'packages', 'cli', 'bin', 'harness.mjs'),
    hub: fields.hub !== undefined ? fields.hub.map(root) : [join(pkg, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(pkg, 'packages', 'hub', 'src', 'main.ts')],
    env: fields.env ?? {},
    ...(web === undefined ? {} : { web }),
  };
}

/** Whether a runtime of version `installed` is to run instead of the program of version `own` (an unreadable version never is). */
export function newerRuntime(installed: string, own: string, orSame = false): boolean {
  try {
    const order = compareVersions(installed, own);
    return order > 0 || (orSame && order === 0);
  } catch {
    return false;
  }
}

/**
 * The runtime an update installed in a data folder, when it is to run: `runtimes/current.json` names it, its `.verified`
 * note names the same manifest, its `runtime.json` reads, its Node.js and CLI are there, and it is newer than `own`
 * (which must read: an unreadable `own` uses none). Undefined otherwise: the program runs its own.
 */
export function installedRuntime(data: string, options: InstalledRuntimeOptions): InstalledRuntime | undefined {
  if (options.own === undefined) return undefined;
  const read = options.read ?? readText;
  const exists = options.exists ?? existsSync;
  try {
    const current: unknown = JSON.parse(read(join(data, 'runtimes', 'current.json')));
    const path = field(current, 'path');
    if (typeof path !== 'string' || path === '') return undefined;
    const sha = field(current, 'manifestSha256');
    const verified: unknown = JSON.parse(read(join(path, '.verified')));
    if (typeof sha !== 'string' || field(verified, 'manifestSha256') !== sha) return undefined;
    const fields = runtimeFields(JSON.parse(read(join(path, 'runtime.json'))));
    if (!newerRuntime(fields.version, options.own, options.orSame)) return undefined;
    const parts = runtimeParts(path, fields, { ...options, exists });
    if (parts === undefined || !exists(parts.node) || !exists(parts.cli)) return undefined;
    return { ...parts, version: fields.version, path };
  } catch {
    return undefined;
  }
}

/** The version of the fnloom package a CLI script belongs to (`packages/cli/bin/harness.mjs` → the root `package.json`). */
export function cliVersion(cli: string, read: (path: string) => string = readText): string | undefined {
  try {
    const version = field(JSON.parse(read(join(dirname(cli), '..', '..', '..', 'package.json'))), 'version');
    return typeof version === 'string' && version !== '' ? version : undefined;
  } catch {
    return undefined;
  }
}

/** The usual data folder, and a note when an earlier `~/.harness` is there but not used. */
export interface DataFolderChoice {
  readonly path: string;
  /** Set when both `~/.fnloom` and `~/.harness` exist: the earlier folder, which stays where it is, unused. */
  readonly unusedEarlier?: string;
}

/**
 * The data folder when none is given: `~/.fnloom`, or `~/.harness` when only that one exists (the folder versions
 * before 0.8.0 made). When both exist, `~/.fnloom` is used and the choice says so.
 */
export function defaultDataFolder(home: string = homedir(), exists: (path: string) => boolean = existsSync): DataFolderChoice {
  const now = join(home, '.fnloom');
  const before = join(home, '.harness');
  if (!exists(before)) return { path: now };
  if (!exists(now)) return { path: before };
  return { path: now, unusedEarlier: before };
}
