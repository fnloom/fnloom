/**
 * Putting the services together. The base services (settings, log, clock, bus, store) and the api module's are made
 * by boot; every other module comes from its `ModuleFactory`. Modules are built on first use, so a factory that reads
 * another module gets it built first, and two modules that need each other while being built fail with a clear
 * error instead of seeing a half-made service.
 */
import type { Presigner, FileStore } from '@ayepi/files';
import type { Logger } from '@ayepi/log';
import { ACCESS_TOKEN, HubAuthenticator } from '../api/auth.ts';
import { SignInHandoffs } from '../api/handoff.ts';
import { PhoneSignIns } from '../api/phone-sign-in.ts';
import { IdentityProviders, passwordProvider, type IdentityProviderFactory } from '../api/identity-providers.ts';
import { PeopleRules } from '../access/people.ts';
import { personalCapabilities, type Capabilities } from '@fnloom/core';
import { createTelemetry, type Telemetry } from '../telemetry/index.ts';
import { BusEventRelay, type RelaySees } from '../api/events.ts';
import { FileContentStore } from '../api/files.ts';
import { ScryptHasher } from '../api/hash.ts';
import { WebPushService, type PushSender } from '../api/push.ts';
import { HubHttps, publicReach } from '../api/https.ts';
import { TlsFolder } from '../api/tls.ts';
import { join } from 'node:path';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import type { EventBus } from '../bus.ts';
import type { VaultGuard } from '../vault/guard.ts';
import type { HubStore } from '../store/index.ts';
import type { HubSettings } from './env.ts';
import { HUB_INFO } from './info.ts';
import { StoreHubIdentity } from './identity.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import type { HubKeys } from './keys.ts';
import type { HubModules, HubServices, ModuleBuild, ModuleContext, ModuleFactory, ModuleKey } from './index.ts';

/** The services every module gets as they are. */
export interface BaseServices {
  readonly settings: HubSettings;
  readonly log: Logger;
  readonly clock: () => number;
  readonly bus: EventBus;
  readonly store: HubStore;
  /** What this hub may do; the public build's set when not given. */
  readonly capabilities?: Capabilities;
  /** The hub's metrics; a fresh registry when not given. */
  readonly telemetry?: Telemetry;
}

/** What the api module's services are made from. */
export interface ApiParts {
  readonly keys: HubKeys;
  /** Where content bytes live. */
  readonly files: FileStore;
  /** Presigns URLs for the files mounted on the web API's server. */
  readonly presign: Presigner;
  readonly pushSender: PushSender;
  /** The vault's guard: the event relay masks every event with it. */
  readonly guard?: VaultGuard;
  /** Who may see a fn or a context item an event names (`RelaySees`), once the hub's services are built. */
  readonly sees?: () => RelaySees | undefined;
  /** Where the hub keeps its own certificate authority (tests give a folder of their own); `<FNLOOM_DATA>/tls` when not given. */
  readonly tls?: TlsFolder;
  /** Identity providers extensions add, after the public `password`, each with its extension's settings. */
  readonly identityProviders?: ReadonlyArray<{ readonly make: IdentityProviderFactory; readonly settings: Readonly<Record<string, object>> }>;
  /**
   * The bus browsers hear: this hub's events and other hubs' on the same data (`bus/relay.ts`), so a window on this hub
   * sees work another hub does. This hub's own bus when absent.
   */
  readonly eventsBus?: EventBus;
}

/** The api module's services, with the concrete classes boot also drives (making the admin, sweeping uploads). */
export type ApiServices = HubServices['api'] & { readonly auth: HubAuthenticator; readonly content: FileContentStore };

/** The earlier secret keys from `FNLOOM_SECRET_KEY_PREVIOUS` (comma-separated). */
export function previousKeys(value: string | undefined): string[] {
  return (value ?? '').split(',').map((key) => key.trim()).filter((key) => key.length > 0);
}

/** Make the api module's services. */
export function apiServices(base: BaseServices, parts: ApiParts): ApiServices {
  const { settings, store, clock, log, bus } = base;
  const identity = new StoreHubIdentity({ store, bus, clock, envName: settings.hubEnv.FNLOOM_NAME, version: HUB_INFO.version, hub: HUB_SYSTEM });
  const { FNLOOM_TLS_CERT: tlsCert, FNLOOM_TLS_KEY: tlsKey } = settings.httpEnv;
  const tlsFiles = tlsCert !== undefined && tlsKey !== undefined ? { cert: tlsCert, key: tlsKey } : undefined;
  const capabilities = base.capabilities ?? personalCapabilities();
  const signIns = new IdentityProviders([passwordProvider], (name) => capabilities.has(name));
  const auth = new HubAuthenticator({
    store, clock, identity, secret: parts.keys.jwtSecret, hasher: new ScryptHasher(settings.authEnv.FNLOOM_PASSWORD_COST),
    accessTtl: settings.authEnv.FNLOOM_ACCESS_TTL, refreshTtl: settings.authEnv.FNLOOM_REFRESH_TTL, bus,
    people: new PeopleRules({ store, capabilities }), options: () => signIns.options(), takeover: () => signIns.takesOverPasswords(),
  });
  const handoffs = new SignInHandoffs({ clock, hubUrl: settings.hubEnv.FNLOOM_URL });
  for (const { make, settings: extensionSettings } of parts.identityProviders ?? []) {
    signIns.add(make({ auth, handoffs, store, log, clock, settings, capabilities, extensionSettings }));
  }
  return {
    identity,
    auth,
    handoffs,
    phoneSignIns: new PhoneSignIns({ clock }),
    signIns,
    content: new FileContentStore({
      files: parts.files, presign: parts.presign, maxUpload: settings.httpEnv.FNLOOM_MAX_UPLOAD, presignTtl: settings.httpEnv.FNLOOM_PRESIGN_TTL, clock,
    }),
    push: new WebPushService({
      store, sender: parts.pushSender, publicKey: parts.keys.vapid.publicKey, identity,
      onError: (error, subscription) => { log.warn('push.failed', { push: subscription.id, user: subscription.user }, error); },
    }),
    relay: new BusEventRelay({ bus: parts.eventsBus ?? bus, store, ...(parts.guard === undefined ? {} : { guard: parts.guard }), ...(parts.sees === undefined ? {} : { sees: parts.sees }) }),
    secrets: new AesSecretVault({ store, box: new SecretBox(parts.keys.secretKey, previousKeys(settings.authEnv.FNLOOM_SECRET_KEY_PREVIOUS)), clock }),
    https: new HubHttps({
      store, clock, folder: parts.tls ?? new TlsFolder(join(settings.hubEnv.FNLOOM_DATA, 'tls')), on: settings.httpEnv.FNLOOM_HTTPS, hubUrl: settings.hubEnv.FNLOOM_URL,
      ...publicReach({ host: settings.hubEnv.FNLOOM_HOST, port: settings.hubEnv.FNLOOM_PORT, listenPort: settings.updatesEnv.FNLOOM_LISTEN_PORT, doorHost: settings.updatesEnv.FNLOOM_DOOR_HOST }),
      ...(tlsFiles === undefined ? {} : { files: tlsFiles }),
      onError: (error) => { log.warn('https.certificate.failed', {}, error); },
    }),
  };
}

export { ACCESS_TOKEN };

/** Every service, with the modules built on first use; `builds` builds any not used yet and returns them all. */
export interface Assembly {
  readonly hub: HubServices;
  readonly builds: () => ReadonlyArray<ModuleBuild<unknown>>;
  /** What every module factory is given (an extension's extra modules get it too). */
  readonly context: ModuleContext;
}

/** The modules in the order `builds` builds them (an order only; each still builds what it reads first). */
const MODULE_ORDER = ['catalog', 'link', 'index', 'metrics', 'models', 'execution', 'contextor', 'resources', 'chat', 'mcp', 'access', 'connections', 'fns', 'data', 'vault', 'workers', 'events'] as const satisfies readonly ModuleKey[];

/** Put the hub's services together. */
export function assemble(base: BaseServices, api: HubServices['api'], modules: HubModules, extras: Omit<ModuleContext, 'hub'>): Assembly {
  const building: ModuleKey[] = [];
  const once = <K extends ModuleKey>(key: K, factory: ModuleFactory<K>): (() => ModuleBuild<HubServices[K]>) => {
    let made: ModuleBuild<HubServices[K]> | undefined;
    return () => {
      if (made !== undefined) { return made; }
      if (building.includes(key)) {
        throw new Error(`hub modules need each other while being built: ${[...building, key].join(' -> ')}; read other modules inside methods, not in factories`);
      }
      building.push(key);
      try {
        const result = factory(context);
        made = result;
        return result;
      } finally {
        building.pop();
      }
    };
  };
  const built = {
    catalog: once('catalog', modules.catalog),
    link: once('link', modules.link),
    execution: once('execution', modules.execution),
    chat: once('chat', modules.chat),
    index: once('index', modules.index),
    contextor: once('contextor', modules.contextor),
    resources: once('resources', modules.resources),
    mcp: once('mcp', modules.mcp),
    metrics: once('metrics', modules.metrics),
    models: once('models', modules.models),
    access: once('access', modules.access),
    connections: once('connections', modules.connections),
    fns: once('fns', modules.fns),
    data: once('data', modules.data),
    vault: once('vault', modules.vault),
    workers: once('workers', modules.workers),
    events: once('events', modules.events),
  } as const satisfies { readonly [K in ModuleKey]: () => ModuleBuild<HubServices[K]> };
  const hub: HubServices = {
    ...base,
    capabilities: base.capabilities ?? personalCapabilities(),
    telemetry: base.telemetry ?? createTelemetry(),
    api,
    get catalog() { return built.catalog().services; },
    get link() { return built.link().services; },
    get execution() { return built.execution().services; },
    get chat() { return built.chat().services; },
    get index() { return built.index().services; },
    get contextor() { return built.contextor().services; },
    get resources() { return built.resources().services; },
    get mcp() { return built.mcp().services; },
    get metrics() { return built.metrics().services; },
    get models() { return built.models().services; },
    get access() { return built.access().services; },
    get connections() { return built.connections().services; },
    get fns() { return built.fns().services; },
    get data() { return built.data().services; },
    get vault() { return built.vault().services; },
    get workers() { return built.workers().services; },
    get events() { return built.events().services; },
  };
  const context: ModuleContext = { ...extras, hub };
  return { hub, context, builds: () => MODULE_ORDER.map((key) => built[key]()) };
}
