/**
 * A test rig for the system side: everything `buildSystems` wires, over in-memory fakes, with a hub link server made
 * the way boot makes it (the link plugin installed on a server with the module's peers), and fake systems that
 * connect to it over an in-process socket and serve `systemLinkSpec`. Tests only.
 */
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { client, implement, reject, server, spec, type ApiClient, type ClientWs, type Serves, type UnknownKeys, type WsConn } from '@ayepi/core';
import { createPluginHost } from '@ayepi/plugin';
import {
  EXPORT_NOT_READY, hubLinkSpec, type HubLinkSpec, LINK_PROTOCOL, MAIN_INSTANCE, SystemName, systemLinkSpec,
  type ContentRef, type InstanceMode, type InstanceName, type SystemPackageManifest,
  type AutoPairProof, type ConfigValue, type HelloReply, type KindDescription, type Manifest, type ResourceChange, type ResourceRead, type ResourceRoot, type Section,
  type ProviderModelsResult, type StopReason, type SystemEvent, type RecordChange, type HubEventsBatch, type Welcome,
} from '@fnloom/core';
import { ADMIN } from '../catalog/fixtures.ts';
import { RecordingBus, testStore, memoryLog, settle } from '../testing.ts';
import { buildSystems, type SystemsSettings } from './build.ts';
import { makeKeyPair, signNonce, type StoredKeyPair } from './keys.ts';
import type { NetworkGate, ProcessExit, ProcessStarter, SupervisedProcess } from '@fnloom/sdk/server';
import type { SupervisorNetwork } from './supervisor.ts';
import type { SystemCommand } from './process.ts';
import { sha256 } from './package/index.ts';
import type { PackageContent } from './packages.ts';
import { JwtSystemTokens } from './tokens.ts';

/** The settings the rig builds with: small chunks so content is fetched in several, a minute to pair. */
export const RIG_SETTINGS: SystemsSettings = {
  hub: { FNLOOM_URL: 'http://hub:4300/', FNLOOM_LOG_DIR: '.harness-test/logs', FNLOOM_SYSTEMS_DIR: '.harness-test/systems', FNLOOM_STORES_DIR: '.harness-test/stores', FNLOOM_STORE_DRIVERS_DIR: '.harness-test/store-drivers' },
  packaging: {
    FNLOOM_PUBLIC_URL: undefined, FNLOOM_AUTO_PAIR_LIMIT: 3, FNLOOM_AUTO_PAIR_WINDOW: 60_000, FNLOOM_AUTO_PAIR_EXPIRY: 7_776_000_000, FNLOOM_PACKAGE_MAX: 10_000_000, FNLOOM_NPM: 'npm', FNLOOM_BUNDLED_SYSTEMS: '',
    FNLOOM_STORE_LEASE: 30_000, FNLOOM_STORE_HOLD: 120_000, FNLOOM_STORE_MOVE_DRAIN: 60_000,
  },
  link: {
    FNLOOM_MAX_FRAME: 262_144, FNLOOM_MAX_CHUNK: 1_024, FNLOOM_HEARTBEAT: 15_000, FNLOOM_PAIRING_TIMEOUT: 60_000, FNLOOM_PAIRING_GRANT_TTL: 60_000, FNLOOM_STOP_TIMEOUT: 1_000,
    FNLOOM_RESTART_BACKOFF: 5, FNLOOM_RESTARTS_PER_HOUR: 2, FNLOOM_RESTART_BACKOFF_MAX: 300_000, FNLOOM_PROCESS_OUTPUT_TAIL: 8_192,
    FNLOOM_PAIRING_LIMIT: 20, FNLOOM_PAIRING_LIMIT_TOTAL: 100, FNLOOM_PAIRING_WINDOW: 60_000, FNLOOM_LINK_HELLO_TIMEOUT: 15_000,
    FNLOOM_LINK_UNLINKED_PER_ADDRESS: 8, FNLOOM_LINK_UNLINKED_MAX: 64, FNLOOM_LINK_MAX_UPLOADS: 16,
  },
  model: { FNLOOM_EMBEDDER_DOCUMENT: 'vectors/document', FNLOOM_EMBEDDER_QUERY: 'vectors/query', FNLOOM_EMBED_BATCH: 8 },
  index: { FNLOOM_EMBED_WAIT: 1, FNLOOM_EMBED_POLL: 2, FNLOOM_EMBED_INTERACTIVE: 2, FNLOOM_EMBED_BACKGROUND: 1, FNLOOM_EMBED_BACKGROUND_CHUNK: 8, FNLOOM_EMBED_BACKGROUND_IN_FLIGHT: 1, FNLOOM_INDEX_MAX_TEXT: 500, FNLOOM_SEARCH_OVERFETCH: 3, FNLOOM_SEARCH_EMBED_WAIT: 1_000, FNLOOM_INDEX_CRAWL_MAX: 1_000, FNLOOM_INDEX_EMBED_BATCH: 8, FNLOOM_INDEX_RETRY: 50, FNLOOM_INDEX_RETRY_MOST: 200, FNLOOM_INDEX_IMAGE_MAX: 1_000_000, FNLOOM_EMBED_POOL_CONCURRENCY: 2, FNLOOM_EMBED_POOL_BACKOFF: 20, FNLOOM_EMBED_POOL_BACKOFF_MOST: 100, FNLOOM_EMBED_POOL_ATTEMPTS: 3, FNLOOM_SECTION_MIN_CHARS: 200, FNLOOM_SECTION_MAX_CHARS: 4_000 },
  logs: { FNLOOM_LOG_FILES: false, FNLOOM_LOG_KEEP: 7, FNLOOM_SYSTEM_LOG_MAX: 1_000_000 },
  search: { FNLOOM_SEARCH_RRF_K: 60, FNLOOM_SEARCH_DEPTH: 4 },
  review: { FNLOOM_REVIEW_SYSTEMS: false, FNLOOM_GRANTS: 'log', FNLOOM_REFUSALS_PAUSE: 5, FNLOOM_REFUSALS_WINDOW: 60_000 },
};

/** A launcher for rigs that never start processes. */
const noLauncher: ProcessStarter = { launch: () => { throw new Error('the rig starts no processes'); } };

/**
 * The system side over fakes, with a running hub link server. `unknownKeys` is what that server does with a call's
 * top-level keys it doesn't know: the hub's own (`'strip'`, link protocol 2), or ayepi's default (`'reject'`, a 0.11 hub).
 */
export async function linkRig(options: { publicUrl?: string; review?: Partial<SystemsSettings['review']>; link?: Partial<SystemsSettings['link']>; unknownKeys?: UnknownKeys } = {}) {
  const store = await testStore();
  const bus = new RecordingBus();
  const { log, records } = memoryLog();
  const time = { now: 1_000_000 };
  const clock = () => time.now;
  const content = new MemoryContent();
  const vault = new AesSecretVault({ store, box: new SecretBox('a-key-that-is-long-enough-for-the-hub-0123'), clock });
  const settings: SystemsSettings = {
    ...RIG_SETTINGS,
    ...(options.publicUrl === undefined ? {} : { packaging: { ...RIG_SETTINGS.packaging, FNLOOM_PUBLIC_URL: options.publicUrl } }),
    review: { ...RIG_SETTINGS.review, ...options.review },
    link: { ...RIG_SETTINGS.link, ...options.link },
  };
  const systems = buildSystems({
    store, bus, log, clock, settings, launcher: noLauncher, content: () => content, secrets: () => vault,
    tokens: new JwtSystemTokens({ secret: 's'.repeat(32), ttl: 60_000 }),
  });
  const app = server(spec({ endpoints: {} }), [], { peers: systems.connections.peers, unknownKeys: options.unknownKeys ?? 'reject' });
  await createPluginHost(app).install(systems.plugin);
  return { ...systems, links: systems.connections, store, bus, log, records, time, app, content, vault };
}

export type LinkRig = Awaited<ReturnType<typeof linkRig>>;

/** What a fake system answers, set per test. */
export interface FakeBehaviour {
  describe: (kind: string, payload: unknown) => { problems: string[]; description?: KindDescription };
  roots: ResourceRoot[];
  read: (uri: string) => ResourceRead;
  content: (offset: number, length: number) => string;
  sections: Section[];
  /** Embeddings, for its providers' `providerEmbed` (an image comes as its URL). */
  embed: (texts: string[]) => number[][];
  /** Which of a provider's models it serves now (`providerModels`). */
  models: (provider: string) => ProviderModelsResult;
  /** Applying a pushed config (what a real system does in `configured`). */
  configure: (config: ConfigValue) => void;
}

/** A system connecting to the rig's hub over an in-process socket. */
export class FakeSystem {
  readonly keys: StoredKeyPair;
  readonly name: SystemName;
  /** The instance it says it is. */
  instance: InstanceName = MAIN_INSTANCE;
  /** This process start: change it to look like a restart. */
  boot = 'b-1';
  version = '1.0.0';
  manifest: Manifest;
  readonly sdk: ApiClient<HubLinkSpec>;
  readonly behaviour: FakeBehaviour = {
    describe: () => ({ problems: ['no kinds here'] }),
    roots: [],
    read: (uri) => ({ stat: { uri: ResourceUriOf(uri), name: uri, type: 'file', version: 'v1' }, text: { inline: '' } }),
    content: () => '',
    sections: [],
    embed: (texts) => texts.map(() => [0, 1, 0]),
    models: () => ({ listed: false }),
    configure: () => undefined,
  };
  readonly paired: string[] = [];
  /** An auto-pair secret it brings in every hello. */
  autoPair: AutoPairProof | undefined;
  /** How many instances it says it runs (its `system.json`), in every hello; absent says nothing. */
  instances: InstanceMode | undefined;
  /** `worker`: it says it is a worker replica. */
  role: 'worker' | undefined;
  /** The link protocols and SDK version it says in its hello (default: this code's protocol, no range, no SDK). */
  speaks: { protocol?: number; protocols?: { min: number; max: number }; sdk?: string } = {};
  readonly configured: Array<ConfigValue & { previous?: unknown }> = [];
  readonly events: SystemEvent[] = [];
  /** The record changes the hub sent it (`recordChanged`). */
  readonly recordChanges: RecordChange[] = [];
  /** The hub events the hub pushed it (`hubEvents`), batch by batch. */
  readonly hubEvents: HubEventsBatch[] = [];
  /** Set to fail the next `hubEvents` batches (a handler that throws), so the hub sends them again. */
  failHubEvents = 0;
  /** Which of its declared events the hub said are on (`eventsOn`), in order. */
  readonly eventsOn: string[][] = [];
  readonly stops: StopReason[] = [];
  /** How many times the hub asked it to get ready for an export. */
  exports = 0;
  /** Set to refuse exports as not ready (the SDK's answer when `lifecycle.exporting` fails). */
  exportRefused: string | undefined;
  /** The data folder it says it uses when asked for an export. */
  dataDir = '';
  readonly watched: string[][] = [];
  conn: WsConn | null = null;
  /** The hub's server: only its socket side is used. */
  readonly #app: Serves;
  #deliver: (frame: string) => void = () => undefined;
  readonly #states = new Set<(state: 'closed' | 'connecting' | 'open') => void>();
  #host = 'hub';
  #from = '10.0.0.7';

  constructor(app: Serves, name: string, manifest: Manifest, keys: StoredKeyPair = makeKeyPair()) {
    this.#app = app;
    this.name = SystemName.parse(name);
    this.manifest = manifest;
    this.keys = keys;
    const b = this.behaviour;
    const notHere = (): never => { throw new Error('not served in this test'); };
    const local = server(systemLinkSpec, [implement(systemLinkSpec).handlers({
      paired: ({ data }) => { this.paired.push(data.pairing); },
      check: ({ data }) => b.describe(data.kind, data.payload),
      roots: () => b.roots,
      read: ({ data }) => b.read(data.uri),
      stat: ({ data }) => ({ stat: b.read(data.uri).stat }),
      list: () => ({ items: [] }),
      sections: () => b.sections,
      content: ({ data }) => ({ chunk: b.content(data.offset, data.length) }),
      watch: ({ data }) => { this.watched.push(data.uris); },
      providerEmbed: ({ data }) => ({ vectors: b.embed(data.inputs.map((input) => (typeof input === 'string' ? input : input.image))) }),
      providerModels: ({ data }) => b.models(data.provider),
      event: ({ data }) => { this.events.push(data); },
      recordChanged: ({ data }) => { this.recordChanges.push(data); },
      hubEvents: ({ data }) => {
        if (this.failHubEvents > 0) { this.failHubEvents -= 1; throw new Error('a handler failed'); }
        this.hubEvents.push(data);
      },
      eventsOn: ({ data }) => { this.eventsOn.push(data.on); },
      queryValidate: notHere,
      queryRun: notHere,
      configure: ({ data }) => { this.configured.push(data); b.configure(data); },
      stop: ({ data }) => { this.stops.push(data.reason); },
      export: () => {
        this.exports += 1;
        if (this.exportRefused !== undefined) { throw reject(500, EXPORT_NOT_READY, this.exportRefused); }
        return { data: this.dataDir };
      },
      run: notHere, control: notHere, undo: notHere, handler: notHere, child: notHere, deadline: notHere, context: notHere, hook: notHere, mentions: notHere,
      mentionHover: notHere, mentionText: notHere, action: notHere, configAction: notHere, form: notHere, restart: notHere,
      validate: notHere, preview: notHere, flags: notHere, claims: notHere, checkArgs: notHere, estimate: notHere, providerChat: notHere, providerDecide: notHere, connectStart: notHere, connectFinish: notHere, disconnect: notHere, connectAccount: notHere, sourceList: notHere, sourceRead: notHere, sourceChoices: notHere, sourceWatch: notHere,
      storeProbe: notHere, storeMove: notHere, storeMoveEnd: notHere, storeDiscard: notHere,
    })]);
    const ws: ClientWs = {
      send: (frame) => { if (this.conn !== null) { void this.#app.ws.message(this.conn, frame); } },
      onMessage: (cb) => { this.#deliver = cb; },
      onState: (cb) => { this.#states.add(cb); return () => void this.#states.delete(cb); },
    };
    this.sdk = client<HubLinkSpec>({ baseUrl: 'http://hub', manifest: hubLinkSpec, ws, serve: local, prefer: 'ws' });
  }

  /** The host it dials the hub at (what a pairing link is built from). */
  dialing(host: string): this {
    this.#host = host;
    return this;
  }

  /** The address its socket says it comes from (`X-Forwarded-For`, read only while the hub trusts a proxy). */
  from(address: string): this {
    this.#from = address;
    return this;
  }

  /** Open the socket. */
  open(): void {
    const opened = this.#app.ws.open((frame) => { if (this.conn === opened) { this.#deliver(frame); } }, new Request(`http://${this.#host}/link`, { headers: { 'x-forwarded-for': this.#from } }));
    this.conn = opened;
    for (const cb of this.#states) { cb('open'); }
  }

  /** Drop the socket; both sides see it close. */
  drop(): void {
    const conn = this.conn;
    this.conn = null;
    for (const cb of this.#states) { cb('connecting'); }
    if (conn !== null) { this.#app.ws.close(conn); }
  }

  hello(pairingToken?: string): Promise<HelloReply> {
    return this.sdk.call('hello', {
      protocol: LINK_PROTOCOL, ...this.speaks, name: this.name, version: this.version, instance: this.instance, boot: this.boot, publicKey: this.keys.publicKey,
      manifestHash: this.manifest.hash, contractHash: this.manifest.hash, ...(pairingToken === undefined ? {} : { pairingToken }), ...(this.autoPair === undefined ? {} : { autoPair: this.autoPair }),
      ...(this.instances === undefined ? {} : { instances: this.instances }), ...(this.role === undefined ? {} : { role: this.role }),
    });
  }

  /** Say hello and, given a challenge, prove the key. Returns the welcome, or the pairing reply. */
  async connect(pairingToken?: string): Promise<Welcome | Extract<HelloReply, { kind: 'pairing' }>> {
    if (this.conn === null) { this.open(); }
    const reply = await this.hello(pairingToken);
    if (reply.kind === 'pairing') { return reply; }
    const welcome = await this.sdk.call('prove', { signature: signNonce(this.keys.privateKey, reply.nonce) });
    // kept as the SDK keeps it, so the next hello brings it
    if (welcome.autoPair !== undefined) { this.autoPair = { id: welcome.autoPair.id, secret: welcome.autoPair.secret }; }
    return welcome;
  }

  /** Connect and, when the welcome asks for it, send the manifest. */
  async start(): Promise<Welcome> {
    const welcome = await this.connect();
    if (!('limits' in welcome)) { throw new Error(`${this.name} is not paired`); }
    if (welcome.sendManifest) { await this.sdk.call('manifest', this.manifest); }
    await settle();
    return welcome;
  }

  resourcesChanged(changes: ResourceChange[]): Promise<void> {
    return this.sdk.call('resourcesChanged', { changes });
  }
}

/** A resource URI from a test string. */
function ResourceUriOf(uri: string): `${string}://${string}` {
  const at = uri.indexOf('://');
  if (at < 0) { throw new Error(`not a uri: ${uri}`); }
  return `${uri.slice(0, at)}://${uri.slice(at + 3)}`;
}

/** Pair a fake system directly (as an admin approving it would) so a test can start from a known instance. */
export async function pairDirectly(rig: LinkRig, system: FakeSystem): Promise<void> {
  await rig.pairing.pairInstalled({ system: system.name, instance: system.instance }, system.keys.publicKey, system.version, ADMIN);
}

/** Content kept in memory, by hash (the content store the rig's packages read zips from and write exports to). */
export class MemoryContent implements PackageContent {
  readonly #bytes = new Map<string, { bytes: Uint8Array; mime: string }>();

  put(bytes: Uint8Array, mime: string): Promise<ContentRef> {
    const hash = sha256(bytes);
    this.#bytes.set(hash, { bytes, mime });
    return Promise.resolve({ hash, size: bytes.length, mime });
  }

  open(hash: string): ReturnType<PackageContent['open']> {
    const found = this.#bytes.get(hash);
    if (found === undefined) { return Promise.resolve(undefined); }
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => { controller.enqueue(found.bytes); controller.close(); } });
    return Promise.resolve({ stream, size: found.bytes.length, mime: found.mime });
  }

  /** The bytes under a ref. */
  bytes(ref: ContentRef): Uint8Array {
    const found = this.#bytes.get(ref.hash);
    if (found === undefined) { throw new Error(`no content ${ref.hash}`); }
    return found.bytes;
  }
}

/** A system.json for a test package. */
export function systemJson(name: string, version: string, extra: Partial<SystemPackageManifest> = {}): SystemPackageManifest {
  return {
    format: 1, name: SystemName.parse(name), version, description: `The ${name} system.`, protocol: LINK_PROTOCOL,
    server: { entry: 'server/main.ts', external: {} }, instances: 'one', runsOn: 'anywhere', ...extra,
  };
}

/** A process the test ends by hand. */
export class FakeProcess implements SupervisedProcess {
  readonly pid: number;
  readonly exited: Promise<ProcessExit>;
  killed = false;
  #end: (exit: ProcessExit) => void = () => undefined;

  readonly command: SystemCommand;

  constructor(command: SystemCommand, pid: number) {
    this.command = command;
    this.pid = pid;
    this.exited = new Promise((resolve) => { this.#end = resolve; });
  }

  exit(code: number, output = ''): void { this.#end({ code, output }); }
  kill(): void { this.killed = true; this.exit(143, 'killed'); }
}

/** A network gate that only keeps what it was told: for tests of the supervisor's other work. */
export class FakeGate implements NetworkGate {
  allow: readonly string[];
  readonly url: string;
  closed = false;

  constructor(allow: readonly string[], url: string) {
    this.allow = allow;
    this.url = url;
  }
  start(): Promise<string> { return Promise.resolve(this.url); }
  setAllowed(allow: readonly string[]): void { this.allow = [...allow]; }
  close(): Promise<void> { this.closed = true; return Promise.resolve(); }
}

/** A supervisor network of fake gates, granting no hosts; keeps the gates it opened. */
export class FakeNetwork implements SupervisorNetwork {
  readonly gates: FakeGate[] = [];
  hosts(): Promise<readonly string[]> { return Promise.resolve([]); }
  gate(allow: readonly string[]): FakeGate {
    const gate = new FakeGate(allow, `http://127.0.0.1:${String(9000 + this.gates.length)}`);
    this.gates.push(gate);
    return gate;
  }
  refused(): Promise<void> { return Promise.resolve(); }
  onChange(): void { /* grants never change here */ }
}

/** Records what it launches; tests end the processes. */
export class FakeLauncher implements ProcessStarter {
  readonly launched: FakeProcess[] = [];
  launch(command: SystemCommand): FakeProcess {
    const process = new FakeProcess(command, 100 + this.launched.length);
    this.launched.push(process);
    return process;
  }
  get last(): FakeProcess {
    const last = this.launched.at(-1);
    if (last === undefined) { throw new Error('nothing launched'); }
    return last;
  }
}
