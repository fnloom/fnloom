/**
 * The hub link endpoints that hand a system the hub's shared services, as one plugin: content (`upload` in base64
 * chunks, `content` read back in chunks), session state (`stateGet`, `stateSet`, only the fields the owner
 * declared), settings (`setting`, the value for the run's user) and attachments (`attach`, onto the run's
 * assistant message, the data checked against the attachment's type first), and named types (`types`, a set of
 * qualified type names and every type they reference, so a system can load what another system declared), and a word
 * to the admins (`notifyAdmins`).
 *
 * Everything runs behind `linkSession` (bound by the link plugin), so `link` is the system asking.
 */
import { reject as refuse, spec } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import {
  hubLinkSpec, instanceLabel, type ActorId, type AdminNotice, type AttachmentDecl, type ContentRef, type Json, type KindFnShape, type Link, type LinkSession, type QualifiedName, type Run, type RunId, type StateOwner, type TypeDefinitions,
} from '@fnloom/core';
import type { AccessScope } from '../access/index.ts';
import type { ContentStore } from '../api/index.ts';
import { typeDefinitions } from '../catalog/definitions.ts';
import type { Catalog } from '../catalog/index.ts';
import type { AttachedPart, StateService } from '../chat/index.ts';
import { runIsOf, type LinkHandler } from '../execution/link-handlers.ts';
import type { EventBus } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import { askingOf } from './reads.ts';

const endpoints = hubLinkSpec.endpoints;

/** The slice of `hubLinkSpec` these services answer: the same endpoint objects, so its types are the spec's. */
export const SERVICES_SPEC = spec({
  endpoints: {
    upload: endpoints.upload, content: endpoints.content, stateGet: endpoints.stateGet, stateSet: endpoints.stateSet,
    setting: endpoints.setting, attach: endpoints.attach, types: endpoints.types, fnShape: endpoints.fnShape, notifyAdmins: endpoints.notifyAdmins,
  },
});

/** An endpoint these services answer. */
export type ServiceEndpoint = keyof (typeof SERVICES_SPEC)['endpoints'];

/** What the services read from the catalog. */
export interface ServiceCatalog extends Pick<Catalog, 'check' | 'typeClosure' | 'type' | 'fn'> {
  /** An attachment's declaration, if a system declares it. */
  attachment(name: QualifiedName): Promise<AttachmentDecl | undefined>;
}

/** The services' view of the catalog. */
export function serviceCatalog(catalog: Catalog): ServiceCatalog {
  return {
    attachment: async (name) => (await catalog.entries('attachments')).find((entry) => entry.name === name)?.decl,
    check: (system, type, value) => catalog.check(system, type, value),
    typeClosure: (names) => catalog.typeClosure(names),
    type: (name) => catalog.type(name),
    fn: (name) => catalog.fn(name),
  };
}

/** What the services read. Each is looked up when a call arrives, so the plugin can be made before the modules are. */
export interface LinkServiceDeps {
  readonly store: () => HubStore;
  readonly catalog: () => ServiceCatalog;
  readonly content: () => Pick<ContentStore, 'put' | 'has' | 'read'>;
  readonly state: () => Pick<StateService, 'get' | 'set'>;
  /** Where attachments go (chat's `TurnService.attach`; what it returns isn't used). */
  readonly turns: () => { attach(run: RunId, part: AttachedPart): Promise<unknown> };
  /** The largest upload, in bytes. */
  readonly maxUpload: number;
  /** An upload not finished within this long is dropped. */
  readonly uploadTtl: number;
  /** The most uploads one system may have in progress at once. */
  readonly maxUploads: number;
  readonly clock: () => number;
  /** Build 6: what an actor may see, so `types` answers only the types the run's person (or the system) may see. */
  readonly access?: (actor: ActorId) => Promise<Pick<AccessScope, 'seesType' | 'seesFn'>>;
  /** Build 7: where a system's word to the admins goes (`notifyAdmins`; the notifications service turns it into inbox items). */
  readonly bus: () => Pick<EventBus, 'publish'>;
}

/** An upload being received. */
interface Upload {
  readonly chunks: Buffer[];
  size: number;
  readonly startedAt: number;
}

/** What chunked uploads need. */
type UploadDeps = Pick<LinkServiceDeps, 'content' | 'maxUpload' | 'uploadTtl' | 'maxUploads' | 'clock'>;

/** Uploads in progress, per instance, so two instances' upload ids can't collide, and at most `maxUploads` per system. */
export class ChunkedUploads {
  readonly #open = new Map<string, Upload & { readonly system: string }>();
  readonly #deps: UploadDeps;

  constructor(deps: UploadDeps) {
    this.#deps = deps;
  }

  /** Add a base64 chunk; the last one stores the bytes and returns their ref. */
  async add(link: LinkSession, input: { upload: string; chunk: string; last: boolean; mime: string }): Promise<{ ref?: ContentRef }> {
    this.#sweep();
    // by instance too: another instance of a fleet can't add to this one's upload
    const key = `${link.system}\u0000${link.instance}\u0000${input.upload}`;
    const known = this.#open.get(key);
    if (known === undefined && this.#openOf(link.system) >= this.#deps.maxUploads) {
      throw refuse(429, 'TOO_MANY_UPLOADS', `${link.system} has ${this.#deps.maxUploads} uploads in progress: finish one first`);
    }
    const upload = known ?? { chunks: [], size: 0, startedAt: this.#deps.clock(), system: link.system };
    const bytes = Buffer.from(input.chunk, 'base64');
    upload.size += bytes.length;
    if (upload.size > this.#deps.maxUpload) {
      this.#open.delete(key);
      throw refuse(413, 'TOO_LARGE', `uploads are limited to ${this.#deps.maxUpload} bytes`);
    }
    upload.chunks.push(bytes);
    if (!input.last) {
      this.#open.set(key, upload);
      return {};
    }
    this.#open.delete(key);
    return { ref: await this.#deps.content().put(Buffer.concat(upload.chunks), input.mime) };
  }

  /** How many uploads are in progress. */
  get size(): number {
    return this.#open.size;
  }

  /** How many uploads one system has in progress. */
  #openOf(system: string): number {
    let count = 0;
    for (const upload of this.#open.values()) { if (upload.system === system) { count++; } }
    return count;
  }

  #sweep(): void {
    const oldest = this.#deps.clock() - this.#deps.uploadTtl;
    for (const [key, upload] of this.#open) { if (upload.startedAt < oldest) { this.#open.delete(key); } }
  }
}

/** What the hub does for linked systems, one method per endpoint, each taking the system asking (`link`). */
export class LinkServices {
  readonly #deps: LinkServiceDeps;
  readonly #uploads: ChunkedUploads;

  constructor(deps: LinkServiceDeps) {
    this.#deps = deps;
    this.#uploads = new ChunkedUploads(deps);
  }

  /** Add a chunk of an upload; the last returns the content's ref. */
  upload(link: LinkSession, input: { upload: string; chunk: string; last: boolean; mime: string }): Promise<{ ref?: ContentRef }> {
    return this.#uploads.add(link, input);
  }

  /**
   * A slice of stored content, in base64. A run it is read for must be the asking instance's own and still acting.
   * Refs are content hashes, so only a system that was handed one can name it; which person may read which ref is not
   * recorded yet (see build-6 open issues).
   */
  async content(link: LinkSession, input: { ref: ContentRef; offset: number; length: number; run?: RunId | undefined }): Promise<{ chunk: string }> {
    if (input.run !== undefined) { await askingOf(this.#deps.store(), link, input.run); }
    const content = this.#deps.content();
    if (!await content.has(input.ref)) { throw refuse(404, 'CONTENT_NOT_FOUND', `no content ${input.ref.hash}`); }
    return { chunk: Buffer.from(await content.read(input.ref, input.offset, input.length)).toString('base64') };
  }

  /** Session state for one of the system's own runs, or a delivery. */
  async stateGet(link: LinkSession, owner: StateOwner): ReturnType<StateService['get']> {
    await this.#owned(link, owner);
    return this.#deps.state().get(owner);
  }

  async stateSet(link: LinkSession, owner: StateOwner, input: Parameters<StateService['set']>[1]): ReturnType<StateService['set']> {
    await this.#owned(link, owner);
    return this.#deps.state().set(owner, input);
  }

  /** A setting's value for the person a run is for: theirs, else their first group's that sets it. */
  async setting(link: LinkSession, input: { run: RunId; setting: QualifiedName }): Promise<{ value?: Json }> {
    const store = this.#deps.store();
    const run = await this.#ownRun(link, input.run);
    const user = (await store.table('turns').get(run.turn))?.user.id ?? run.actor;
    const value = await settingOf(store, input.setting, user) ?? await groupSetting(store, input.setting, user);
    return value === undefined ? {} : { value };
  }

  /** Attach a link, or a system attachment whose data fits its declared type, to the run's assistant message. */
  async attach(link: LinkSession, input: { run: RunId; item: { link: Link } | { attachment: QualifiedName; data: Json; title: string } }): Promise<void> {
    const run = await this.#ownRun(link, input.run);
    if ('link' in input.item) {
      const { link: item } = input.item;
      // a file sent to the person must be in the hub already (the system shared it first, `ctx.files.share`)
      if ('file' in item && !(await this.#deps.content().has(item.file))) { throw refuse(404, 'NO_CONTENT', `the file ${item.title} isn't in the hub: share it first`); }
      await this.#deps.turns().attach(run.id, { type: 'link', link: item });
      return;
    }
    const { attachment, data, title } = input.item;
    const catalog = this.#deps.catalog();
    const decl = await catalog.attachment(attachment);
    if (decl === undefined) { throw refuse(404, 'NO_ATTACHMENT', `no attachment ${attachment}`); }
    const problems = await catalog.check(run.system, decl.data, data);
    if (problems.length > 0) { throw refuse(400, 'BAD_ATTACHMENT', `${attachment}: ${problems.join('; ')}`); }
    await this.#deps.turns().attach(run.id, { type: 'attachment', attachment, data, title, run: run.id, ...(run.instance === undefined ? {} : { instance: run.instance }) });
  }

  /** Pass a system's word on to the admins: each gets an inbox item linking to the system's page. */
  notifyAdmins(link: LinkSession, notice: AdminNotice): void {
    this.#deps.bus().publish('system.notice', { system: link.system, title: notice.title, body: notice.body });
  }

  /**
   * Named type definitions and every named type they reference, dependencies first, with the names not found. A type
   * the run's person (the system itself without a run) may not see is answered as not found.
   */
  async types(link: LinkSession, names: readonly QualifiedName[], run?: RunId): Promise<TypeDefinitions> {
    const access = this.#deps.access;
    if (access === undefined) return typeDefinitions(this.#deps.catalog(), names);
    const scope = await access((await askingOf(this.#deps.store(), link, run)).actor);
    const seen: QualifiedName[] = [];
    const hidden: QualifiedName[] = [];
    for (const name of names) {
      const record = await this.#deps.catalog().type(name);
      if (record === undefined || scope.seesType(record)) seen.push(name); else hidden.push(name);
    }
    const found = seen.length === 0 ? { types: [], missing: [] } : await typeDefinitions(this.#deps.catalog(), seen);
    // a type a seen one uses is left out too when the system may not see it
    return { types: found.types.filter((type) => scope.seesType(type)), missing: [...found.missing, ...hidden] };
  }

  /** Another system's fn as a kind's check sees it; absent when unknown or the system itself may not see it. */
  async fnShape(link: LinkSession, name: QualifiedName): Promise<{ fn?: KindFnShape }> {
    const record = await this.#deps.catalog().fn(name);
    if (record === undefined) return {};
    const access = this.#deps.access;
    if (access !== undefined && !(await access((await askingOf(this.#deps.store(), link, undefined)).actor)).seesFn(record)) return {};
    // its mode as the hub's grants judge it: worked out deeply when its facts are stored, else what it declares
    const mode = (await this.#deps.store().table('fnFacts').get(record.name))?.mode ?? record.decl.effects?.mode ?? 'read';
    return { fn: { args: record.decl.args, returns: record.decl.returns, description: record.decl.description, mode } };
  }

  /** The run an instance names, refused unless that instance ran it. */
  async #ownRun(link: LinkSession, id: RunId): Promise<Run> {
    const run = await this.#deps.store().table('runs').get(id);
    if (run === undefined) { throw refuse(404, 'RUN_NOT_FOUND', `no run ${id}`); }
    if (!runIsOf(run, link)) { throw refuse(403, 'NOT_YOUR_RUN', `run ${id} is not ${instanceLabel(link)}'s`); }
    return run;
  }

  /** Refuse state of a run the system didn't run, or of a delivery to another system. */
  async #owned(link: LinkSession, owner: StateOwner): Promise<void> {
    if ('run' in owner) {
      await this.#ownRun(link, owner.run);
      return;
    }
    const delivery = await this.#deps.store().table('deliveries').get(owner.delivery);
    if (delivery === undefined) { throw refuse(404, 'DELIVERY_NOT_FOUND', `no delivery ${owner.delivery}`); }
    if (delivery.system !== link.system) { throw refuse(403, 'NOT_YOUR_DELIVERY', `delivery ${owner.delivery} went to ${delivery.system}`); }
  }
}

/** The handlers: each endpoint's body handed to its `LinkServices` method. */
export function linkServiceHandlers(services: LinkServices): { [K in ServiceEndpoint]: LinkHandler<K> } {
  return {
    upload: ({ data, link }) => services.upload(link, data),
    content: ({ data, link }) => services.content(link, data),
    stateGet: ({ data, link }) => services.stateGet(link, data.owner),
    stateSet: ({ data: { owner, patch, clear, version }, link }) => services.stateSet(link, owner, { patch, clear, ...(version === undefined ? {} : { version }) }),
    setting: ({ data, link }) => services.setting(link, data),
    attach: ({ data, link }) => services.attach(link, data),
    types: ({ data, link }) => services.types(link, data.names, data.run),
    fnShape: ({ data, link }) => services.fnShape(link, data.name),
    notifyAdmins: ({ data, link }) => { services.notifyAdmins(link, data); return Promise.resolve(); },
  };
}

/** The most groups a user's settings are looked up in. */
const MAX_GROUPS = 100;

/** The value an actor set for a setting, if any. */
async function settingOf(store: HubStore, setting: QualifiedName, actor: ActorId): Promise<Json | undefined> {
  return (await store.table('actorSettings').find({ where: { setting, actor }, limit: 1 })).items[0]?.value;
}

/** A setting's value from the first of the user's groups that sets it. */
async function groupSetting(store: HubStore, setting: QualifiedName, user: ActorId): Promise<Json | undefined> {
  const groups = await store.table('memberships').find({ where: { user }, limit: MAX_GROUPS });
  for (const membership of groups.items) {
    const value = await settingOf(store, setting, membership.group);
    if (value !== undefined) { return value; }
  }
  return undefined;
}

/** The services as a link plugin. */
export function linkServicesPlugin(deps: LinkServiceDeps) {
  const services = new LinkServices(deps);
  return plugin({ name: 'link.services', spec: SERVICES_SPEC }).handlers(() => linkServiceHandlers(services));
}
