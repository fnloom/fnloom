/**
 * `harness system run <name | folder | zip> --hub <url> [--instance <name>] [--token <pairing token> | --token -] [--data <dir>]`:
 * run a system on this machine, connected to a hub somewhere else (an fnloom hub on a server, say). `harness start`
 * always runs a hub of its own, and `harness system install` asks a hub to run the system beside itself; this runs it
 * here, the way the hub's supervisor runs an installed system (`ProcessSupervisor#command`: Node under the tsx loader,
 * told its hub, name, instance and folders through `SYSTEM_ENV`), with the hub given as `--hub`.
 *
 * The system is found the way `system install` finds it: the bare name of a premade system this harness carries (its
 * folder, or its package zip), a system folder, or a package zip. A zip is unpacked once into the instance's folder
 * (`versions/<version>`) with the npm packages its bundle left out (`server.external`) installed beside it, by the
 * hub's own installer; a later run of the same version reuses that copy, a new version unpacks again and drops the old.
 *
 * Its folders are `<FNLOOM_DATA or ~/.fnloom>/remote/<hub host>/<system>/<instance>/` (or `--data <dir>`), with
 * `state/` (its paired key: a restart reconnects without pairing again), `data/` and `cache/`. It pairs with the
 * one-time token from `--token`, `--token -` (stdin) or `FNLOOM_PAIRING_TOKEN`; without one it shows its pairing code
 * (a QR code on a terminal) for an admin to approve on the hub. It runs in the foreground: Ctrl+C or SIGTERM is passed
 * on to it, and it is started again when it exits with the restart code (`RESTART_CODE`), as the supervisor does. It
 * needs no terminal, so a container can run it unattended.
 */
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { InstanceName, MAIN_INSTANCE } from '@fnloom/core';
import type { SystemPackage } from '@fnloom/hub/installer';
import { readPackage, unzip } from '@fnloom/hub/package';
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

/** The folder name of a hub: its host, with its port when it has one (`demo.fnloom.com`, `127.0.0.1-4300`). */
export function hubFolder(hub: string): string {
  const url = new URL(hub);
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/[^A-Za-z0-9.-]/g, '-');
  return url.port === '' ? host : `${host}-${url.port}`;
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
    ...(run.token === undefined ? {} : { [SYSTEM_ENV.pairingToken]: run.token }),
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

/**
 * Run the system until it stops: start it, pass Ctrl+C and SIGTERM on, and start it again when it exits with the
 * restart code. Resolves with its exit code (0 once a stop was passed on).
 */
export async function runSystem(io: Pick<CliIo, 'out' | 'machine'>, command: RunCommand, label: string): Promise<number> {
  // set from the signal handler, so in an object (a plain `let` reads as never changing across the await)
  const run: { child?: RunningChild; stopping: boolean } = { stopping: false };
  const unhook = io.machine.onStop((signal) => {
    run.stopping = true;
    run.child?.stop(signal);
  });
  try {
    for (;;) {
      const child = io.machine.launch(command);
      run.child = child;
      const code = await child.exited;
      if (run.stopping) { return 0; }
      if (code === RESTART_CODE) { io.out.line(`${label} asked to restart: starting it again`); continue; }
      if (code !== 0) { io.out.warn(`${label} stopped with exit code ${String(code)}`); }
      return code < 0 ? 1 : code;
    }
  } finally {
    unhook();
  }
}

/** The marker a fully unpacked version has, so a run stopped mid-unpack unpacks again next time. */
const UNPACKED = '.unpacked';

/**
 * A package zip's system, unpacked into `versions/<version>` of the instance's folder: the copy there when that
 * version was unpacked before, else a new one (with its npm externals), the other versions removed.
 */
async function unpacked(io: Pick<CliIo, 'out' | 'files' | 'machine'>, bytes: Uint8Array, version: string, folders: RunFolders): Promise<SystemPackage> {
  const dir = join(folders.versions, version);
  if ((await io.files.stat(join(dir, UNPACKED)))?.kind === 'file') { return io.machine.describe(dir); }
  await io.files.remove(dir);
  io.out.line(`unpacking version ${version} into ${dir} and installing the npm packages it needs (this can take a minute)`);
  const pkg = await io.machine.unpack(bytes, dir);
  await io.files.write(join(dir, UNPACKED), `${version}\n`);
  const others = new Set((await io.files.walk(folders.versions, ['node_modules']))
    .map((path) => path.slice(folders.versions.length + 1).split(/[\\/]/)[0] ?? '')
    .filter((name) => name !== '' && name !== version));
  for (const other of others) { await io.files.remove(join(folders.versions, other)); }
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
      ? join(dataFolder(io.cwd, undefined, { FNLOOM_DATA: io.settings.FNLOOM_DATA }), 'remote', hubFolder(values.hub), name, instance)
      : resolve(io.cwd, values.data);
    const folders = runFolders(root);
    await io.machine.makeFolders([folders.state, folders.data, folders.cache]);
    const pkg = 'pkg' in source ? source.pkg : await unpacked(io, source.zip, manifest.version, folders);
    const token = values.token ?? (io.env[SYSTEM_ENV.pairingToken] === '' ? undefined : io.env[SYSTEM_ENV.pairingToken]);
    const paired = (await io.files.stat(join(folders.state, KEY_FILE)))?.kind === 'file';
    const label = instance === MAIN_INSTANCE ? name : `${name}@${instance}`;
    io.out.line(`running ${label} ${manifest.version} here, connected to ${link}`);
    io.out.line(`its folders: ${root} (state/ keeps its paired key, so a restart reconnects without pairing again)`);
    io.out.line(nextSteps(paired ? 'paired' : token === undefined ? 'code' : 'token'));
    io.out.line('Ctrl+C stops it.');
    const env = runEnv(io.env, { hub: link, name, instance, folders, token });
    return runSystem(io, launchCommand(pkg, env), label);
  },
});

