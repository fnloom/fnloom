/**
 * Statuses are worked out, never set by hand. An instance: removed stays removed; otherwise it is disconnected
 * without a live connection, needs config without a valid config, and connected with both. A system: connected when
 * one of its instances is, else needs config when one does, else disconnected; removed when every instance is
 * (or it has none left). `InstanceKeeper` is the one place that writes instance rows and the system rows' derived
 * facts: one change at a time (so none is lost), recomputing both statuses, announcing a system's change on the bus
 * and having the catalog recompute what is available.
 */
import {
  MAIN_INSTANCE, instanceLabel, type InstanceName, type InstanceRoot, type ResourceRoot, type InstanceRecord, type InstanceRef, type SystemName, type SystemRecord, type SystemStatus,
} from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { Catalog } from '../catalog/index.ts';
import { allRows } from '../store/rows.ts';
import { Serial } from '../catalog/serial.ts';
import type { HubStore } from '../store/index.ts';
import type { LinkService } from './index.ts';

/** The status an instance's row and connection add up to (an instance an admin turned off reads as disconnected). */
export function liveStatus(record: Pick<InstanceRecord, 'status' | 'config' | 'off'>, connected: boolean): SystemStatus {
  if (record.status === 'removed') { return 'removed'; }
  if (!connected || record.off !== undefined) { return 'disconnected'; }
  return record.config === undefined ? 'needs-config' : 'connected';
}

/** The order a system's status is picked from its instances' statuses: the first one any instance has wins. */
const SYSTEM_STATUS_ORDER = ['connected', 'needs-config', 'pairing', 'disconnected'] as const satisfies readonly SystemStatus[];

/** A system's status from its instances' statuses. */
export function systemStatus(instances: readonly SystemStatus[]): SystemStatus {
  return SYSTEM_STATUS_ORDER.find((status) => instances.includes(status)) ?? 'removed';
}

/**
 * The instance a system's calls go to when nothing else picks: its default, else `main`, else the first paired. An
 * instance an admin turned off is never it.
 */
export function defaultInstanceOf(system: Pick<SystemRecord, 'defaultInstance'>, instances: readonly (Pick<InstanceRecord, 'instance' | 'status' | 'pairedAt'> & { readonly off?: InstanceRecord['off'] })[]): InstanceName | undefined {
  const live = instances.filter((i) => i.status !== 'removed' && i.off === undefined);
  const named = (name: InstanceName | undefined) => (name === undefined ? undefined : live.find((i) => i.instance === name)?.instance);
  return named(system.defaultInstance) ?? named(MAIN_INSTANCE) ?? [...live].sort((a, b) => (a.pairedAt ?? 0) - (b.pairedAt ?? 0))[0]?.instance;
}

/** A system row as written, and its status before. */
interface SystemChange {
  readonly record: SystemRecord;
  readonly before: SystemStatus;
}

/** A change to an instance row: fields to set, or a function from the current row to the new one. */
export type InstanceChange = Partial<InstanceRecord> | ((record: InstanceRecord) => InstanceRecord);

/** Writes instance rows and keeps statuses, the system rows, the bus and the catalog in step. */
export class InstanceKeeper {
  readonly #store: HubStore;
  readonly #bus: EventBus;
  readonly #catalog: Catalog;
  readonly #links: LinkService;
  readonly #writes = new Serial();
  /** The instances an admin turned off (`InstanceRecord.off`), by `system@instance`: kept in step by every write here. */
  readonly #off = new Set<string>();

  constructor(options: { store: HubStore; bus: EventBus; catalog: Catalog; links: LinkService }) {
    this.#store = options.store;
    this.#bus = options.bus;
    this.#catalog = options.catalog;
    this.#links = options.links;
  }

  /** One instance's row. */
  get(ref: InstanceRef): Promise<InstanceRecord | undefined> {
    return this.#store.table('instances').get(ref);
  }

  /** Every instance of a system (removed ones too), by name. */
  async of(system: SystemName): Promise<InstanceRecord[]> {
    return (await allRows(this.#store.table('instances'), { where: { system } })).sort((a, b) => a.instance.localeCompare(b.instance));
  }

  /** The instance a system's calls go to when nothing else picks one (see `defaultInstanceOf`). */
  async defaultOf(system: SystemName): Promise<InstanceName | undefined> {
    const record = await this.#store.table('systems').get(system);
    return record === undefined ? undefined : defaultInstanceOf(record, await this.of(system));
  }

  /**
   * Write an instance's row (or make it, with `create` for a new one) and recompute its status and its system's.
   * Throws when the instance is unknown and there is nothing to create it from.
   */
  async sync(ref: InstanceRef, change: InstanceChange = {}, create?: InstanceRecord): Promise<InstanceRecord> {
    const result = await this.#writes.run(async () => {
      const current = await this.get(ref) ?? create;
      if (current === undefined) { throw new Error(`no instance ${instanceLabel(ref)}`); }
      const merged: InstanceRecord = typeof change === 'function' ? change(current) : { ...current, ...change };
      const status = liveStatus(merged, this.#links.connection(ref.system, ref.instance) !== undefined);
      const saved = await this.#store.table('instances').put({ ...merged, status });
      this.#keepOff(saved);
      return { saved, system: await this.#syncSystem(ref.system) };
    });
    if (result.system !== undefined) { await this.#announced(result.system); }
    return result.saved;
  }

  /** Whether an admin turned the instance off for the whole hub (as of the last write, or the start's read). */
  isOff(ref: InstanceRef): boolean {
    return this.#off.has(instanceLabel(ref));
  }

  #keepOff(record: InstanceRecord): void {
    const key = instanceLabel(record);
    if (record.off === undefined) { this.#off.delete(key); } else { this.#off.add(key); }
  }

  /**
   * Keep the roots an instance serves on its row (an unknown instance is skipped). The row is compared in the write
   * itself, after the writes before it: two answers close together (none yet as it connects, then its roots once it
   * started) are kept in the order they came, so the last one stays, never an earlier one read before it was written.
   */
  async rememberRoots(ref: InstanceRef, roots: readonly ResourceRoot[]): Promise<void> {
    const kept: InstanceRoot[] = roots.map((root) => ({ name: root.name, path: root.path ?? root.uri, ...(root.writable === undefined ? {} : { writable: root.writable }) }));
    if (await this.get(ref) === undefined) return;
    await this.sync(ref, (current) => (JSON.stringify(current.roots ?? []) === JSON.stringify(kept) ? current : { ...current, roots: kept }));
  }

  /**
   * Make every instance row agree with the connections there are now: one that says connected (or needs config) with
   * no live connection is written disconnected, its system's status with it. A hub that was killed never wrote its
   * systems' disconnects, so at boot their rows still say connected; until they connect again (from this boot) nothing
   * may treat them as ready (`fnloom start`'s banner, a run sent to them), and their connecting again must read as a
   * change (`system.status`, which sends their waiting runs). Returns the instances it changed.
   */
  async reconcile(): Promise<InstanceRef[]> {
    const rows = await allRows(this.#store.table('instances'));
    // which instances are off is read here, at the start, and kept by every write after
    for (const record of rows) { this.#keepOff(record); }
    const stale = rows.filter((record) =>
      (record.status === 'connected' || record.status === 'needs-config') && this.#links.connection(record.system, record.instance) === undefined);
    for (const record of stale) { await this.sync({ system: record.system, instance: record.instance }); }
    return stale.map((record) => ({ system: record.system, instance: record.instance }));
  }

  /**
   * Change a system's own row (its switches, its default instance) and recompute its status. Throws when the system
   * is unknown.
   */
  async syncSystem(system: SystemName, change: Partial<Pick<SystemRecord, 'enabled' | 'defaultInstance' | 'description' | 'about' | 'version' | 'manifestHash' | 'instances'>> = {}): Promise<SystemRecord> {
    const result = await this.#writes.run(async () => {
      const changed = await this.#syncSystem(system, change);
      if (changed === undefined) { throw new Error(`no system ${system}`); }
      return changed;
    });
    await this.#announced(result);
    return result.record;
  }

  /** Write a system's row with `change` and the status its instances add up to. Runs inside a write. */
  async #syncSystem(system: SystemName, change: Partial<SystemRecord> = {}): Promise<SystemChange | undefined> {
    const current = await this.#store.table('systems').get(system);
    if (current === undefined) { return undefined; }
    const status = systemStatus((await this.of(system)).map((i) => i.status));
    const record = await this.#store.table('systems').put({ ...current, ...change, status });
    return { record, before: current.status };
  }

  async #announced(change: SystemChange): Promise<void> {
    const { record, before } = change;
    if (record.status !== before) { this.#bus.publish('system.status', { system: record.name, status: record.status }); }
    await this.#catalog.refreshAvailability(record.name);
  }
}
