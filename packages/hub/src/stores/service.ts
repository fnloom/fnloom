/**
 * System stores, the hub's side: where each instance's store lives, how it stands, and holding calls until it is
 * ready.
 *
 * - **Placement.** Chosen at install (`installSystem`'s `store`, default with the system) and kept on the instance's
 *   row; an external database's connection is sealed as a secret first. A placement the system's store doesn't
 *   accept (an engine outside its `engines`) is refused when the hub already knows the contract, and by the system as
 *   it opens otherwise; so is the hub or an external database for a known contract that keeps no store. The welcome tells the system its placement (`welcome`), the connection revealed.
 * - **State.** The system reports its store's state and migrations (`storeStatus`) as they change. The hub keeps the
 *   latest on the instance's row (for the admin pages) and, for the live connection, in memory: a new connection
 *   starts not ready until it says otherwise.
 * - **Holding.** A call that runs the system's code (a fn run, a hook, a firing, authoring a fn of its kinds) waits
 *   while the instance's store isn't ready, up to `FNLOOM_STORE_HOLD` (2 minutes), then is refused with "<system>
 *   is getting its storage ready". A system whose contract declares no store is never held.
 * - **On the hub.** For a store placed on the hub, the store endpoints run on its file (`host.ts`); they are refused
 *   for any other placement. The file is closed when the instance disconnects (an open transaction rolled back).
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  STORE_HOLD, STORE_NOT_READY, instanceLabel, storeNotReadyMessage, storePlacementProblems,
  type ActorId, type InstanceRecord, type StorePlacement, type InstanceRef, type LinkSession, type Manifest, type StoreDecl, type StoreOpen, type StorePlacementInput,
  type ShownPlacement, type StoreBackup, type StoreMove, type StoreStatus, type StoreStatusReport, type StoreView, type SystemName,
} from '@fnloom/core';
import type { ConfigVault } from '../link/config-secrets.ts';
import type { ConnectionChange } from '../link/index.ts';
import type { StoreDrivers } from './drivers.ts';
import type { SystemStoreHost } from './host.ts';

/**
 * The system-link calls the hub holds while a store isn't ready: every one that runs the system's own code. Control,
 * stopping, config, content and resource reads are never held (they keep the system manageable while it waits).
 */
export const HELD_CALLS: ReadonlySet<string> = new Set([
  'run', 'undo', 'check', 'context', 'hook', 'mentions', 'mentionHover', 'mentionText', 'event', 'recordChanged', 'action', 'validate', 'preview',
  'estimate', 'flags', 'claims', 'checkArgs', 'connectStart', 'connectFinish', 'providerEmbed', 'providerDecide',
]);

/** What the stores service is built from. */
export interface SystemStoresOptions {
  readonly host: SystemStoreHost;
  readonly catalog: { manifest(system: SystemName): Promise<Pick<Manifest, 'store'> | undefined> };
  readonly instances: {
    get(ref: InstanceRef): Promise<InstanceRecord | undefined>;
    sync(ref: InstanceRef, change: Partial<InstanceRecord> | ((record: InstanceRecord) => InstanceRecord)): Promise<InstanceRecord>;
  };
  readonly links: {
    onChange(listener: (change: ConnectionChange) => void): () => void;
    connection(system: SystemName, instance?: InstanceRecord['instance']): unknown;
  };
  /** The hub's secrets, where an external store's connection is sealed (looked up when used). */
  readonly vault: () => Pick<ConfigVault, 'store' | 'reveal' | 'remove'>;
  readonly log: Logger;
  readonly clock: () => number;
  /** How long a call is held (`FNLOOM_STORE_HOLD`). */
  readonly hold?: number;
  /** Installs the drivers a store placed in Postgres or SQL Server needs (`drivers.ts`); none, nothing is installed. */
  readonly drivers?: Pick<StoreDrivers, 'ensure'>;
}

/** A placement as the admin pages show it: an external connection left out. */
export function shownPlacement(placement: StorePlacement): ShownPlacement {
  return placement.placement === 'external' ? { placement: 'external', engine: placement.engine, schema: placement.schema } : placement;
}

/** What the system last measured of its store (with the system or external). */
function reported(status: StoreStatus | undefined): StoreView['measure'] {
  return status?.measure;
}

/** Whether two shown placements are the same place (for an external one, the same engine and schema). */
export function samePlace(a: ShownPlacement, b: ShownPlacement): boolean {
  if (a.placement !== b.placement) { return false; }
  return a.placement !== 'external' || b.placement !== 'external' || (a.engine === b.engine && a.schema === b.schema);
}

/** Backups, newest first. */
export function newestFirst(backups: readonly StoreBackup[]): StoreBackup[] {
  return [...backups].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

/** Why a place for a store is refused for a system whose contract keeps none. */
export function noStoreMessage(system: SystemName): string {
  return `${system} keeps no store of its own, so there is nowhere to place one.`;
}

/** The placement an instance has: its row's, else with the system. */
export function placementOf(record: Pick<InstanceRecord, 'store'> | undefined): StorePlacement {
  return record?.store?.placement ?? { placement: 'system' };
}

/** The hub's side of system stores. */
export class SystemStores {
  readonly #options: SystemStoresOptions;
  /** The live connection's last report, by instance label. Cleared on every connect and disconnect. */
  readonly #live = new Map<string, StoreStatus>();
  /** The placement each connected instance was welcomed with, by instance label. */
  readonly #placed = new Map<string, StorePlacement>();
  /** Worker replicas reading another instance's store: replica label → that instance. */
  readonly #replicas = new Map<string, InstanceRef>();
  readonly #waiters = new Set<() => void>();
  /** Instances whose store the hub is moving now, by label: their calls are held whatever the store reports. */
  readonly #moving = new Set<string>();
  #moveOf: ((ref: InstanceRef) => StoreMove | undefined) | undefined;

  constructor(options: SystemStoresOptions) {
    this.#options = options;
    options.links.onChange((change) => { this.#changed(change); });
  }

  get host(): SystemStoreHost {
    return this.#options.host;
  }

  /**
   * Refuse a placement the system's store doesn't accept, when the hub knows its contract (an instance added to a
   * system it has seen). A system it hasn't seen is checked as it opens its store.
   */
  async check(system: SystemName, input: StorePlacementInput | undefined): Promise<void> {
    if (input === undefined) { return; }
    const manifest = await this.#options.catalog.manifest(system);
    const decl = manifest?.store;
    // a contract the hub knows with no store: a place for one is refused (with the system, the default, means nothing)
    if (manifest !== undefined && decl === undefined && input.placement !== 'system') {
      throw reject(422, 'NO_STORE', noStoreMessage(system));
    }
    if (decl === undefined) { return; }
    const problems = storePlacementProblems(decl, input);
    if (problems.length > 0) { throw reject(422, 'STORE_PLACEMENT', problems.join(' ')); }
  }

  /** Keep an instance's placement (at install): an external database's connection sealed as a secret. */
  async place(ref: InstanceRef, input: StorePlacementInput | undefined, by: ActorId): Promise<void> {
    if (input === undefined) { return; }
    await this.check(ref.system, input);
    const record = await this.#options.instances.get(ref);
    // a system the hub runs from its source folder has no database drivers of its own: installed now, or refused
    if (input.placement === 'external') { await this.#options.drivers?.ensure(record, ref, input.engine); }
    const before = record?.store?.placement;
    const placement: StorePlacement = input.placement === 'external'
      ? {
        placement: 'external', engine: input.engine, schema: input.schema,
        connection: { $secret: await this.#options.vault().store({ name: `store ${instanceLabel(ref)} connection`, owner: by, value: input.connection }) },
      }
      : input;
    await this.#options.instances.sync(ref, (record) => ({ ...record, store: { ...record.store, placement } }));
    if (before?.placement === 'external') { await this.#options.vault().remove(before.connection.$secret); }
    this.#options.log.info('stores.placed', { system: ref.system, instance: ref.instance, placement: placement.placement, by });
  }

  /**
   * Where the instance's store is, for its welcome: the row's placement (with the system when none), an external
   * connection revealed. Remembered for the connection, so the hub store endpoints know whom they serve.
   */
  async welcome(record: InstanceRecord): Promise<StoreOpen> {
    const placement = placementOf(record);
    this.#placed.set(instanceLabel(record), placement);
    return this.opening(record, placement);
  }

  /**
   * A worker replica's welcome: it reads the store of the instance it is a replica of (`base`), wherever that is kept.
   * On the hub it may only read it (`reader`): its statements must be reads, and it takes no transactions, snapshots
   * or restores. In an external database it gets the same connection; give replicas a read-only database user there.
   */
  async welcomeReplica(record: Pick<InstanceRecord, 'system' | 'instance'>, base: InstanceRecord): Promise<StoreOpen> {
    const placement = placementOf(base);
    this.#placed.set(instanceLabel(record), placement);
    this.#replicas.set(instanceLabel(record), { system: base.system, instance: base.instance });
    return this.opening(base, placement);
  }

  /** Whether a link is a worker replica reading another instance's store. */
  reader(link: LinkSession): boolean {
    return this.#replicas.has(instanceLabel(link));
  }

  /** Where a placement opens, as the system is told it: an external database's connection revealed. */
  async opening(record: Pick<InstanceRecord, 'system' | 'instance'>, placement: StorePlacement): Promise<StoreOpen> {
    if (placement.placement !== 'external') { return placement; }
    const connection = await this.#options.vault().reveal(placement.connection.$secret);
    if (connection === undefined) {
      this.#options.log.error('stores.connection-gone', { system: record.system, instance: record.instance });
      // the system then fails to open it, and says so; the admin sets the placement again
      return { placement: 'external', engine: placement.engine, schema: placement.schema, connection: 'missing://the-sealed-store-connection-is-gone' };
    }
    return { placement: 'external', engine: placement.engine, schema: placement.schema, connection };
  }

  /**
   * The store moved: the connected instance's store is now at `placement`, so the hub's store endpoints serve it
   * there (or stop serving it).
   */
  placed(ref: InstanceRef, placement: StorePlacement): void {
    if (this.#options.links.connection(ref.system, ref.instance) !== undefined) { this.#placed.set(instanceLabel(ref), placement); }
  }

  /**
   * Hold calls to the instance while its store moves (`true`), however its store reports; `false` when the move ends,
   * and calls go again once the store reports ready on its new side (or its old one).
   */
  moving(ref: InstanceRef, on: boolean): void {
    const label = instanceLabel(ref);
    if (on) { this.#moving.add(label); } else { this.#moving.delete(label); }
    for (const waiter of [...this.#waiters]) { waiter(); }
  }

  /** The store's state as the live connection last reported it (`moving` while the hub moves it). */
  liveState(ref: InstanceRef): StoreStatus['state'] | undefined {
    const label = instanceLabel(ref);
    return this.#moving.has(label) ? 'moving' : this.#live.get(label)?.state;
  }

  /**
   * A status the instance reported: kept for the live connection and on its row, and waiting calls are woken. A
   * store that comes up ready where a kept one was left (its instance was removed with "keep it" and is back) has
   * picked it up again: it leaves the backups.
   */
  async report(link: LinkSession, report: StoreStatusReport): Promise<void> {
    const status: StoreStatus = { ...report, at: this.#options.clock() };
    this.#live.set(instanceLabel(link), status);
    for (const waiter of [...this.#waiters]) { waiter(); }
    const ref: InstanceRef = { system: link.system, instance: link.instance };
    const found = { reattached: false };
    await this.#options.instances.sync(ref, (record) => {
      const placement = placementOf(record);
      const backups = record.store?.backups ?? [];
      const kept = report.state === 'ready' ? backups.filter((b) => b.orphaned && samePlace(b.where, shownPlacement(placement))) : [];
      found.reattached = kept.length > 0;
      const left = backups.filter((b) => !kept.includes(b));
      return { ...record, store: { placement, status, ...(left.length === 0 ? {} : { backups: left }) } };
    });
    if (found.reattached) { this.#options.log.info('stores.reattached', { system: link.system, instance: link.instance }); }
    if (report.state === 'failed') {
      this.#options.log.error('stores.failed', { system: link.system, instance: link.instance, error: report.error ?? '' });
    }
  }

  /** Whether calls to the instance are held now: it is connected, its contract has a store, and it isn't ready. */
  async holding(ref: InstanceRef): Promise<boolean> {
    if (this.#options.links.connection(ref.system, ref.instance) === undefined) { return false; }
    if (await this.#decl(ref.system) === undefined) { return false; }
    return this.liveState(ref) !== 'ready';
  }

  /**
   * Hold one call to an instance until its store is ready (`HELD_CALLS` only; others go at once). Refused when the
   * wait runs out, the signal aborts, or the store failed, with "<system> is getting its storage ready".
   */
  async hold(ref: InstanceRef, endpoint: string, signal?: AbortSignal): Promise<void> {
    if (!HELD_CALLS.has(endpoint) || await this.#decl(ref.system) === undefined) { return; }
    if (this.liveState(ref) === 'ready') { return; }
    const link = { gone: false };
    const ready = await new Promise<boolean>((resolve) => {
      const done = (result: boolean): void => {
        clearTimeout(timer);
        this.#waiters.delete(check);
        signal?.removeEventListener('abort', aborted);
        resolve(result);
      };
      const check = (): void => {
        // the link dropped: the call can't reach the system, so it is refused now, not when the hold runs out
        if (this.#options.links.connection(ref.system, ref.instance) === undefined) {
          link.gone = true;
          done(false);
          return;
        }
        const state = this.liveState(ref);
        if (state === 'ready') { done(true); }
        if (state === 'failed') { done(false); }
      };
      const aborted = (): void => { done(false); };
      const timer = setTimeout(aborted, this.#options.hold ?? STORE_HOLD);
      timer.unref();
      this.#waiters.add(check);
      signal?.addEventListener('abort', aborted, { once: true });
    });
    if (link.gone) {
      this.#options.log.warn('stores.held-gone', { system: ref.system, instance: ref.instance, endpoint });
      throw reject(503, 'SYSTEM_OFFLINE', `${ref.system} disconnected while the call waited for its storage; try again when it is back`);
    }
    if (!ready) {
      this.#options.log.warn('stores.held-refused', { system: ref.system, instance: ref.instance, endpoint, state: this.liveState(ref) ?? 'preparing' });
      throw reject(503, STORE_NOT_READY, storeNotReadyMessage(ref.system));
    }
  }

  /** Refuse a store endpoint unless the asking instance's store is on the hub. */
  onHub(link: LinkSession): InstanceRef {
    const placement = this.#placed.get(instanceLabel(link));
    if (placement?.placement !== 'hub') {
      throw reject(409, 'STORE_NOT_ON_HUB', `${instanceLabel(link)}'s store is not kept on the hub (it is ${placement === undefined ? 'with the system' : placement.placement === 'external' ? 'in an external database' : 'with the system'}).`);
    }
    // a worker replica reads the store of the instance it is a replica of
    return this.#replicas.get(instanceLabel(link)) ?? { system: link.system, instance: link.instance };
  }

  /** One instance's store, for the admin pages: what it holds, where, how it stands, and its file on the hub. */
  async view(ref: InstanceRef): Promise<StoreView> {
    const decl = await this.#decl(ref.system);
    if (decl === undefined) { throw reject(404, 'NO_STORE', `${ref.system} declares no store`); }
    const record = await this.#options.instances.get(ref);
    if (record === undefined) { throw reject(404, 'NOT_FOUND', `no instance ${instanceLabel(ref)}`); }
    const placement = placementOf(record);
    const live = this.#live.get(instanceLabel(ref));
    const status = live === undefined ? record.store?.status : { ...live, state: this.liveState(ref) ?? live.state };
    const move = this.#moveOf?.(ref);
    const file = placement.placement === 'hub' ? await this.#fileOf(ref) : undefined;
    const measure = file === undefined ? reported(status) : await this.#counted(ref, file.bytes);
    return {
      system: ref.system, instance: ref.instance, decl, placement: shownPlacement(placement),
      ...(status === undefined ? {} : { status }),
      holding: await this.holding(ref),
      ...(measure === undefined ? {} : { measure }),
      ...(file === undefined ? {} : { file }),
      backups: newestFirst(record.store?.backups ?? []),
      ...(move === undefined ? {} : { move }),
    };
  }

  /** How the view finds an instance's current or last move (the moves service, once it is built). */
  showMoves(moveOf: (ref: InstanceRef) => StoreMove | undefined): void {
    this.#moveOf = moveOf;
  }

  /** A store on the hub, counted now; a file it can't read is left uncounted (and logged), the view still shown. */
  async #counted(ref: InstanceRef, bytes: number): Promise<StoreView['measure']> {
    try {
      const { tables, more } = await this.#options.host.tables(ref);
      return { bytes, tables, ...(more ? { more } : {}), at: this.#options.clock() };
    } catch (error) {
      this.#options.log.warn('stores.count-failed', { system: ref.system, instance: ref.instance, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  /** A store file on the hub, for the view. */
  async #fileOf(ref: InstanceRef): Promise<NonNullable<StoreView['file']>> {
    const info = await this.#options.host.info(ref);
    return { bytes: info.bytes, snapshots: info.snapshots.map((snapshot) => ({ ...snapshot })) };
  }

  async #decl(system: SystemName): Promise<StoreDecl | undefined> {
    return (await this.#options.catalog.manifest(system))?.store;
  }

  /** A connection came or went: its live state starts over, and a store on the hub closes with it. */
  #changed(change: ConnectionChange): void {
    const label = instanceLabel(change);
    this.#live.delete(label);
    // a reconnect mid-transaction: the old connection's transaction can't go on, so the file is let go now
    if (change.connected && change.replaced === true) { this.#options.host.endLease({ system: change.system, instance: change.instance }); }
    if (change.connected) { return; }
    this.#placed.delete(label);
    this.#replicas.delete(label);
    for (const waiter of [...this.#waiters]) { waiter(); }
    this.#options.host.close({ system: change.system, instance: change.instance }).catch((error: unknown) => {
      this.#options.log.warn('stores.close-failed', { system: change.system, instance: change.instance, error: error instanceof Error ? error.message : String(error) });
    });
  }
}
