/**
 * Test rig for the api and boot modules: a quiet logger that keeps its records, a real in-memory SQLite store (the
 * data lane's `openSqliteStore`), fakes of the other modules' interfaces (each method answers only if the test gave
 * it, and says which one is missing otherwise), the real api services, and the web API plugins installed in an ayepi
 * server with a typed in-process caller. Tests only.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilitySet, PERSONAL_CAPABILITIES, personalCapabilities, type Capabilities } from '@fnloom/core';
import { createTelemetry } from '../../telemetry/index.ts';
import { openScope } from '../../access/index.ts';
import { client as apiClient, server, spec, type AnySpec, type ApiClient, type Server } from '@ayepi/core';
import type { LogRecord } from '@ayepi/log';
import { createPluginHost, type PluginHost } from '@ayepi/plugin';
import { hubWebSpec, type HubWebSpec, type Manifest, type ManifestSection, type SystemName, type Tokens } from '@fnloom/core';
import type { Catalog, CatalogEntry } from '../../catalog/index.ts';
import { MemoryEventBus } from '../../bus/memory.ts';
import { parseHubSettings, type HubSettings } from '../../boot/env.ts';
import type { HubKeys } from '../../boot/keys.ts';
import type { HubModules, HubServices, ModuleKey } from '../../boot/index.ts';
import { apiServices, type ApiServices } from '../../boot/services.ts';
import { openSqliteStore } from '../../store/sqlite.ts';
import { memoryLog, testStore } from '../../testing.ts';
import type { HubStore } from '../../store/index.ts';
import type { FileStore, FileInfo, FileObject, FileBody } from '@ayepi/files';
import { collect as collectBytes, toStream } from '@ayepi/files';
import type { PushSender } from '../push.ts';
import { webPlugins } from '../web/index.ts';
import { VaultGuard } from '../../vault/guard.ts';


/**
 * A fake of an interface: the methods given, and for any other a method that throws naming itself. The one unchecked
 * step of the rig: a Proxy can't be typed as `T`, but every property it answers is either from `given` (a `Partial<T>`)
 * or a function that throws, which a test only reaches by calling a method it didn't fake.
 */
export function fake<T extends object>(name: string, given: Partial<T> = {}): T {
  const target: object = given;
  const proxy = new Proxy(target, {
    get(object, key) {
      if (typeof key === 'symbol' || key === 'then') { return undefined; }
      if (key in object) {
        const value: unknown = Reflect.get(object, key);
        return value;
      }
      return () => { throw new Error(`${name}.${key} is not faked in this test`); };
    },
  });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see the doc comment
  return proxy as T;
}

/** What a test fakes, by module and service. */
export interface Fakes {
  catalog?: Partial<HubServices['catalog']>;
  link?: { [K in keyof HubServices['link']]?: Partial<HubServices['link'][K]> };
  execution?: { [K in keyof HubServices['execution']]?: Partial<HubServices['execution'][K]> };
  chat?: { [K in keyof HubServices['chat']]?: Partial<HubServices['chat'][K]> };
  index?: { [K in keyof HubServices['index']]?: Partial<HubServices['index'][K]> };
  contextor?: { [K in keyof HubServices['contextor']]?: Partial<HubServices['contextor'][K]> };
  resources?: { [K in keyof HubServices['resources']]?: Partial<HubServices['resources'][K]> };
  mcp?: { [K in keyof HubServices['mcp']]?: Partial<HubServices['mcp'][K]> };
  access?: Partial<HubServices['access']>;
  data?: Partial<HubServices['data']>;
  vault?: Partial<HubServices['vault']>;
  workers?: Partial<HubServices['workers']>;
  events?: Partial<HubServices['events']>;
  connections?: Partial<HubServices['connections']>;
  metrics?: { [K in keyof HubServices['metrics']]?: Partial<HubServices['metrics'][K]> };
  models?: { [K in keyof HubServices['models']]?: Partial<HubServices['models'][K]> };
  fns?: { [K in keyof HubServices['fns']]?: Partial<HubServices['fns'][K]> };
}

/** Every key of a service group, from a record that must name them all (so a new service can't be left unfaked). */
function keysOf<G extends object>(all: { readonly [K in keyof G & string]: true }): Array<keyof G & string> {
  return Object.keys(all).filter((key): key is keyof G & string => key in all);
}

/** Fakes for every service of a module group. */
function group<G extends object>(module: string, keys: ReadonlyArray<keyof G & string>, given: { [K in keyof G]?: Partial<G[K]> } = {}): G {
  const out = Object.fromEntries(keys.map((key) => [key, fake(`${module}.${key}`, given[key] ?? {})]));
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- every key of G gets a fake of its service above
  return out as G;
}

/** A `FileStore` in memory. */
export class MemoryFiles implements FileStore {
  readonly objects = new Map<string, { bytes: Uint8Array; info: FileInfo }>();

  async put(key: string, body: FileBody, opts?: { contentType?: string }): Promise<FileInfo> {
    const bytes = await collectBytes(toStream(body));
    const info: FileInfo = { key, size: bytes.length, modifiedAt: Date.now(), ...(opts?.contentType === undefined ? {} : { contentType: opts.contentType }) };
    this.objects.set(key, { bytes, info });
    return info;
  }

  get(key: string): Promise<FileObject | undefined> {
    const found = this.objects.get(key);
    if (found === undefined) { return Promise.resolve(undefined); }
    return Promise.resolve({
      info: found.info,
      stream: () => toStream(found.bytes),
      bytes: () => Promise.resolve(found.bytes),
      text: () => Promise.resolve(new TextDecoder().decode(found.bytes)),
    });
  }

  head(key: string): Promise<FileInfo | undefined> {
    return Promise.resolve(this.objects.get(key)?.info);
  }

  delete(key: string): Promise<boolean> {
    return Promise.resolve(this.objects.delete(key));
  }

  list(prefix: string): Promise<{ files: FileInfo[] }> {
    return Promise.resolve({ files: [...this.objects.values()].filter((o) => o.info.key.startsWith(prefix)).map((o) => o.info) });
  }
}

/** Keys for tests (no real VAPID keys needed: the push sender is faked). */
export const TEST_KEYS: HubKeys = {
  jwtSecret: 'test-jwt-secret-test-jwt-secret-0123456789',
  secretKey: 'test-secret-key-test-secret-key-0123456789',
  filesSecret: 'test-files-secret-test-files-secret-012345',
  vapid: { publicKey: 'test-public-key', privateKey: 'test-private-key' },
};

/** A push sender that records what it was asked to send and answers with the given status per endpoint. */
export function recordingPush(status: (endpoint: string) => number = () => 201): PushSender & { sent: Array<{ endpoint: string; payload: string }> } {
  const sent: Array<{ endpoint: string; payload: string }> = [];
  return {
    sent,
    send: (subscription, payload) => {
      sent.push({ endpoint: subscription.endpoint, payload: typeof payload === 'string' ? payload : new TextDecoder().decode(payload) });
      const code = status(subscription.endpoint);
      return Promise.resolve({ status: code, ok: code >= 200 && code < 300, gone: code === 404 || code === 410, body: '' });
    },
  };
}

/** This test process's data folder (made the first time it is asked for, removed when the process exits). */
let testData: string | undefined;

/**
 * A data folder of the tests' own: what a hub writes there (its setup code, its certificate authority) never lands in
 * the checkout's `.harness`, which may be a running hub's, nor fails in a fresh checkout that has none.
 */
function testDataFolder(): string {
  if (testData === undefined) {
    const made = mkdtempSync(join(tmpdir(), 'harness-data-'));
    testData = made;
    process.once('exit', () => { rmSync(made, { recursive: true, force: true }); });
  }
  return testData;
}

/** Settings for tests: the defaults, with a cheap password hash. */
export function testSettings(): HubSettings {
  const settings = parseHubSettings();
  const data = testDataFolder();
  // systems in tests go live as they pair, and what they do past their grants is only logged, unless a test says so;
  // test hubs never pull the daily model list from fnloom.com
  return { ...settings, modelEnv: { ...settings.modelEnv, FNLOOM_MODELS_SYNC: 'off' }, hubEnv: { ...settings.hubEnv, FNLOOM_DATA: data }, authEnv: { ...settings.authEnv, FNLOOM_PASSWORD_COST: 10 }, reviewEnv: { ...settings.reviewEnv, FNLOOM_REVIEW_SYSTEMS: false, FNLOOM_GRANTS: 'log' } };
}

/** Every hub service: real base and api services, fakes for the other modules. */
export interface Rig {
  readonly hub: HubServices;
  readonly api: ApiServices;
  readonly bus: MemoryEventBus;
  readonly store: HubStore;
  readonly files: MemoryFiles;
  readonly records: LogRecord[];
  readonly push: ReturnType<typeof recordingPush>;
  now: number;
}

/**
 * The capabilities of a hub for several people (`people.manage`, `groups.manage`, `sharing.people`), for tests of the
 * public code that keeps several people apart (who may see what, admin-only endpoints) on a hub an extension opened up.
 */
export function severalPeople(): Capabilities {
  return new CapabilitySet([...PERSONAL_CAPABILITIES, 'people.manage', 'groups.manage', 'sharing.people'], 25);
}

/** Make a rig: a hub for one person (the public build) unless `parts.capabilities` says otherwise. */
export async function rig(fakes: Fakes = {}, settings: HubSettings = testSettings(), parts: { readonly capabilities?: Capabilities } = {}): Promise<Rig> {
  const { log, records } = memoryLog();
  const store = await testStore({ log });
  const bus = new MemoryEventBus((event, error) => { log.error('bus.listener.failed', { event }, error); });
  const files = new MemoryFiles();
  const push = recordingPush();
  const state = { now: 1_800_000_000_000 };
  const clock = (): number => state.now;
  const capabilities = parts.capabilities ?? personalCapabilities();
  const base = { settings, log, clock, bus, store, capabilities };
  const api = apiServices(base, {
    keys: TEST_KEYS, files, pushSender: push,
    presign: { presignUpload: (key) => Promise.resolve(`/_files?put=${key}`), presignDownload: (key) => Promise.resolve(`/_files?get=${key}`) },
  });
  const hub: HubServices = {
    ...base,
    capabilities,
    telemetry: createTelemetry(),
    api,
    ...fakeServices(fakes),
  };
  return {
    hub, api, bus, store, files, records, push,
    get now() { return state.now; },
    set now(value: number) { state.now = value; },
  };
}

/** The web API served in-process from a rig, with the browser's typed client (over HTTP, into `app.fetch`). */
export interface WebRig {
  readonly app: Server<AnySpec>;
  readonly host: PluginHost;
  readonly client: ApiClient<HubWebSpec>;
  /** Make the admin and return its tokens. */
  admin(): Promise<Tokens>;
  /** Call options carrying a bearer token. */
  as(tokens: Tokens): { headers: { authorization: string } };
}

/** Install the web API plugins on an ayepi server over a rig's services. */
export async function webRig(r: Pick<Rig, 'hub'>): Promise<WebRig> {
  // the body limits the hub's web server has (`boot/start.ts`), not ayepi's smaller defaults
  const { FNLOOM_MAX_BODY, FNLOOM_MAX_UPLOAD } = r.hub.settings.httpEnv;
  const app = server(spec({ endpoints: {} }), [], { maxBody: FNLOOM_MAX_BODY, maxForm: FNLOOM_MAX_UPLOAD });
  const host = createPluginHost(app);
  for (const plugin of webPlugins(r.hub, { secret: TEST_KEYS.jwtSecret, sockets: app.ws })) { await host.install(plugin); }
  const client = apiClient<HubWebSpec>({ baseUrl: 'http://hub', manifest: hubWebSpec, validate: hubWebSpec, fetchImpl: (req) => app.fetch(req) });
  return {
    app, host, client,
    admin: async () => client.call('createAdmin', { email: 'admin@example.com', name: 'Admin', password: 'correct horse battery', setup: await r.hub.api.auth.openSetup() ?? 'none' }),
    as: (tokens) => ({ headers: { authorization: `Bearer ${tokens.access}` } }),
  };
}

/** Fakes of the modules other lanes build. */
export function fakeServices(fakes: Fakes = {}): Pick<HubServices, ModuleKey> {
  return {
    catalog: fake('catalog', fakes.catalog),
    link: group<HubServices['link']>('link', keysOf<HubServices['link']>({ connections: true, pairing: true, config: true, supervisor: true, admin: true, resources: true, tokens: true, output: true, packages: true, instances: true, autoPairs: true, lifecycle: true, grants: true, gate: true, stores: true, moves: true, storeBackups: true }), {
      ...fakes.link,
      // nothing is switched off or waiting for review unless a test says so
      lifecycle: {
        off: () => Promise.resolve(new Set<string>()), offItems: () => Promise.resolve([]), offParts: () => Promise.resolve({ switched: [], held: [] }), stage: () => Promise.resolve('live'),
        // every build the catalog fake has counts as approved
        approvedClient: async (system) => (await fakes.catalog?.manifest?.(system))?.client,
        instanceClients: () => Promise.resolve([]),
        ...fakes.link?.lifecycle,
      },
      // every /link upgrade is taken
      gate: { admit: () => Promise.resolve(true), bind: () => undefined, helloed: () => undefined, linked: () => undefined, ...fakes.link?.gate },
    }),
    execution: group('execution', keysOf<HubServices['execution']>({ runs: true, agents: true, llm: true, limits: true, ledger: true, policies: true, handlers: true, providers: true, compaction: true, models: true, actionMessages: true, intake: true, handover: true, pools: true, modelCatalog: true }), {
      // a stopping hub holds its queues first: the fake takes no work anyway
      intake: { hold: () => undefined, resume: () => undefined, held: () => false, activate: () => Promise.resolve() },
      ...fakes.execution,
    }),
    chat: group('chat', keysOf<HubServices['chat']>({
      sessions: true, turns: true, reply: true, enrich: true, state: true, deliveries: true, undo: true, mentions: true, presence: true, notifications: true, approvers: true, suggestions: true, compare: true, subagents: true,
    }), {
      ...fakes.chat,
      // no chat was branched, unless a test says so: what a person can't see in a chat stays unseen
      sessions: { throughBranches: () => Promise.resolve(false), ...fakes.chat?.sessions },
    }),
    index: group('index', keysOf<HubServices['index']>({ embedders: true, indexer: true, search: true, suggest: true, images: true, choices: true }), fakes.index),
    contextor: group('contextor', keysOf<HubServices['contextor']>({ planner: true, limits: true, tokens: true, graph: true, views: true, dynamic: true }), fakes.contextor),
    resources: group('resources', keysOf<HubServices['resources']>({ library: true, uses: true, forms: true, reader: true, content: true, context: true, questions: true, images: true, owners: true, sweep: true, folders: true, insight: true, sources: true, groupDeletion: true }), fakes.resources),
    mcp: group('mcp', keysOf<HubServices['mcp']>({ registry: true, scopes: true, endpoints: true, tokens: true, grants: true }), {
      ...fakes.mcp,
      // the hub hands the endpoints the extensions' MCP sign-ins as it starts: taken, unless a test says otherwise
      endpoints: { useSignIns: () => undefined, ...fakes.mcp?.endpoints },
    }),
    metrics: group('metrics', keysOf<HubServices['metrics']>({ calls: true, fns: true }), fakes.metrics),
    models: group('models', keysOf<HubServices['models']>({ roles: true, gateway: true, decider: true, zdr: true, sync: true, chatgpt: true }), {
      // no one has a ChatGPT plan, unless a test says otherwise
      chatgpt: fake<HubServices['models']['chatgpt']>('chatgpt', { modelsOf: () => Promise.resolve(new Set()) }), ...fakes.models,
    }),
    access: fake<HubServices['access']>('access', { scope: (actor) => Promise.resolve(openScope(actor)), ...fakes.access }),
    connections: fake<HubServices['connections']>('connections', fakes.connections),
    fns: group('fns', keysOf<HubServices['fns']>({ search: true, decisions: true, examples: true, facts: true, gate: true, classifier: true, clientLogs: true }), fakes.fns),
    data: fake<HubServices['data']>('data', fakes.data),
    // a run's start asks the vault about its needs and placeholders: none, unless a test says otherwise
    vault: fake<HubServices['vault']>('vault', {
      guard: new VaultGuard(), unavailable: () => Promise.resolve(undefined), callProblem: () => Promise.resolve(undefined), ...fakes.vault,
    }),
    // a stopping hub holds its worker tasks too: the fake takes none anyway
    workers: fake<HubServices['workers']>('workers', {
      intake: { hold: () => undefined, resume: () => undefined, held: () => false },
      // no autoscaler routes or worker sockets: a request for them falls through to the next route
      route: { serve: () => Promise.resolve(false) }, upgrades: {},
      ...fakes.workers,
    }),
    // no events module: a hub built of fakes schedules none of its jobs
    events: fake<HubServices['events']>('events', { jobs: () => [], ...fakes.events }),
  };
}

/** Module factories that build fakes (each service answers only what `fakes` gives), with an in-memory store. */
export function fakeModules(fakes: Fakes = {}): HubModules {
  const services = fakeServices(fakes);
  return {
    store: (options) => openSqliteStore({ ...options, file: ':memory:' }),
    catalog: () => ({ services: services.catalog }),
    link: () => ({ services: services.link }),
    execution: () => ({ services: services.execution }),
    chat: () => ({ services: services.chat }),
    index: () => ({ services: services.index }),
    contextor: () => ({ services: services.contextor }),
    resources: () => ({ services: services.resources }),
    mcp: () => ({ services: services.mcp }),
    metrics: () => ({ services: services.metrics }),
    models: () => ({ services: services.models }),
    access: () => ({ services: services.access }),
    connections: () => ({ services: services.connections }),
    fns: () => ({ services: services.fns }),
    data: () => ({ services: services.data }),
    vault: () => ({ services: services.vault }),
    workers: () => ({ services: services.workers }),
    events: () => ({ services: services.events }),
  };
}

/** A fake `Catalog.entries` answering from these entries per section. */
/** A manifest of a system with every section empty, plus the parts a test cares about (its client build, say). */
export function testManifest(name: SystemName, part: Partial<Manifest> = {}): Manifest {
  return {
    name, version: '1', description: '', hash: 'h', types: [], settings: [], attachments: [], kinds: [], fns: [], context: [], hooks: [],
    mentions: [], sectioners: [], actions: [], events: [], resources: false, config: { name: 'object', props: {} }, requires: [], ...part,
  };
}

export function entriesFrom(sections: { readonly [S in ManifestSection]?: ReadonlyArray<CatalogEntry<S>> }): Catalog['entries'] {
  return <S extends ManifestSection>(section: S, filter?: { system?: SystemName }) => {
    const entries: ReadonlyArray<CatalogEntry<S>> = sections[section] ?? [];
    return Promise.resolve(entries.filter((entry) => filter?.system === undefined || entry.system === filter.system));
  };
}
