/**
 * Applying the loaded extensions' points to a starting hub (`boot/start.ts` calls these): their module replacements,
 * the context each factory is given, the views the app reads (`/api/extensions`), and the route that serves their web
 * bundles. The store drivers, files stores, queue backends and identity providers are chosen where the hub opens them.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Logger } from '@ayepi/log';
import type { AnyPlugin } from '@ayepi/plugin';
import { type Capabilities, type CapabilityName, type ExtensionView, personalCapabilities } from '@fnloom/core';
import type { HubModules, HubServices } from '../boot/index.ts';
import type { HubSettings } from '../boot/env.ts';
import { AUDIT_EVENTS, type AuditEventName, type EventBus } from '../bus.ts';
import type { ModelCallHook } from '../execution/model-hooks.ts';
import type { ModelDefault } from '../execution/model-defaults.ts';
import type { KeySignIn } from '../api/key-sign-ins.ts';
import type { McpSignIn } from '../mcp/sign-ins.ts';
import { storeQueueBackend, type OpenQueue, type QueueBackend, type QueueBackendContext } from '../execution/queue-backends.ts';
import type { ScheduledJob } from '../jobs/index.ts';
import type { SourceKindDriver } from '../sources/kinds.ts';
import type { MarketplaceSource } from '../marketplace/index.ts';
import { StoreDrivers, type StoreDriver } from '../store/driver.ts';
import { storeOn } from '../store/driver-store.ts';
import type { StoreFactory } from '../store/index.ts';
import { sqliteDriver } from '../store/sqlite.ts';
import type { MetricsExporter } from '../telemetry/index.ts';
import type { VaultGuard } from '../vault/guard.ts';
import { guardedPorts } from '../vault/store.ts';
import { mimeOf } from '../api/mime.ts';
import type { FileRoute } from '../api/serve.ts';
import type { AuditListeners, ExtensionContext, HubExtension, HubExtensions, LoadedExtension } from './index.ts';

/** A hub with no extensions: the public build's capabilities. */
export function noExtensions(): HubExtensions {
  return { loaded: [], capabilities: personalCapabilities() };
}

/** Where extensions' web bundles are served: `/extensions/<name>/<file>`. */
export const EXTENSIONS_PATH = '/extensions';

/**
 * A path inside a bundle folder, as its parts: relative, `/`-separated, no empty part, and none starting with a dot (no
 * dotfile, no `.` or `..`). Undefined for anything else.
 */
export function bundlePath(path: string): string[] | undefined {
  const parts = path.split(/[\\/]/);
  if (path === '' || isAbsolute(path) || parts.some((part) => part === '' || part.startsWith('.'))) return undefined;
  return parts;
}

/** The URL of an extension's web bundle. */
export function bundleUrl(extension: Pick<HubExtension, 'name' | 'web'>): string | undefined {
  const parts = extension.web === undefined ? undefined : bundlePath(extension.web.entry);
  return parts === undefined ? undefined : `${EXTENSIONS_PATH}/${extension.name}/${parts.map(encodeURIComponent).join('/')}`;
}

/** The extensions as the app sees them. */
export function extensionViews(loaded: readonly LoadedExtension[], capabilities: Capabilities): ExtensionView[] {
  return loaded.map(({ extension }) => {
    const url = bundleUrl(extension);
    return {
      name: extension.name, version: extension.version, ...(url === undefined ? {} : { webBundle: url }),
      capabilities: (extension.capabilities ?? []).filter((one) => capabilities.has(one)),
    };
  });
}

/** The hub's modules with the extensions' replacements; a module replaced twice keeps the last, with a warning. */
export function replacedModules(modules: HubModules, loaded: readonly LoadedExtension[], log: Logger): HubModules {
  let out: HubModules = modules;
  const by = new Map<string, string>();
  for (const { extension } of loaded) {
    const replace = extension.replaceModules ?? {};
    for (const key of Object.keys(replace)) {
      const earlier = by.get(key);
      if (earlier !== undefined) log.warn('extension.module.replaced-twice', { module: key, first: earlier, then: extension.name });
      by.set(key, extension.name);
      log.info('extension.module.replaced', { module: key, extension: extension.name });
    }
    out = { ...out, ...replace };
  }
  return out;
}

/** The context an extension's factories are given. */
export function contextOf(loaded: LoadedExtension, hub: HubServices): ExtensionContext {
  const licenses = loaded.licenses;
  return {
    hub, capabilities: hub.capabilities, settings: loaded.settings, log: hub.log,
    ...(licenses === undefined ? {} : { enteredLicense: () => licenses.entered(), licenseRevoked: (token: string) => licenses.revoked(token) }),
  };
}

/**
 * Serves each extension's declared web folder (`HubExtension.web.dir`) at `/extensions/<name>/<file>`: never a dotfile,
 * anything outside the folder, or a link that leads out of it.
 */
export class ExtensionBundleRoute implements FileRoute {
  readonly #folders: ReadonlyMap<string, string>;

  constructor(loaded: readonly LoadedExtension[]) {
    this.#folders = new Map(loaded.flatMap(({ extension }) => (extension.web === undefined ? [] : [[extension.name, resolve(extension.web.dir)] as const])));
  }

  async serve(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (!path.startsWith(`${EXTENSIONS_PATH}/`) || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
    const [name = '', ...rest] = path.slice(EXTENSIONS_PATH.length + 1).split('/');
    const folder = this.#folders.get(name);
    if (folder === undefined || rest.length === 0) return false;
    let parts: string[] | undefined;
    try {
      parts = bundlePath(rest.map((part) => decodeURIComponent(part)).join('/'));
    } catch {
      return false;
    }
    if (parts === undefined) return false;
    // the real paths, so a link inside the folder can't lead out of it
    const [root, file] = await Promise.all([realpath(folder).catch(() => undefined), realpath(resolve(folder, ...parts)).catch(() => undefined)]);
    if (root === undefined || file === undefined) return false;
    const inside = relative(root, file);
    if (inside === '' || isAbsolute(inside) || inside.split(sep).some((part) => part === '..' || part.startsWith('.'))) return false;
    const found = await stat(file).catch(() => undefined);
    if (found?.isFile() !== true) return false;
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': mimeOf(file), 'content-length': body.length, 'cache-control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }
}

/** What the extensions add once the hub's services exist, each made with its extension's context. */
export interface ExtensionParts {
  readonly modelCallHooks: readonly ModelCallHook[];
  readonly modelDefaults: readonly ModelDefault[];
  readonly keySignIns: readonly KeySignIn[];
  readonly mcpSignIns: readonly McpSignIn[];
  /** Subscribe one extension's audit listeners; each returns its unsubscribe. */
  readonly audit: ReadonlyArray<(bus: Pick<EventBus, 'subscribe'>) => () => void>;
  readonly exporters: readonly MetricsExporter[];
  readonly jobs: readonly ScheduledJob[];
  readonly sourceKinds: readonly SourceKindDriver[];
  readonly apiSlices: readonly AnyPlugin[];
  readonly routes: readonly FileRoute[];
  readonly marketplaceSources: readonly MarketplaceSource[];
}

/** Make every extension's parts with its context. */
export function extensionParts(loaded: readonly LoadedExtension[], hub: HubServices): ExtensionParts {
  const each = <T>(pick: (extension: HubExtension) => ReadonlyArray<(context: ExtensionContext) => T> | undefined): T[] =>
    loaded.flatMap((one) => (pick(one.extension) ?? []).map((make) => make(contextOf(one, hub))));
  return {
    modelCallHooks: each((e) => e.modelCallHooks),
    modelDefaults: each((e) => e.modelDefaults),
    keySignIns: each((e) => e.keySignIns),
    mcpSignIns: each((e) => e.mcpSignIns),
    audit: loaded.flatMap((one) => {
      const listeners = one.extension.events?.(contextOf(one, hub));
      if (listeners === undefined) return [];
      return [(bus: Pick<EventBus, 'subscribe'>) => {
        const stops = auditSubscriptions(listeners).map((subscribe) => subscribe(bus));
        return () => { for (const stop of stops) stop(); };
      }];
    }),
    exporters: each((e) => e.telemetry?.exporters),
    jobs: each((e) => e.jobs),
    sourceKinds: each((e) => e.sourceKinds),
    apiSlices: each((e) => e.apiSlices),
    routes: each((e) => e.routes),
    marketplaceSources: each((e) => e.marketplaceSources),
  };
}

/** One subscription per auditable event a listener set names (any other name is ignored). */
function auditSubscriptions(listeners: AuditListeners): Array<(bus: Pick<EventBus, 'subscribe'>) => () => void> {
  const one = <E extends AuditEventName>(event: E): ((bus: Pick<EventBus, 'subscribe'>) => () => void) | undefined => {
    const listener = listeners[event];
    return listener === undefined ? undefined : (bus) => bus.subscribe(event, listener);
  };
  return AUDIT_EVENT_NAMES.flatMap((event) => {
    const subscribe = one(event);
    return subscribe === undefined ? [] : [subscribe];
  });
}

/** The auditable events' names. */
const AUDIT_EVENT_NAMES: readonly AuditEventName[] = Object.keys(AUDIT_EVENTS).filter((name): name is AuditEventName => name in AUDIT_EVENTS);

/**
 * How the hub's database opens: `FNLOOM_STORE` names the driver. `sqlite` is the hub's own store module (what tests
 * replace); any other is an extension's driver, refused unless its capability is on.
 */
export function storeFactory(settings: HubSettings, modules: HubModules, drivers: readonly StoreDriver[], has: (name: CapabilityName) => boolean): StoreFactory {
  const name = settings.extensionsEnv.FNLOOM_STORE;
  const all = new StoreDrivers([sqliteDriver, ...drivers]);
  const driver = all.get(name);
  if (driver === undefined) throw new Error(`FNLOOM_STORE=${name}: no store driver by that name (${all.names().join(', ')})`);
  if (!has(driver.capability)) throw new Error(`FNLOOM_STORE=${name} needs the capability ${driver.capability}, which is off`);
  return name === sqliteDriver.name ? modules.store : storeOn(driver);
}

/** Open the job queue backend `FNLOOM_QUEUE` names; an extension's ports get the vault's guard in front of their queues. */
export async function openJobQueue(context: QueueBackendContext, backends: readonly QueueBackend[], has: (name: CapabilityName) => boolean, guard: VaultGuard): Promise<OpenQueue> {
  const name = context.settings.extensionsEnv.FNLOOM_QUEUE;
  const all = [storeQueueBackend, ...backends];
  const backend = all.find((one) => one.name === name);
  if (backend === undefined) throw new Error(`FNLOOM_QUEUE=${name}: no job queue backend by that name (${all.map((one) => one.name).join(', ')})`);
  if (!has(backend.capability)) throw new Error(`FNLOOM_QUEUE=${name} needs the capability ${backend.capability}, which is off`);
  const opened = await backend.open(context);
  // the store's ports are guarded with the store already
  return backend === storeQueueBackend ? opened : { ports: guardedPorts(opened.ports, guard), ...(opened.close === undefined ? {} : { close: () => opened.close?.() ?? Promise.resolve() }) };
}

/** How often licenses are checked again while the hub runs. */
export const LICENSE_CHECK = 60 * 60_000;
