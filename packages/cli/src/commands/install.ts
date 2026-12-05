/**
 * `harness system install <zip|dir|npm-spec> [--config <file.json>] [--instance <name>] [--data <export.zip>]`:
 * install a system on a running hub, which pairs it, configures it and starts it beside itself. A zip is uploaded and
 * installed as a package (a fleet package takes `--instance`; `--data` restores a data export into the new
 * instance); a folder is installed in place; the bare name of a premade system this harness carries (`database`,
 * `schedule`: `harness system available` lists them) installs that system: its folder, or in the published package
 * its package zip for the heavy ones (the hub then installs the npm packages it left out into the system's own
 * folder). A premade system installed by name goes live, and brings the systems `premade.ts` says go with it
 * (database brings widgets). Anything else is an npm package (`name@version`; give a version, `database@latest`, for
 * an npm package named like a premade system). It then waits for the system to connect and says where it got to.
 *
 * `--store system|hub|external` says where a system that keeps its own store keeps it: with the system (the default),
 * on the hub, or in an external Postgres or SQL Server database (`--store-engine`, `--store-schema`, and the
 * connection URL from `--store-url-env <VAR>`, or `--store-url <url>`, which lands in shell history). For a system that
 * keeps no store, the hub refuses a place for one when it knows the contract already; otherwise the install says, once
 * the system connects, that `--store` was ignored.
 */
import { basename, resolve } from 'node:path';
import { ExternalEngine, InstanceName, Json, StorePlacementInput, StoreSchema, SystemName, instanceLabel, type InstallSource, type SystemStatus } from '@fnloom/core';
import { z } from 'zod';
import { HUB_OPTIONS, command, type CliIo } from '../command.ts';
import type { HubSession } from '../hub.ts';
import { bundledSystem } from './available.ts';
import { goLiveWhenPaired, liveApi } from '../live.ts';
import { CLI_NAME } from '../local.ts';
import { PREMADE } from '../premade.ts';

/** The mime type of the zips the CLI uploads. */
const ZIP = 'application/zip';

/** An npm spec split into its package and version (`@x/notes@1.2.0`, `notes`). */
export function npmSpec(spec: string): { package: string; version: string } {
  const at = spec.lastIndexOf('@');
  return at > 0 ? { package: spec.slice(0, at), version: spec.slice(at + 1) || 'latest' } : { package: spec, version: 'latest' };
}

/** Upload a file from disk to the hub. */
async function uploadFile(io: CliIo, hub: HubSession, path: string) {
  return hub.upload(await io.files.read(path), basename(path), ZIP);
}

/** Where an installed system (or one instance of it) is now, as the hub says. */
async function statusOf(hub: HubSession, system: SystemName, instance: InstanceName | undefined): Promise<SystemStatus | undefined> {
  if (instance === undefined) { return (await hub.api.call('system', { system }).catch(() => undefined))?.status; }
  return (await hub.api.call('instances', { system }).catch(() => [])).find((i) => i.instance === instance)?.status;
}

/** Whether the hub has a system installed (any status but removed). */
async function isInstalled(hub: HubSession, system: string): Promise<boolean> {
  const status = await hub.api.call('system', { system: SystemName.parse(system) }).then((view) => view.status, () => undefined);
  return status !== undefined && status !== 'removed';
}

/** Wait until a system (or one instance) is connected or needs config, or `wait` passes; says where it got to. */
export async function waitForSystem(io: CliIo, hub: HubSession, target: { system: SystemName; instance?: InstanceName | undefined }, wait: number): Promise<boolean> {
  const label = target.instance === undefined ? target.system : instanceLabel({ system: target.system, instance: target.instance });
  const deadline = Date.now() + wait;
  for (;;) {
    const status = await statusOf(hub, target.system, target.instance);
    if (status === 'connected') { io.out.line(`${label} is connected`); return true; }
    if (status === 'needs-config') { io.out.line(`${label} is connected and needs config: set it on the hub's system page`); return true; }
    if (Date.now() >= deadline) { io.out.warn(`${label} has not connected yet (${status ?? 'unknown'}); see its output on the hub's system page`); return false; }
    await io.sleep(500);
  }
}

/** The `--store` choices: with the system (the default), on the hub, or an external database. */
export const StoreFlag = z.enum(['system', 'hub', 'external']);

/** The `--store-*` options, as parsed. */
export interface StoreFlags {
  readonly store?: z.infer<typeof StoreFlag> | undefined;
  readonly 'store-engine'?: z.infer<typeof ExternalEngine> | undefined;
  readonly 'store-url'?: string | undefined;
  readonly 'store-url-env'?: string | undefined;
  readonly 'store-schema'?: string | undefined;
}

/** What reading the `--store-*` options gave: a placement (none when `--store` wasn't given), or why not. */
export type StoreFlagsRead = { readonly ok: true; readonly store?: StorePlacementInput; readonly warnings: readonly string[] } | { readonly ok: false; readonly problem: string };

/** What a `--store-url` on the command line is warned about. */
export const STORE_URL_HISTORY = '--store-url puts the database password in your shell history: prefer --store-url-env <VAR>, with the URL in that environment variable.';

/**
 * Read the `--store-*` options into the placement `installSystem` and `installPackage` take. `--store external` needs
 * an engine, a connection (`--store-url`, or `--store-url-env` naming the environment variable that holds it) and a
 * schema; the other placements take none of them. A URL typed on the command line works, with a warning.
 */
export function storePlacement(flags: StoreFlags, env: Readonly<Record<string, string | undefined>>): StoreFlagsRead {
  const externalOnly = flags['store-engine'] !== undefined || flags['store-url'] !== undefined || flags['store-url-env'] !== undefined || flags['store-schema'] !== undefined;
  if (flags.store === undefined) {
    return externalOnly ? { ok: false, problem: '--store-engine, --store-url, --store-url-env and --store-schema go with --store external' } : { ok: true, warnings: [] };
  }
  if (flags.store !== 'external') {
    return externalOnly ? { ok: false, problem: `--store ${flags.store} takes no --store-engine, --store-url or --store-schema: those are for --store external` } : { ok: true, store: { placement: flags.store }, warnings: [] };
  }
  const engine = flags['store-engine'];
  if (engine === undefined) { return { ok: false, problem: '--store external needs --store-engine postgres or --store-engine sqlserver' }; }
  if (flags['store-url'] !== undefined && flags['store-url-env'] !== undefined) { return { ok: false, problem: 'give the connection once: --store-url or --store-url-env, not both' }; }
  const variable = flags['store-url-env'];
  const connection = variable === undefined ? flags['store-url'] : env[variable];
  if (variable !== undefined && (connection === undefined || connection === '')) { return { ok: false, problem: `--store-url-env ${variable}: that environment variable is not set` }; }
  if (connection === undefined) { return { ok: false, problem: '--store external needs its connection: --store-url-env <VAR> (or --store-url <url>)' }; }
  const schema = StoreSchema.safeParse(flags['store-schema']);
  if (flags['store-schema'] === undefined) { return { ok: false, problem: '--store external needs --store-schema <schema>, the schema its tables go in' }; }
  if (!schema.success) { return { ok: false, problem: `--store-schema: ${schema.error.issues[0]?.message ?? 'not a schema name'}` }; }
  const store = StorePlacementInput.parse({ placement: 'external', engine, connection, schema: schema.data });
  return { ok: true, store, warnings: variable === undefined ? [STORE_URL_HISTORY] : [] };
}

/** One install: where from, and what goes with it. */
interface Install {
  /** A zip, a folder or an npm spec, resolved. */
  readonly path: string;
  readonly kind: 'zip' | 'folder' | 'npm';
  readonly config?: Json | undefined;
  readonly instance?: InstanceName | undefined;
  readonly data?: string | undefined;
  readonly autoStart: boolean;
  /** Where its store lives (`--store`), for a system that keeps one. */
  readonly store?: StorePlacementInput | undefined;
}

/** Install one system on the hub; says what it installed. */
async function installOne(io: CliIo, hub: HubSession, install: Install, spec: string): Promise<{ system: SystemName; instance?: InstanceName }> {
  const { config, instance, autoStart, store } = install;
  const placed = store === undefined ? {} : { store };
  if (install.kind === 'zip') {
    const zip = await uploadFile(io, hub, install.path);
    const data = install.data === undefined ? undefined : await uploadFile(io, hub, resolve(io.cwd, install.data));
    const ref = await hub.api.call('installPackage', {
      zip, autoStart, ...(instance === undefined ? {} : { instance }), ...(config === undefined ? {} : { config }), ...(data === undefined ? {} : { data }), ...placed,
    });
    io.out.line(`installed ${ref.system}@${ref.instance}`);
    return ref;
  }
  const source: InstallSource = install.kind === 'folder' ? { path: install.path } : npmSpec(spec);
  const installed = { system: (await hub.api.call('installSystem', { source, autoStart, ...(config === undefined ? {} : { config }), ...placed })).name };
  io.out.line(`installed ${installed.system}`);
  return installed;
}

/** What the hub knows of a system's store: it keeps one, it keeps none, or its contract hasn't reached the hub. */
async function storeOf(hub: HubSession, system: SystemName): Promise<'keeps' | 'none' | 'unknown'> {
  const view = await hub.api.call('system', { system }).catch(() => undefined);
  if (view === undefined || view.manifestHash === '') { return 'unknown'; }
  return view.store === undefined ? 'none' : 'keeps';
}

/** What `--store` is warned with for a system whose contract, once it arrived, keeps no store. */
export function storeIgnored(system: string): string {
  return `${system} keeps no store of its own; --store was ignored`;
}

/**
 * Once an installed system that was given `--store` is connected: when its contract keeps no store, say the flag did
 * nothing (a contract the hub knew before the install is refused by the hub instead). Waits up to `wait` for it.
 */
async function warnIfNoStore(io: CliIo, hub: HubSession, system: SystemName, wait: number): Promise<void> {
  const deadline = Date.now() + wait;
  for (;;) {
    const store = await storeOf(hub, system);
    if (store === 'none') { io.out.warn(storeIgnored(system)); return; }
    if (store === 'keeps' || Date.now() >= deadline) { return; }
    await io.sleep(500);
  }
}

/** Wait for a premade system to connect, then put it live; false when it didn't get there. */
async function connectAndGoLive(io: CliIo, hub: HubSession, installed: { system: SystemName; instance?: InstanceName | undefined }, wait: number): Promise<boolean> {
  if (!await waitForSystem(io, hub, installed, wait)) { return false; }
  // a premade system the admin just asked for by name goes live as they would put it (nothing switched off)
  // (it can say it is connected a moment before its contract reaches the hub, so this waits for that too)
  const unpaired = await goLiveWhenPaired(liveApi(hub.api), [installed.system], wait);
  if (unpaired.length > 0) { io.out.warn(`${installed.system} has not sent its contract yet, so it is not live: put it live under Admin > Systems once it does`); return false; }
  io.out.line(`${installed.system} is live`);
  return true;
}

export const installCommand = command({
  path: ['system', 'install'],
  summary: 'Install a package zip, a folder, a premade system by name or an npm package on a hub, which pairs, configures and starts it.',
  usage: '<zip | folder | premade-name | npm-spec> [--config <file.json>] [--instance <name>] [--data <export.zip>] [--no-start] [--wait <ms>] '
    + '[--store system|hub|external [--store-engine postgres|sqlserver --store-url-env <VAR> | --store-url <url> --store-schema <schema>]]',
  args: z.object({
    positionals: z.tuple([z.string().min(1)]),
    values: z.object({
      ...HUB_OPTIONS,
      config: z.string().optional(),
      instance: InstanceName.optional(),
      data: z.string().optional(),
      'no-start': z.boolean().default(false),
      wait: z.string().regex(/^\d+$/).optional(),
      // where the system keeps its own data, for one that keeps a store: with the system unless given
      store: StoreFlag.optional(),
      'store-engine': ExternalEngine.optional(),
      'store-url': z.string().min(1).optional(),
      'store-url-env': z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'an environment variable name').optional(),
      'store-schema': z.string().optional(),
    }),
  }),
  async run({ positionals: [target], values }, io) {
    const placement = storePlacement(values, io.env);
    if (!placement.ok) { io.out.warn(placement.problem); return 1; }
    for (const warning of placement.warnings) { io.out.warn(warning); }
    const given = resolve(io.cwd, target);
    const stat = await io.files.stat(given);
    // a bare name that is no file or folder here, but names a premade system: that system's folder or package zip
    const premade = stat === undefined ? await bundledSystem(io, target) : undefined;
    const path = premade ?? given;
    const found = premade === undefined ? stat : await io.files.stat(premade);
    const config = values.config === undefined ? undefined : Json.parse(JSON.parse(await io.files.readText(resolve(io.cwd, values.config))));
    const { instance } = values;
    const autoStart = !values['no-start'];
    const isZip = found?.kind === 'file' && path.toLowerCase().endsWith('.zip');
    // a premade package zip is the system itself, so --instance and --data go with it as with any package zip
    if (!isZip && (instance !== undefined || values.data !== undefined)) { io.out.warn('--instance and --data go with a package zip'); return 1; }
    const kind = isZip ? 'zip' : found?.kind === 'folder' ? 'folder' : 'npm';
    const hub = await io.hub(values);
    try {
      const wait = values.wait === undefined ? io.settings.FNLOOM_CLI_WAIT : Number(values.wait);
      const about = premade === undefined ? undefined : PREMADE[target];
      // one that `harness start` runs and the hub already has: a second copy would take over its link
      if (about?.start !== undefined && await isInstalled(hub, target)) {
        io.out.line(`${target} is already on this hub (${CLI_NAME} start runs it), so there is nothing to install`);
        return 0;
      }
      // what goes along with a premade system, when the hub doesn't have it yet (database brings widgets)
      const along: string[] = [];
      for (const name of about?.with ?? []) {
        if (!await isInstalled(hub, name)) { along.push(name); }
      }
      // the placement is the named system's; what goes along with it keeps its store with itself
      const installed = await installOne(io, hub, { path, kind, config, instance, data: values.data, autoStart, store: placement.store }, target);
      const companions: Array<{ system: SystemName }> = [];
      for (const name of along) {
        const where = await bundledSystem(io, name);
        if (where === undefined) { io.out.warn(`${name} goes with ${target}, but this copy of fnloom doesn't carry it`); continue; }
        companions.push(await installOne(io, hub, { path: where, kind: where.toLowerCase().endsWith('.zip') ? 'zip' : 'folder', autoStart }, name));
      }
      if (about?.note !== undefined && (about.with ?? []).length === 0) {
        // a system that is most use beside another (widgets beside database) says so when that one isn't here
        const needs = Object.entries(PREMADE).filter(([, other]) => other.with?.includes(target) === true).map(([name]) => name);
        const missing = [];
        for (const name of needs) { if (!await isInstalled(hub, name)) { missing.push(name); } }
        if (missing.length > 0) { io.out.line(about.note.replaceAll('harness system', `${CLI_NAME} system`)); }
      }
      if (!autoStart) { return 0; }
      if (premade === undefined) {
        const connected = await waitForSystem(io, hub, installed, wait);
        if (connected && placement.store !== undefined) { await warnIfNoStore(io, hub, installed.system, wait); }
        return connected ? 0 : 1;
      }
      let ok = await connectAndGoLive(io, hub, installed, wait);
      if (ok && placement.store !== undefined) { await warnIfNoStore(io, hub, installed.system, wait); }
      for (const companion of companions) { ok = await connectAndGoLive(io, hub, companion, wait) && ok; }
      return ok ? 0 : 1;
    } finally {
      hub.close();
    }
  },
});
