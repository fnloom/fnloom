/**
 * The hub's side of the system link for what this module answers: the handshake (`hello`, `prove`, `pairingInfo`),
 * the contract (`manifest`, `patch`), resource changes (`resourcesChanged`), the fleet, logs (`log`) and what a host refused for a system it hosts (`reportRefusal`) (reads checked
 * as a person are `reads.ts`), plus the `linkSession` guard every endpoint after the handshake runs behind. `linkPlugin` packages them as
 * an `@ayepi/plugin` over `LINK_SPEC` (this module's slice of `hubLinkSpec`; it binds `linkSession` once for every
 * slice); boot installs it on the hub link server, which must be made with `{ peers: PeerLinkService.peers }`.
 *
 * The handshake: `hello` whose key matches a paired instance of the system gets a nonce to sign; anything else starts
 * pairing, unless it brings an auto-pair secret (`link/auto-pair.ts`): a good one gets a nonce to sign with the hello's
 * new key, and proving it re-keys the instance and rotates the secret. `prove` checks the signature, makes the socket that instance's connection, and welcomes it with the name
 * it is known as, its config, why it is starting, an HTTP token, whether to send its manifest, and the link's limits.
 * Where a socket comes from is `clientAddress` (its own address unless the admin trusts a proxy); asking to pair, with
 * a code or an auto-pair secret, is rate limited by it (`PairingLimits`), and the gate (`LinkGate`) hears of each
 * hello and of each socket linked.
 */
import { rememberHello } from '../updates/system-facts.ts';
import { namedCalls } from '../metrics/loop.ts';
import { reject as refuse, spec, type HandlerFor, type ImplFor, type WsConn } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import { telemetry } from '@ayepi/otel/server';
import { plugin } from '@ayepi/plugin';
import { HUB_FEATURES, MAIN_INSTANCE, agreedProtocol, hubLinkSpec, type InstanceRecord, LINK_PROTOCOLS, linkSession, protocolText, linkTel, type AutoPairGrant, type CapabilityName, type Hello, type InstanceRef, type LinkLimits, type LinkSession, type Welcome } from '@fnloom/core';
import type { Catalog } from '../catalog/index.ts';
import { messageOf } from '../catalog/scope.ts';
import type { StoreConfigService } from './config.ts';
import type { PeerLinkService } from './connections.ts';
import type { ResourceRouter, SystemTokens } from './index.ts';
import { isPublicKey, randomToken, verifyNonce } from './keys.ts';
import type { SystemOutput } from './output.ts';
import { autoPairRefused, type AutoPairMatch, type AutoPairService } from './auto-pair.ts';
import type { PairingLimits, StorePairingService } from './pairing.ts';
import type { LinkGate } from './gate.ts';
import type { InstanceKeeper } from './status.ts';
import { maskSecrets } from './config-secrets.ts';
import { Serial } from '../catalog/serial.ts';
import type { SystemGrantGuard } from './grants.ts';
import type { SystemLifecycle } from './lifecycle.ts';
import type { EventBus } from '../bus.ts';
import type { SystemStores } from '../stores/service.ts';

const endpoints = hubLinkSpec.endpoints;

/** The slice of `hubLinkSpec` this module answers: the same endpoint objects, so its types are the spec's. */
export const LINK_SPEC = spec({
  endpoints: {
    hello: endpoints.hello, prove: endpoints.prove, pairingInfo: endpoints.pairingInfo, manifest: endpoints.manifest, patch: endpoints.patch,
    resourcesChanged: endpoints.resourcesChanged, log: endpoints.log,
    fleet: endpoints.fleet, reportRefusal: endpoints.reportRefusal, instanceConnect: endpoints.instanceConnect,
  },
});
export type LinkSpec = typeof LINK_SPEC;
export type LinkEndpoint = keyof LinkSpec['endpoints'];

/** The handlers for those endpoints. */
export type LinkHandlers = { [K in LinkEndpoint]: HandlerFor<LinkSpec, LinkSpec['endpoints'][K]> };

/** What the handshake and its handlers need. */
export interface LinkHandlerOptions {
  readonly log: Logger;
  readonly clock: () => number;
  readonly catalog: Catalog;
  readonly links: PeerLinkService;
  readonly pairing: StorePairingService;
  readonly autoPairs: AutoPairService;
  readonly config: StoreConfigService;
  readonly instances: InstanceKeeper;
  readonly tokens: SystemTokens;
  readonly resources: ResourceRouter;
  readonly limits: LinkLimits;
  /** Where each system's lines go for the admin page. */
  readonly output: SystemOutput;
  /** Build 7: contract changes of a live system wait for review. */
  readonly lifecycle: Pick<SystemLifecycle, 'contractChanged' | 'noteClients'>;
  /** Build 7: what a system may do through the hub, checked before every endpoint. */
  readonly grants: Pick<SystemGrantGuard, 'check' | 'refused'>;
  /** Build 9: told when an instance changes how people connect to it (who may use which fns changes with it). */
  readonly bus: Pick<EventBus, 'publish'>;
  /** Where a socket comes from (`clientAddress`: the socket's own address unless the admin trusts a proxy). */
  readonly address: (req: Request) => Promise<string>;
  /** How often an address (and everyone) may ask to pair, with a code or an auto-pair secret. */
  readonly pairingLimits: Pick<PairingLimits, 'check'>;
  /** Counts and times sockets until they are linked. */
  readonly gate?: Pick<LinkGate, 'helloed' | 'linked'>;
  /** Where each instance's store lives, told in its welcome. */
  readonly stores?: Pick<SystemStores, 'welcome' | 'welcomeReplica'>;
  /** Whether this hub has a capability on; a manifest that needs one it hasn't (`Manifest.capability`) is refused. */
  readonly has?: (capability: CapabilityName) => boolean;
}


/**
 * The web origin a socket reached the hub at: the `Host` it dialed, with `http` for `ws` and `https` for `wss` (or
 * what a proxy says it was), so a pairing link opens from wherever the system could reach the hub.
 */
export function originOf(conn: WsConn): string {
  const url = new URL(conn.req.url);
  const host = conn.req.headers.get('x-forwarded-host') ?? conn.req.headers.get('host') ?? url.host;
  const forwarded = conn.req.headers.get('x-forwarded-proto');
  const secure = forwarded === null ? url.protocol === 'wss:' || url.protocol === 'https:' : forwarded === 'https' || forwarded === 'wss';
  return `${secure ? 'https' : 'http'}://${host}`;
}

/** The handshake and the hub link handlers of this module. */
export class LinkHandshake {
  readonly #options: LinkHandlerOptions;
  /** Sockets that said hello with a known key (or a good auto-pair secret) and were sent a nonce. */
  /** Manifest and patch imports, one at a time. */
  readonly #imports = new Serial();
  readonly #challenges = new Map<WsConn, { hello: Hello; ref: InstanceRef; nonce: string; autoPair?: AutoPairMatch }>();

  constructor(options: LinkHandlerOptions) {
    this.#options = options;
    options.links.peers.onClose((peer) => void this.#challenges.delete(peer.conn));
    options.links.onChange((change) => {
      if (change.connected) { return; }
      options.instances.sync(change, { lastSeenAt: options.clock() }).catch((error: unknown) => {
        options.log.error('link.disconnect.sync.failed', { system: change.system, instance: change.instance, error: messageOf(error) });
      });
    });
  }

  /** The `linkSession` guard: refuses a socket that hasn't finished the handshake, and gives handlers `link`. */
  readonly guard: ImplFor<typeof linkSession> = async (io) => {
    const conn = io.ws?.conn;
    const session = conn === undefined ? undefined : this.#options.links.session(conn);
    if (session === undefined) { throw refuse(401, 'NOT_LINKED', 'say hello and prove your key first'); }
    if (io.route.kind === 'endpoint') { await this.#options.grants.check(session, io.route.name, io.body); }
    return io.next({ link: session });
  };

  /** The handlers, to install on the hub link server. */
  handlers(): LinkHandlers {
    const { catalog, resources, log, pairing, links } = this.#options;
    return {
      hello: ({ data, conn }) => this.#hello(data, conn),
      prove: ({ data, conn }) => this.#prove(data.signature, conn),
      pairingInfo: async ({ data, conn }) => {
        const peer = conn === undefined ? undefined : links.peer(conn);
        if (peer === undefined) { throw refuse(400, 'NOT_A_LINK', 'pairing info must come over the link socket'); }
        await pairing.info(data, peer);
      },
      manifest: async ({ data, link }) => {
        if (data.name !== link.system) { throw refuse(403, 'WRONG_SYSTEM', `this link is ${link.system}, not ${data.name}`); }
        // a system of an edition this hub doesn't have (Pro, Enterprise) isn't taken in: its kinds and pages stay locked
        if (data.capability !== undefined && this.#options.has?.(data.capability) !== true) {
          this.#options.log.warn('link.system.locked', { system: link.system, capability: data.capability });
          throw refuse(403, 'EDITION_NEEDED', `${data.name} needs ${data.capability}, which this hub's edition doesn't include. Add the license that turns it on in Settings › License.`);
        }
        const report = await this.#imported(link, () => catalog.importManifest(data, link.instance));
        await this.#contractChanged(link, report.refused.length === 0 ? data.hash : '', { description: data.description, about: data.about, version: data.version });
        if (data.resources) { await resources.refresh(link.system, link.instance); }
        return report;
      },
      patch: async ({ data, link }) => {
        const report = await this.#imported(link, () => catalog.importPatch(link.system, data, link.instance));
        await this.#contractChanged(link, report.refused.length === 0 ? data.hash : '', {});
        // its resource roots changed: ask for them again
        if (data.roots === true) { await resources.refresh(link.system, link.instance); }
        return report;
      },
      resourcesChanged: ({ data, link }) => { resources.changed(link, data.changes); },
      fleet: async ({ link }) => {
        const [rows, types] = await Promise.all([this.#options.instances.of(link.system), catalog.typesOf(link.system)]);
        return rows.filter((row) => row.status !== 'removed').map((row) => ({
          instance: row.instance, description: row.description, online: this.#options.links.connection(link.system, row.instance) !== undefined,
          config: row.config === undefined ? null : maskSecrets(row.config.value),
          types: types.filter((type) => type.instance === row.instance).map((type) => ({ name: type.name, description: type.description })),
        }));
      },
      reportRefusal: async ({ data, link }) => {
        const hosted = await this.#options.instances.get(data.instance);
        const host = hosted?.host?.host;
        if (host === undefined || host.system !== link.system || host.instance !== link.instance) {
          throw refuse(403, 'NOT_YOUR_HOSTED', `${data.instance.system}/${data.instance.instance} is not hosted by ${link.system}/${link.instance}`);
        }
        await this.#options.grants.refused(data.instance, { rule: data.rule, attempt: data.attempt, detail: data.detail });
      },
      // build 9: how people connect to this instance (an instance-scoped `connect` system), kept on its row
      instanceConnect: async ({ data, link }) => {
        await this.#options.instances.sync(link, { connect: data });
        log.info('instance.connect.set', { system: link.system, instance: link.instance, flow: data.flow?.flow ?? 'none', share: data.share });
        this.#options.bus.publish('capabilities.changed', {});
      },
      log: ({ data, link }) => {
        // one kept while the hub couldn't be reached says when it was logged
        const late = data.at === undefined ? {} : { loggedAt: new Date(data.at).toISOString() };
        log.log(data.level, data.key, { system: link.system, instance: link.instance, ...data.fields, ...late });
        this.#options.output.logged({ system: link.system, instance: link.instance }, data);
      },
    };
  }

  /**
   * Import a manifest or patch and hand the move to the lifecycle, one import at a time, so two instances sending at
   * once each compare against the contract the other left (and no change is lost or counted twice).
   */
  #imported<T>(link: LinkSession, importIt: () => Promise<T>): Promise<T> {
    const { catalog, lifecycle } = this.#options;
    return this.#imports.run(async () => {
      const before = await catalog.manifest(link.system);
      const report = await importIt();
      await lifecycle.contractChanged(link.system, before, await catalog.manifest(link.system));
      // the events module catalogs what the contract emits and tells the system which are on
      this.#options.bus.publish('system.contract', { system: link.system, instance: link.instance });
      return report;
    });
  }

  async #hello(hello: Hello, conn: WsConn | undefined): Promise<Awaited<ReturnType<LinkHandlers['hello']>>> {
    const peer = conn === undefined ? undefined : this.#options.links.peer(conn);
    if (conn === undefined || peer === undefined) { throw refuse(400, 'NOT_A_LINK', 'hello must come over the link socket'); }
    this.#options.gate?.helloed(conn);
    // a system whose link protocols this hub doesn't speak is told so (and why), never left half-connected
    if (agreedProtocol(hello) === undefined) {
      const theirs = protocolText(hello.protocols ?? { min: hello.protocol, max: hello.protocol });
      const ours = protocolText(LINK_PROTOCOLS);
      this.#options.log.warn('link.protocol.refused', { system: hello.name, theirs, ours, sdk: hello.sdk ?? null });
      throw refuse(426, 'LINK_PROTOCOL', `${hello.name} speaks link protocol ${theirs}; this hub speaks ${ours}. Rebuild it with an @fnloom/sdk that matches this hub.`);
    }
    if (!isPublicKey(hello.publicKey)) { throw refuse(400, 'BAD_KEY', 'the public key must be Ed25519, SPKI DER in base64'); }
    const known = await this.#options.pairing.known(hello);
    if (known !== undefined) { return this.#challenge(conn, { hello, ref: known.instance }); }
    const address = await this.#options.address(conn.req);
    const limits = this.#options.pairingLimits;
    // asking to pair is counted; a token is an admin's say-so, so only a refused one counts (a bundled hub's systems
    // pair with tokens from one address at once), and none is tried once the address has no requests left
    const byToken = hello.pairingToken !== undefined && hello.autoPair === undefined;
    await limits.check(address, hello.name, byToken ? 0 : 1);
    if (hello.autoPair !== undefined) {
      const match = await this.#options.autoPairs.check(hello.autoPair, hello.name, address);
      const existing = await this.#options.instances.get(match.secret);
      // an instance an admin removed stays removed: its secret is refused like any other that can't be used
      if (existing?.status === 'removed') { throw autoPairRefused(); }
      return this.#challenge(conn, { hello, ref: { system: match.secret.system, instance: match.secret.instance }, autoPair: match });
    }
    if (!byToken) { return this.#options.pairing.start(hello, { address, origin: originOf(conn), peer }); }
    try {
      return await this.#options.pairing.start(hello, { address, origin: originOf(conn), peer });
    } catch (error) {
      await limits.check(address, hello.name);
      throw error;
    }
  }

  /** Send a socket a nonce to sign, remembering what it proves. */
  #challenge(conn: WsConn, challenge: { hello: Hello; ref: InstanceRef; autoPair?: AutoPairMatch }): { kind: 'challenge'; nonce: string } {
    const nonce = randomToken();
    this.#challenges.set(conn, { ...challenge, nonce });
    return { kind: 'challenge', nonce };
  }

  async #prove(signature: string, conn: WsConn | undefined): Promise<Welcome> {
    const { links, catalog, instances, config, tokens, limits, clock, log, autoPairs, pairing } = this.#options;
    const challenge = conn === undefined ? undefined : this.#challenges.get(conn);
    if (conn === undefined || challenge === undefined) { throw refuse(400, 'NO_CHALLENGE', 'say hello first'); }
    this.#challenges.delete(conn);
    const { hello, nonce, ref } = challenge;
    // with an auto-pair secret the hello's own key signs, and becomes the instance's key; else the paired key must
    const signer = challenge.autoPair === undefined ? (await instances.get(ref))?.publicKey : hello.publicKey;
    if (signer === undefined || !verifyNonce(signer, nonce, signature)) {
      log.warn('link.prove.refused', { system: hello.name, instance: ref.instance });
      throw refuse(401, 'BAD_SIGNATURE', 'the signature does not match the paired key');
    }
    // what it speaks, for the update check's facts
    rememberHello(hello.name, hello);
    let autoPair: AutoPairGrant | undefined;
    if (challenge.autoPair === undefined) {
      autoPair = await autoPairs.deliver(ref, hello.autoPair);
    } else {
      // rotate first: should re-keying fail, the secret it brought stays good as the previous one
      autoPair = await autoPairs.rotate(challenge.autoPair);
      await pairing.autoPaired(ref, hello, await this.#options.address(conn.req), challenge.autoPair.secret.createdBy);
    }
    // an update of a hosted instance re-pairs with its key, so its host's approved install is recorded here
    if (hello.contractHash !== undefined) { await pairing.rehosted(ref, hello.contractHash); }
    const record = await instances.get(ref);
    if (record === undefined) { throw refuse(401, 'BAD_SIGNATURE', 'the signature does not match the paired key'); }
    // an instance an admin turned off (or a worker replica of one) stays unlinked until it is turned on
    const replicaOf = record.installed?.replicaOf;
    const base = replicaOf === undefined ? record : await instances.get({ system: ref.system, instance: replicaOf });
    if (record.off !== undefined || base?.off !== undefined) {
      log.info('link.prove.off', { system: ref.system, instance: ref.instance });
      throw refuse(403, 'INSTANCE_OFF', `${ref.system}@${ref.instance} is turned off by an admin; it can connect once an admin turns it on`);
    }
    const first = record.lastSeenAt === undefined;
    const upgradedFrom = !first && record.version !== hello.version ? record.version : undefined;
    const manifest = await catalog.manifest(hello.name);
    const sendManifest = manifest === undefined || record.manifestHash !== hello.manifestHash;
    const session: LinkSession = { ...ref, boot: hello.boot };
    // where its store lives, kept for the connection before it can ask to open one
    // a worker replica reads the store of the instance it is a replica of
    const store = hello.role === 'worker' ? await this.#replicaStore(record) : await this.#options.stores?.welcome(record);
    // a system built with an older SDK is sent only what its link protocol has
    const protocol = agreedProtocol(hello);
    links.establish(conn, session, hello.role, protocol, hello.features ?? []);
    this.#options.gate?.linked(conn);
    await instances.sync(ref, {
      version: hello.version, lastSeenAt: clock(), address: await this.#options.address(conn.req),
      ...(hello.sdk === undefined ? {} : { sdk: hello.sdk }), ...(protocol === undefined ? {} : { protocol }),
      // the machine it runs on: its description when an admin wrote none
      ...(hello.machine === undefined ? {} : { machine: hello.machine }),
    });
    // a system that says how many copies it runs (`system.json`) keeps it on its row, for the admin pages
    const system = await instances.syncSystem(ref.system, hello.instances === undefined ? {} : { instances: hello.instances });
    const own = sendManifest ? await config.current(ref.system, ref.instance) : await config.applyPending(ref, system.actor);
    // a worker replica with no config of its own runs on the system's default instance's
    const current = own ?? (hello.role === 'worker' ? await config.current(ref.system, await instances.defaultOf(ref.system) ?? MAIN_INSTANCE) : undefined);
    return {
      instance: ref.instance,
      ...(current === undefined ? {} : { config: current }),
      start: { first, ...(upgradedFrom === undefined ? {} : { upgradedFrom }) },
      token: tokens.issue(session),
      sendManifest,
      limits,
      ...(autoPair === undefined ? {} : { autoPair }),
      ...(store === undefined ? {} : { store }),
      ...(protocol === undefined ? {} : { protocol }),
      // what this hub has beyond the protocol: a system emits and listens to events only on a hub that says so
      features: [...HUB_FEATURES],
    };
  }

  /** A worker replica's store: the one of the instance it is a replica of (its installed `replicaOf`, else the default). */
  async #replicaStore(record: InstanceRecord) {
    const { instances, stores } = this.#options;
    if (stores === undefined) return undefined;
    const of = record.installed?.replicaOf ?? await instances.defaultOf(record.system) ?? MAIN_INSTANCE;
    const base = of === record.instance ? undefined : await instances.get({ system: record.system, instance: of });
    return base === undefined ? stores.welcome(record) : stores.welcomeReplica(record, base);
  }

  /**
   * After a contract import: keep the hash the instance's contract matched (blank when something was refused, so it
   * is sent again), the system's description and newest version, and apply a config waiting for the contract.
   */
  async #contractChanged(link: LinkSession, manifestHash: string, change: { description?: string; about?: string | undefined; version?: string }): Promise<void> {
    const { instances, config, catalog } = this.#options;
    const contract = (await catalog.manifest(link.system))?.hash;
    await instances.sync(link, { manifestHash, ...(contract === undefined ? {} : { contract }), ...(change.version === undefined ? {} : { version: change.version }) });
    const system = await instances.syncSystem(link.system, { manifestHash, ...change });
    await config.applyPending(link, system.actor);
    await this.#options.lifecycle.noteClients(link.system);
  }
}

/**
 * The link module as an `@ayepi/plugin`: its slice of the hub link, request telemetry (`linkTel`, bound once for every
 * slice; progress and forwarded log lines stay quiet), the `linkSession` guard and the handlers.
 */
export function linkPlugin(handshake: LinkHandshake, options: Pick<LinkHandlerOptions, 'log' | 'clock'>) {
  const { log, clock } = options;
  return plugin({ name: 'link', spec: LINK_SPEC, state: () => handshake })
    .middleware(telemetry.server(linkTel, {
      logger: log, logWith: namedCalls('link', (add, inner) => log.logWith(add, inner)), now: clock,
      response: { status: true, duration: true, error: true },
      overrides: { progress: { request: false, response: false }, log: { request: false, response: false } },
    }))
    .middleware(linkSession, () => handshake.guard)
    .handlers(() => handshake.handlers());
}
