/**
 * `harness system run <name | folder | zip> --hub <url> [--instance <name>] [--token <pairing token> | --token -] [--data <dir>]`:
 * run a system on this machine, connected to a hub somewhere else (an fnloom hub on a server, say). `harness start`
 * always runs a hub of its own, and `harness system install` asks a hub to run the system beside itself; this runs it
 * here, the way the hub's supervisor runs an installed system (`ProcessSupervisor#command`: Node under the tsx loader,
 * told its hub, name, instance and folders through `SYSTEM_ENV`), with the hub given as `--hub`.
 *
 * The system is found the way `system install` finds it: the bare name of a premade system this harness carries (its
 * folder, or its package zip), a system folder, or a package zip. A zip is unpacked once into the instance's folder
 * (`versions/<version>-<hash>`, so a zip rebuilt at the same version is a new copy) with the npm packages its bundle
 * left out (`server.external`) installed beside it, by the hub's own installer; a later run of the same zip reuses that
 * copy. The copy before it is kept (another run may still be using it); older ones are removed.
 *
 * Its folders are `<FNLOOM_DATA or ~/.fnloom>/remote/<hub>/<system>/<instance>/` (or `--data <dir>`), with `state/`
 * (its paired key: a restart reconnects without pairing again), `data/` and `cache/`. It pairs with the one-time token
 * from `--token`, `--token -` (stdin) or `FNLOOM_PAIRING_TOKEN`; without one it shows its pairing code (a QR code on a
 * terminal) for an admin to approve on the hub. It runs in the foreground: Ctrl+C, SIGTERM and SIGHUP stop it (ended
 * outright if it hasn't stopped after a grace period, or at a second signal), and it is started again when it exits
 * with the restart code (`RESTART_CODE`), with a growing wait and a cap on restarts in a short time. It needs no
 * terminal, so a container can run it unattended.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { InstanceName, MAIN_INSTANCE } from '@fnloom/core';
import { packageHome, type SystemPackage } from '@fnloom/hub/installer';
import { readPackage, sha256, unzip } from '@fnloom/hub/package';
import { KEY_FILE, RESTART_CODE, SYSTEM_ENV, linkUrl } from '@fnloom/sdk/server';
import { NETWORK_ALLOW_VAR } from '@fnloom/sdk/server/socket-guard';
import { z } from 'zod';
import { command, type CliIo } from '../command.ts';
import { dataFolder } from '../local.ts';
import type { RunCommand, RunningChild } from '../machine.ts';
import { MAX_ZIP, bundledSystem } from './available.ts';

/**
 * The `tsx` ESM loader, by absolute URL, as the supervisor runs systems under it: a system folder's `server/main.ts`
 * runs as TypeScript, and a package's built server runs as it is.
 */
export function tsxLoader(): string {
  return pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
}

/** One part of a folder name: letters, digits, dots and dashes only (anything else a dash), no leading or trailing dot. */
function namePart(text: string): string {
  return text.replace(/[^A-Za-z0-9.-]/g, '-').replace(/\.{2,}/g, '.').replace(/^\.+|\.+$/g, '');
}

/** The longest hub folder name; a longer one is cut and keeps its hash. */
const HUB_FOLDER_MAX = 80;

/**
 * The folder name of a hub, from the link URL the system connects to (`linkUrl(--hub)`), so two addresses for the same
 * link share a folder (and so a paired key) and two different links never do: `https-demo.fnloom.com`,
 * `http-127.0.0.1-4300`. The scheme is in it (`http` for ws, `https` for wss: a plain and a TLS hub on one host differ),
 * and so is a link path other than `/link` (a hub behind a path prefix, given as `wss://host/prefix/link`), with a
 * short hash of the whole link added, since a path's slashes can't be kept as they are. An http(s) address's own path
 * is not part of the link (`https://host/anything` connects to `wss://host/link`), so it isn't part of the name either.
 * The name is one folder: no separators and no `..`, safe on Windows (no `:`, no trailing dot).
 */
export function hubFolder(link: string): string {
  const url = new URL(link);
  const scheme = url.protocol === 'wss:' ? 'https' : 'http';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const path = url.pathname === '/link' ? '' : url.pathname;
  const parts = [scheme, host, url.port, ...path.split('/')].map(namePart).filter((part) => part !== '');
  const name = parts.join('-');
  const hash = createHash('sha256').update(url.toString()).digest('hex').slice(0, 8);
  if (path === '' && name.length <= HUB_FOLDER_MAX) { return name; }
  return `${name.slice(0, HUB_FOLDER_MAX - 9)}-${hash}`;
}

/** The instance's folders: its root, and in it `state`, `data`, `cache` and the unpacked package versions. */
export interface RunFolders {
  readonly root: string;
  readonly state: string;
  readonly data: string;
  readonly cache: string;
  readonly versions: string;
}

/** The folders of an instance in `root`. */
export function runFolders(root: string): RunFolders {
  return { root, state: join(root, 'state'), data: join(root, 'data'), cache: join(root, 'cache'), versions: join(root, 'versions') };
}

/**
 * Variables the system never gets from this process's environment: the ones that say which system it is and where its
 * hub and folders are (set for it here), the socket guard's allowlist (not used here), and this CLI's own hub sign-in.
 */
const NOT_PASSED: ReadonlySet<string> = new Set([...Object.values(SYSTEM_ENV), NETWORK_ALLOW_VAR, 'FNLOOM_TOKEN', 'FNLOOM_ADMIN_EMAIL', 'FNLOOM_ADMIN_PASSWORD']);

/**
 * The system's environment: this process's (the person runs it on their own machine, so its settings, `PATH`, home
 * and proxy reach it), less `NOT_PASSED`, then the system's identity, hub and folders as the supervisor names them.
 */
export function runEnv(
  base: Readonly<Record<string, string | undefined>>,
  run: { readonly hub: string; readonly name: string; readonly instance: string; readonly folders: RunFolders; readonly token?: string | undefined },
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !NOT_PASSED.has(name)) { kept[name] = value; }
  }
  return {
    ...kept,
    [SYSTEM_ENV.hub]: run.hub, [SYSTEM_ENV.name]: run.name, [SYSTEM_ENV.instance]: run.instance,
    [SYSTEM_ENV.state]: run.folders.state, [SYSTEM_ENV.data]: run.folders.data, [SYSTEM_ENV.cache]: run.folders.cache,
    // restarting (an upgrade, a config change that needs it) exits with the restart code, and `runSystem` starts it again
    [SYSTEM_ENV.supervised]: 'true', [SYSTEM_ENV.restartCode]: String(RESTART_CODE),
    ...(run.token === undefined || run.token === '' ? {} : { [SYSTEM_ENV.pairingToken]: run.token }),
  };
}

/**
 * How the system's process starts: Node on its server entry under the tsx loader, as the supervisor starts it, but
 * without the network guard the supervisor preloads. The guard holds a system's sockets to an allowlist proxy that
 * enforces its `grants.network` and to its hub (`FNLOOM_NETWORK_ALLOW`; with that unset it lets nothing through, not
 * even the hub). It is the hub's sandbox for code the hub chose to run on its own machine, with the supervisor beside
 * it keeping the proxy and reporting each refused host to the hub. A system someone starts by hand on their own
 * computer is theirs: it runs with their account and their reach, as anything else they start there does, and the hub
 * it connects to still decides what it may do on the hub (pairing, review, grants on its fns). Holding it to a proxy
 * here would need the grants from the hub before it has even paired, and would report refusals nobody here reads.
 */
export function launchCommand(pkg: SystemPackage, env: Readonly<Record<string, string>>, loader: string = tsxLoader()): RunCommand {
  return { run: process.execPath, args: ['--import', loader, pkg.entry], cwd: pkg.dir, env };
}

/** How `runSystem` stops and restarts the system. */
export interface RunPolicy {
  /** How long a stopped system has to exit before it is ended outright. */
  readonly grace: number;
  /** The window restarts are counted in. */
  readonly window: number;
  /** The most restarts in `window`; one more stops the run. */
  readonly maxRestarts: number;
  /** The first wait before a restart that follows another in the window; it doubles, up to `maxWait`. */
  readonly backoff: number;
  readonly maxWait: number;
  readonly clock: () => number;
}

/** The defaults: 10 s to stop; up to 10 restarts in 10 minutes, the first at once, then 1 s, 2 s, … up to 30 s apart. */
export const RUN_POLICY: RunPolicy = { grace: 10_000, window: 600_000, maxRestarts: 10, backoff: 1_000, maxWait: 30_000, clock: () => Date.now() };

/** The wait before a restart, given how many restarts (this one included) fell in the window: none for the first. */
export function restartWait(restarts: number, policy: Pick<RunPolicy, 'backoff' | 'maxWait'> = RUN_POLICY): number {
  return restarts <= 1 ? 0 : Math.min(policy.maxWait, policy.backoff * 2 ** (restarts - 2));
}

/**
 * Run the system until it stops: start it (`next` gives each start's command), pass stop signals on, and start it
 * again when it exits with the restart code. A stop is passed on once; if it hasn't exited `grace` later, or a second
 * signal comes, it is ended outright. Restarts wait longer each time within `window`, and more than `maxRestarts` of
 * them there ends the run. Resolves with its exit code (0 once a stop was passed on).
 */
export async function runSystem(
  io: Pick<CliIo, 'out' | 'machine'>, next: () => Promise<RunCommand>, label: string, policy: RunPolicy = RUN_POLICY,
): Promise<number> {
  // set from the signal handler, so in an object (a plain `let` reads as never changing across the await)
  const run: { child?: { process: RunningChild; done: boolean }; stopping: boolean; wake?: (() => void) | undefined; cancels: Array<() => void> } = { stopping: false, cancels: [] };
  const unhook = io.machine.onStop((signal) => {
    const child = run.child;
    if (run.stopping) {
      // a second signal: don't wait any longer
      if (child !== undefined && !child.done) { child.process.kill(); }
      return;
    }
    run.stopping = true;
    // waiting to restart: stop waiting
    run.wake?.();
    if (child === undefined || child.done) { return; }
    child.process.stop(signal);
    run.cancels.push(io.machine.later(policy.grace, () => {
      if (!child.done) {
        io.out.warn(`${label} has not stopped after ${String(Math.round(policy.grace / 1000))} s: ending it`);
        child.process.kill();
      }
    }));
  });
  const restarts: number[] = [];
  // read through a function: the handler sets it while this waits, which narrowing on the field can't see
  const stopped = () => run.stopping;
  try {
    for (;;) {
      const command = await next();
      if (stopped()) { return 0; }
      const child = { process: io.machine.launch(command), done: false };
      run.child = child;
      const code = await child.process.exited;
      child.done = true;
      if (stopped()) { return 0; }
      if (code === RESTART_CODE) {
        const now = policy.clock();
        restarts.push(now);
        while (restarts.length > 0 && (restarts[0] ?? now) <= now - policy.window) { restarts.shift(); }
        if (restarts.length > policy.maxRestarts) {
          io.out.warn(`${label} asked to restart ${String(restarts.length)} times in ${String(Math.round(policy.window / 60_000))} minutes: not starting it again`);
          return 1;
        }
        const wait = restartWait(restarts.length, policy);
        io.out.line(wait === 0 ? `${label} asked to restart: starting it again` : `${label} asked to restart: starting it again in ${String(wait / 1000)} s`);
        if (wait > 0) {
          await new Promise<void>((woken) => {
            const cancel = io.machine.later(wait, woken);
            run.wake = () => { cancel(); woken(); };
          });
          run.wake = undefined;
        }
        continue;
      }
      if (code !== 0) { io.out.warn(`${label} stopped with exit code ${String(code)}`); }
      return code < 0 ? 1 : code;
    }
  } finally {
    unhook();
    for (const cancel of run.cancels) { cancel(); }
  }
}

/** The marker a fully unpacked copy has (holding its zip's hash), so a run stopped mid-unpack unpacks again next time. */
const UNPACKED = '.unpacked';

/** How many unpacked copies are kept besides the one starting: the one before it, which another run may still use. */
const KEEP_OTHERS = 1;

/**
 * A package zip's system, unpacked into `versions/<version>-<hash>` of the instance's folder: the copy there when this
 * very zip was unpacked before (its marker holds the zip's hash), else a new one with its npm externals. Then the
 * copies older than the newest other one are removed; one that can't be removed (in use, a file locked on Windows) is
 * left for next time.
 */
async function unpacked(io: Pick<CliIo, 'out' | 'files' | 'machine'>, bytes: Uint8Array, version: string, folders: RunFolders): Promise<SystemPackage> {
  const hash = sha256(bytes);
  const folder = `${namePart(version) || 'version'}-${hash.slice(0, 12)}`;
  const dir = join(folders.versions, folder);
  const marker = join(dir, UNPACKED);
  const done = (await io.files.stat(marker))?.kind === 'file' && (await io.files.readText(marker)).trim() === hash;
  if (done) { return io.machine.describe(dir); }
  await io.files.remove(dir);
  io.out.line(`unpacking version ${version} into ${dir} and installing the npm packages it needs (this can take a minute)`);
  const pkg = await io.machine.unpack(bytes, dir);
  await io.files.write(marker, `${hash}\n`);
  // the other finished copies, newest first
  const others: Array<{ dir: string; modified: number }> = [];
  for (const path of await io.files.walk(folders.versions, ['node_modules'])) {
    const parts = path.slice(folders.versions.length + 1).split(sep);
    if (parts.length !== 2 || parts[1] !== UNPACKED || parts[0] === folder) { continue; }
    const stat = await io.files.stat(path);
    others.push({ dir: join(folders.versions, parts[0] ?? ''), modified: stat?.modified ?? 0 });
  }
  others.sort((a, b) => b.modified - a.modified);
  for (const old of others.slice(KEEP_OTHERS)) {
    await io.files.remove(old.dir).catch(() => undefined);
  }
  return pkg;
}

/** What the admin does next, said once the system is about to start. */
export function nextSteps(how: 'paired' | 'token' | 'code'): string {
  if (how === 'paired') { return 'It has paired with this hub before, so it reconnects with its key.'; }
  const live = 'an admin reviews what it adds and puts it live under Admin › Systems.';
  return how === 'token'
    ? `It pairs with the token. Then, on the hub, ${live}`
    : `It shows a pairing code below (a QR code too, on a terminal). On the hub, an admin approves the pairing with that code; then ${live}`;
}

/** A token as given: an empty one is none. */
function tokenOf(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value.trim();
}

export const systemRunCommand = command({
  path: ['system', 'run'],
  summary: 'Run a system on this machine, connected to a hub elsewhere: a premade name, a folder or a package zip. Stays in the foreground.',
  usage: '<name | folder | zip> --hub <url> [--instance <name>] [--token <pairing token> | --token -] [--data <dir>]',
  token: { flag: '--token', env: SYSTEM_ENV.pairingToken, stdin: true },
  args: z.object({
    positionals: z.tuple([z.string().min(1)]),
    values: z.object({
      hub: z.string().min(1, 'the hub to connect to: --hub https://your-hub'),
      instance: InstanceName.optional(),
      token: z.string().optional(),
      data: z.string().optional(),
    }),
  }),
  async run({ positionals: [target], values }, io) {
    let link: string;
    try {
      link = linkUrl(values.hub);
    } catch {
      io.out.warn(`--hub ${values.hub} is not a hub address: give it as https://your-hub (or http:// for one on this network)`);
      return 1;
    }
    const given = resolve(io.cwd, target);
    const stat = await io.files.stat(given);
    // a bare name that is no file or folder here, but names a premade system: that system's folder or package zip
    const premade = stat === undefined ? await bundledSystem(io, target) : undefined;
    const path = premade ?? given;
    const found = premade === undefined ? stat : await io.files.stat(path);
    const isZip = found?.kind === 'file' && path.toLowerCase().endsWith('.zip');
    if (!isZip && found?.kind !== 'folder') {
      io.out.warn(`${target} is not a premade system (harness system available lists them), a system folder or a package zip`);
      return 1;
    }
    const instance = values.instance ?? MAIN_INSTANCE;
    // a folder runs in place; a zip says what it is from its system.json, and is unpacked once its folders are known
    const source = isZip ? { zip: await io.files.read(path) } : { pkg: await io.machine.describe(path) };
    const manifest = 'pkg' in source ? source.pkg.manifest : readPackage(unzip(source.zip, MAX_ZIP)).manifest;
    const name = manifest.name;
    const root = values.data === undefined
      ? join(dataFolder(io.cwd, undefined, { FNLOOM_DATA: io.settings.FNLOOM_DATA }), 'remote', hubFolder(link), name, instance)
      : resolve(io.cwd, values.data);
    const folders = runFolders(root);
    await io.machine.makeFolders([folders.state, folders.data, folders.cache]);
    const pkg = 'pkg' in source ? source.pkg : await unpacked(io, source.zip, manifest.version, folders);
    const token = tokenOf(values.token) ?? tokenOf(io.env[SYSTEM_ENV.pairingToken]);
    const keyFile = join(folders.state, KEY_FILE);
    const hasKey = async () => (await io.files.stat(keyFile))?.kind === 'file';
    const paired = await hasKey();
    const label = instance === MAIN_INSTANCE ? name : `${name}@${instance}`;
    io.out.line(`running ${label} ${manifest.version} here, connected to ${link}`);
    io.out.line(`its folders: ${root} (state/ keeps its paired key, so a restart reconnects without pairing again)`);
    io.out.line(nextSteps(paired ? 'paired' : token === undefined ? 'code' : 'token'));
    io.out.line('Ctrl+C stops it.');
    // The token goes to the first start, and to later ones only while no key has been kept. A system with a key says
    // hello with it, and a hub that knows the key ignores the token; one that doesn't (the instance was removed there)
    // would try to redeem it, and a one-time token already used is refused, where pairing with a code would have
    // worked. So once it has paired during this run, its restarts go without the token.
    let starts = 0;
    const next = async (): Promise<RunCommand> => {
      const offer = token !== undefined && (starts === 0 || !await hasKey());
      starts += 1;
      const env = runEnv(io.env, { hub: link, name, instance, folders, token: offer ? token : undefined });
      // an unpacked zip runs with the home its npm installs had (the hub's installer gives them `packageHome`), as the
      // supervisor runs one: what a dependency kept under the home at install (puppeteer's Chrome) is found again
      return launchCommand(pkg, 'zip' in source ? { ...env, HOME: packageHome(pkg.dir) } : env);
    };
    return runSystem(io, next, label);
  },
});
