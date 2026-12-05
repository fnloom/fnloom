/**
 * Source kinds systems offer (manifest `sources`, `source-systems.ts` in core): each becomes a `SourceKindDriver` the
 * hub lists and reads through, over the system's link (`sourceList`, `sourceRead`, `sourceChoices`, `sourceWatch`), so
 * the add-source picker, syncs, the cursor and pausing work as for a built-in kind.
 *
 * A kind that signs in gets the source's connection as a fresh `ProviderToken` on every call (`ConnectionService.
 * providerToken`, refreshed through fnloom Connect or the hub's own client). When the token can't be had, or the system
 * answers `CONNECTION_NEEDED`, the call throws `ConnectionNeeded` and the source pauses with why `connection`.
 *
 * A system whose manifest names a capability the hub doesn't have (`Manifest.capability`, an edition's) offers nothing
 * here; its kinds show as locked, like a kind with no driver.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  ConnectionNeeded, isConnectionNeeded, SourceChoice, type CapabilityName, type ContextSourceRecord, type ContentRef, type Manifest, type ProviderToken,
  type SourceCall, type SourceKind, type SourceKindDecl, type SourceLocation, type SystemName,
} from '@fnloom/core';
import type { SystemConnection } from '../link/index.ts';
import type { SourceKindDriver, SourceListingPage, SourceOpenInput, SourceSession } from './kinds.ts';
import { TooLarge } from './kinds.ts';

/** What the system kinds read. */
export interface SystemKindsDeps {
  /** Every system that isn't removed, with its manifest. */
  readonly systems: () => Promise<ReadonlyArray<{ readonly name: SystemName; readonly manifest: Pick<Manifest, 'sources' | 'capability'> | undefined }>>;
  /** A system's live link (its main instance), if it is connected. */
  readonly link: (system: SystemName) => SystemConnection | undefined;
  /** A fresh token for a provider connection its owner owns; throws `ConnectionNeeded`. */
  readonly token: (connection: string, owner: ContextSourceRecord['owner']) => Promise<ProviderToken>;
  readonly has: (capability: CapabilityName) => boolean;
  readonly log: Logger;
  /** The largest base64 chunk read of a content ref at once. */
  readonly maxChunk?: number;
}

/** A kind a system offers. */
interface Offer {
  readonly system: SystemName;
  readonly decl: SourceKindDecl;
}

/** The kinds systems offer, kept up to date from the catalog (`refresh` on every catalog or system change). */
export class SystemSourceKinds {
  readonly #deps: SystemKindsDeps;
  #offers = new Map<SourceKind, Offer>();
  /** Watches running, by source: the system that watches, and what to call when it says the source changed. */
  readonly #watching = new Map<string, { readonly system: SystemName; readonly changed: () => void }>();

  constructor(deps: SystemKindsDeps) {
    this.#deps = deps;
  }

  /** Read the systems' manifests again; a kind two systems offer goes to the first by name. */
  async refresh(): Promise<void> {
    const offers = new Map<SourceKind, Offer>();
    const systems = [...await this.#deps.systems()].sort((a, b) => a.name.localeCompare(b.name));
    for (const { name, manifest } of systems) {
      if (manifest?.sources === undefined) continue;
      // a system of an edition this hub doesn't have offers nothing
      if (manifest.capability !== undefined && !this.#deps.has(manifest.capability)) continue;
      for (const [kind, decl] of Object.entries(manifest.sources) as Array<[SourceKind, SourceKindDecl | undefined]>) { // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the keys of a partial record of SourceKind
        if (decl === undefined || offers.has(kind)) continue;
        offers.set(kind, { system: name, decl });
      }
    }
    this.#offers = offers;
  }

  /** The driver for a kind a system offers now, or undefined. */
  driver(kind: SourceKind): SourceKindDriver | undefined {
    const offer = this.#offers.get(kind);
    return offer === undefined ? undefined : this.#driverOf(kind, offer);
  }

  /** The values for one of a kind's location fields (the wizard), with the person's connection when it signs in. */
  async choices(kind: SourceKind, field: string, location: SourceLocation, connection: ProviderToken | undefined, parent?: string): Promise<SourceChoice[]> {
    const offer = this.#offers.get(kind);
    if (offer === undefined) throw reject(404, 'NOT_FOUND', `no system offers ${kind} sources on this hub`);
    if (offer.decl.location?.some((entry) => entry.name === field && entry.pick === true) !== true) throw reject(422, 'NOT_A_PICK', `${kind} offers no choices for ${field}`);
    const answer = await this.#call(offer.system, (link) => link.peer.call('sourceChoices', { kind, field, location, ...(connection === undefined ? {} : { connection }), ...(parent === undefined ? {} : { parent }) }));
    return answer.options.map((option) => SourceChoice.parse(option));
  }

  /** A watched source changed at its service (`sourceChanged` from `system`); false when it isn't watched by that system. */
  changed(system: SystemName, source: string): boolean {
    const watch = this.#watching.get(source);
    if (watch?.system !== system) return false;
    watch.changed();
    return true;
  }

  /** A fresh token for a source the system watches (`sourceToken`). */
  async watchToken(system: SystemName, source: ContextSourceRecord): Promise<ProviderToken> {
    if (this.#watching.get(source.id)?.system !== system) throw reject(403, 'NOT_WATCHING', `${system} isn't watching that source`);
    if (source.connection === undefined) throw new ConnectionNeeded('The source has no sign-in; connect one.');
    return this.#deps.token(source.connection, source.owner);
  }

  #driverOf(kind: SourceKind, offer: Offer): SourceKindDriver {
    const { system, decl } = offer;
    return {
      kind, label: decl.label, about: decl.about, listing: 'hub', schedules: decl.schedules, system,
      ...(decl.capability === undefined ? {} : { capability: decl.capability }),
      ...(decl.icon === undefined ? {} : { icon: decl.icon }),
      ...(decl.connect === undefined ? {} : { connect: decl.connect }),
      ...(decl.location === undefined ? {} : { location: decl.location }),
      open: async (source, input) => this.#open(kind, offer, source, input),
      watch: (source, changed) => this.#watch(kind, offer, source, changed),
    };
  }

  /** What a source call carries: the source and (a kind that signs in) a fresh token. */
  async #callOf(kind: SourceKind, offer: Offer, source: ContextSourceRecord): Promise<SourceCall> {
    const target = { id: source.id, location: source.location, ...(source.cursor === undefined ? {} : { cursor: source.cursor }) };
    if (offer.decl.connect === undefined) return { kind, source: target };
    if (source.connection === undefined) throw new ConnectionNeeded(`"${source.name}" has no ${offer.decl.label} sign-in; connect one.`);
    return { kind, source: target, connection: await this.#deps.token(source.connection, source.owner) };
  }

  async #open(kind: SourceKind, offer: Offer, source: ContextSourceRecord, input: SourceOpenInput): Promise<SourceSession> {
    let total = 0;
    // the cursor this session's listing ended on: reads go at it (a system restarted mid-sync still reads what was listed)
    const listed: { cursor?: string } = {};
    // the token is checked before anything is listed, so a source that must sign in again pauses at once
    let call = await this.#callOf(kind, offer, source);
    const fresh = async (): Promise<SourceCall> => {
      if (call.connection?.expiresAt !== undefined && call.connection.expiresAt - Date.now() < 60_000) call = await this.#callOf(kind, offer, source);
      return call;
    };
    const session: { incremental?: boolean } & SourceSession = {
      list: (signal) => this.#pages(offer.system, fresh, session, signal, listed),
      read: async (file, signal) => {
        const left = input.maxTotalBytes - total;
        if (left <= 0) throw new TooLarge('This sync has read all the hub takes from one sync; the rest waits for the next.');
        const request = { ...await fresh(), file: { path: file.path, ...(file.externalId === undefined ? {} : { externalId: file.externalId }) }, maxBytes: input.maxBytes, maxTotalBytes: left, ...(listed.cursor === undefined ? {} : { listedAt: listed.cursor }) };
        const answer = await this.#call(offer.system, (link) => link.peer.call('sourceRead', request, { signal }));
        const size = 'inline' in answer.bytes ? Math.ceil(answer.bytes.inline.length * 3 / 4) : answer.bytes.ref.size;
        // the hub holds to its limits whatever the system sent: a file over the source's, or past the sync's total
        if (size > input.maxBytes + 3) throw new TooLarge('Larger than the source takes.');
        if (size > left + 3) throw new TooLarge('Past what the hub takes from one sync; the rest waits for the next.');
        const bytes = 'inline' in answer.bytes ? Buffer.from(answer.bytes.inline, 'base64') : await this.#content(offer.system, answer.bytes.ref, signal);
        total += bytes.length;
        return { bytes: new Uint8Array(bytes), mime: answer.mime };
      },
    };
    return session;
  }

  async *#pages(system: SystemName, fresh: () => Promise<SourceCall>, session: { incremental?: boolean }, signal: AbortSignal, listed: { cursor?: string }): AsyncIterable<SourceListingPage> {
    let page: string | undefined;
    for (let pages = 0; pages < 100_000; pages += 1) {
      const request = { ...await fresh(), ...(page === undefined ? {} : { page }) };
      const answer = await this.#call(system, (link) => link.peer.call('sourceList', request, { signal }));
      if (answer.incremental === true) session.incremental = true;
      if (answer.cursor !== undefined) listed.cursor = answer.cursor;
      yield { files: answer.files, ...(answer.cursor === undefined ? {} : { cursor: answer.cursor }) };
      page = answer.next;
      if (page === undefined) return;
    }
  }

  /** Content a system holds, fetched a chunk at a time. */
  async #content(system: SystemName, ref: ContentRef, signal: AbortSignal): Promise<Buffer> {
    const parts: Buffer[] = [];
    let offset = 0;
    const chunk = this.#deps.maxChunk ?? 1_000_000;
    while (offset < ref.size) {
      const length = Math.min(chunk, ref.size - offset);
      const answer = await this.#call(system, (link) => link.peer.call('content', { ref, offset, length }, { signal }));
      // never more than was asked for: checked on the text before it is decoded, and on the bytes after
      if (answer.chunk.length > Math.ceil(length / 3) * 4) throw new TooLarge('The system sent more of the file than was asked for; sync again.');
      const bytes = Buffer.from(answer.chunk, 'base64');
      if (bytes.length > length) throw new TooLarge('The system sent more of the file than was asked for; sync again.');
      if (bytes.length === 0) break;
      parts.push(bytes);
      offset += bytes.length;
    }
    if (offset !== ref.size) throw new TooLarge('The file came back short; sync again.');
    return Buffer.concat(parts);
  }

  #watch(kind: SourceKind, offer: Offer, source: ContextSourceRecord, changed: () => void): () => void {
    this.#watching.set(source.id, { system: offer.system, changed });
    void this.#callOf(kind, offer, source)
      .then((call) => this.#call(offer.system, (link) => link.peer.call('sourceWatch', { ...call, on: true })))
      .catch((error: unknown) => { this.#deps.log.warn('sources.watch.failed', { source: source.id, system: offer.system, error: error instanceof Error ? error.message : String(error) }); });
    return () => {
      if (this.#watching.get(source.id)?.changed !== changed) return;
      this.#watching.delete(source.id);
      const link = this.#deps.link(offer.system);
      if (link === undefined) return;
      link.peer.call('sourceWatch', { kind, source: { id: source.id, location: source.location }, on: false }).catch(() => undefined);
    };
  }

  /** A call to the system: 503 when it isn't connected, `ConnectionNeeded` when it says the person must sign in again. */
  async #call<T>(system: SystemName, call: (link: SystemConnection) => Promise<T>): Promise<T> {
    const link = this.#deps.link(system);
    if (link === undefined) throw reject(503, 'SYSTEM_OFFLINE', `the ${system} system is not connected; try again when it is`);
    try {
      return await call(link);
    } catch (error) {
      if (isConnectionNeeded(error)) throw new ConnectionNeeded(error instanceof Error ? error.message : 'Sign in again.');
      throw error;
    }
  }
}
