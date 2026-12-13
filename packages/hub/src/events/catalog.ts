/**
 * The event catalog (`eventTypes`): every event type the hub knows, as declared, with the admin's settings beside it.
 *
 * - **The hub's own** (`NATIVE_EVENTS`, under `hub/`) are written at start.
 * - **A system's** come from its contract's `emits`, synced whenever its contract is imported (`system.contract` on
 *   the bus) and, lazily, the first time it emits after one.
 * - **Record events** (`<system>/<Type>.created|updated|removed`) are written by the record-events emitter through
 *   `declare(…, 'record')`, which builds on this catalog.
 *
 * A type new to the catalog takes its declaration's default (on unless it says `off`). A type a system stops declaring
 * is kept as `gone`, so its stored events stay readable. When a system's update changes a payload type, gin's
 * `compatible()` decides: a type that still accepts the old one (new optional fields, wider enums) is fine; one that
 * doesn't (or drops a field the old had) is marked `changed`, which the trigger engine reads to pause the triggers that no longer type-check.
 *
 * Admin switches (`setEnabled`, `setSystemEnabled`, `update`) change settings, never declarations, and each is
 * reported (`hub/events.setting_changed`) through the `changed` listener the service wires; the admin API and pages
 * build on them.
 */
import { createHash } from 'node:crypto';
import type { Type } from '@aeye/gin';
import type { Logger } from '@ayepi/log';
import {
  canonicalJsonText, EventDecl, RecordEventDecl, eventDeclProblems, familyProblems, harnessRegistry, NATIVE_EVENTS, payloadFields, qualify,
  type ActorId, type EventOrigin, type EventSettings, type EventTypeRecord, type GinTypeDef, type Manifest, type QualifiedName, type SystemName,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';

/** The hub's own events' system. */
export const HUB_EVENTS_SYSTEM = 'hub' as SystemName; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the hub's reserved system name

/** The hash of a payload type: its canonical JSON, hashed. */
export function typeHashOf(def: GinTypeDef): string {
  return createHash('sha256').update(canonicalJsonText(def)).digest('hex').slice(0, 32);
}

/** The settings a type new to the catalog starts with. */
export function defaultSettings(decl: EventDecl): EventSettings {
  return {
    enabled: decl.default !== 'off',
    listeners: decl.listenable === 'admins' ? 'admins' : 'everyone',
    keep: 'full',
    embed: decl.search?.embed === true,
  };
}

/** A setting change, as reported (`hub/events.setting_changed`). */
export interface EventSettingChange {
  readonly event: QualifiedName;
  readonly setting: string;
  readonly from: string;
  readonly to: string;
  readonly by: ActorId;
}

/** What the catalog reads and tells. */
export interface EventCatalogDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Pick<Logger, 'info' | 'warn'>;
  /** A system's current contract (the hub catalog's stored manifest). */
  readonly manifest: (system: SystemName) => Promise<Manifest | undefined>;
  /** Called after an admin changed a setting. */
  readonly changed?: (change: EventSettingChange) => void;
}

/** One catalog entry with its payload type parsed, as the emit path uses it. */
export interface CatalogEntry {
  readonly record: EventTypeRecord;
  /** The payload as a live gin type, or undefined when it names types the plain registry can't parse. */
  readonly type: Type | undefined;
}

/**
 * The data step `events.catalog`: write the hub's own events, and the events every stored system contract declares,
 * into the catalog. Returns how many systems it read.
 */
export async function catalogStoredEvents(store: HubStore, catalog: Pick<EventCatalog, 'syncNative' | 'syncSystem'>): Promise<number> {
  await catalog.syncNative();
  const systems = await allRows(store.table('systems'));
  for (const system of systems) await catalog.syncSystem(system.name, true);
  return systems.length;
}

/** The event catalog. */
export class EventCatalog {
  readonly #deps: EventCatalogDeps;
  readonly #registry = harnessRegistry();
  /** Entries by name, kept until the catalog changes. */
  readonly #entries = new Map<string, CatalogEntry | null>();
  /** The manifest hash each system's events were last synced from. */
  readonly #synced = new Map<string, string>();
  /** Parsed payload types by hash. */
  readonly #types = new Map<string, Type | undefined>();

  constructor(deps: EventCatalogDeps) {
    this.#deps = deps;
  }

  /**
   * One type by its full name (`tasks/task.state_changed`), cached. `store` reads it through another store (a
   * transaction's: inside one, nothing else may be read).
   */
  async get(name: QualifiedName, store: HubStore = this.#deps.store): Promise<CatalogEntry | undefined> {
    const known = this.#entries.get(name);
    if (known !== undefined) return known ?? undefined;
    const record = await store.table('eventTypes').get(name);
    const entry = record === undefined ? null : { record, type: this.#typeOf(record.decl.payload, record.typeHash) };
    this.#entries.set(name, entry);
    return entry ?? undefined;
  }

  /** Every type of a system (all when none is named). */
  async list(system?: SystemName): Promise<EventTypeRecord[]> {
    return allRows(this.#deps.store.table('eventTypes'), system === undefined ? {} : { where: { system } });
  }

  /** The local names of a system's events that are on now. */
  async onNames(system: SystemName): Promise<string[]> {
    const prefix = `${system}/`;
    return (await this.list(system)).filter((type) => type.enabled && type.origin === 'declared' && type.status !== 'gone').map((type) => type.name.slice(prefix.length));
  }

  #typeOf(def: GinTypeDef, hash: string): Type | undefined {
    if (this.#types.has(hash)) return this.#types.get(hash);
    let type: Type | undefined;
    try { type = this.#registry.parse(def); } catch { type = undefined; }
    this.#types.set(hash, type);
    return type;
  }

  /** Write the hub's own events (at start): new ones with their defaults, changed ones updated, settings kept. */
  async syncNative(): Promise<void> {
    await this.declare(HUB_EVENTS_SYSTEM, NATIVE_EVENTS, 'native');
  }

  /**
   * Catalog a system's declared events from its current contract, when it changed since the last sync (or `force`).
   * Problems (a declaration the hub refuses, a family that disagrees with another system's) are logged and the event
   * left out; the rest are written.
   */
  async syncSystem(system: SystemName, force = false): Promise<void> {
    const manifest = await this.#deps.manifest(system);
    if (manifest === undefined) return;
    if (!force && this.#synced.get(system) === manifest.hash) return;
    await this.declare(system, manifest.emits ?? [], 'declared');
    this.#synced.set(system, manifest.hash);
  }

  /**
   * Write a system's declarations of one origin: new types with their defaults, existing ones with the new declaration
   * (settings kept; `changed` when the payload no longer accepts the old), and the ones it no longer declares `gone`.
   */
  async declare(system: SystemName, decls: readonly EventDecl[], origin: EventOrigin): Promise<void> {
    const store = this.#deps.store;
    const now = this.#deps.clock();
    const existing = new Map((await this.list(system)).filter((type) => type.origin === origin).map((type) => [type.name, type]));
    const accepted: EventDecl[] = [];
    for (const raw of decls) {
      const parsed = (origin === 'record' ? RecordEventDecl : EventDecl).safeParse(raw);
      const problems = parsed.success ? [...eventDeclProblems(parsed.data), ...(await this.#familyAcross(system, parsed.data))] : [parsed.error.message];
      if (!parsed.success || problems.length > 0) {
        this.#deps.log.warn('events.catalog.refused', { system, event: raw.name, problems: problems.join('; ') });
        continue;
      }
      accepted.push(parsed.data);
    }
    const seen = new Set<string>();
    for (const decl of accepted) {
      const name = qualify(system, decl.name);
      seen.add(name);
      const typeHash = typeHashOf(decl.payload);
      const had = existing.get(name);
      if (had === undefined) {
        await store.table('eventTypes').put({ name, system, origin, decl, typeHash, status: 'declared', updatedAt: now, ...defaultSettings(decl) });
        continue;
      }
      if (had.typeHash === typeHash && had.status === 'declared' && canonicalJsonText(had.decl) === canonicalJsonText(decl)) continue;
      const status = had.typeHash === typeHash || this.#accepts(decl.payload, had.decl.payload) ? 'declared' : 'changed';
      if (status === 'changed') this.#deps.log.warn('events.catalog.payload-broke', { event: name, hint: 'a breaking payload change: listeners whose programs no longer type-check are paused; declare <name>_v2 instead' });
      await store.table('eventTypes').put({ ...had, decl, typeHash, status, updatedAt: now });
    }
    for (const [name, had] of existing) {
      if (!seen.has(name) && had.status !== 'gone') await store.table('eventTypes').put({ ...had, status: 'gone', updatedAt: now });
    }
    this.#forget(system);
  }

  /**
   * Whether a new payload type keeps faith with the old: it accepts every value of the old (gin `compatible`: no field
   * narrowed, no new required field) and still has every field the old had (a listener reading one keeps finding it).
   * False when either doesn't parse.
   */
  #accepts(next: GinTypeDef, previous: GinTypeDef): boolean {
    const kept = new Set(payloadFields(next));
    if (!payloadFields(previous).every((field) => kept.has(field))) return false;
    try {
      return this.#registry.parse(next).compatible(this.#registry.parse(previous));
    } catch {
      return false;
    }
  }

  /** Problems with a family event against the same family declared by other systems. */
  async #familyAcross(system: SystemName, decl: EventDecl): Promise<string[]> {
    if (decl.family === undefined) return [];
    const others = (await allRows(this.#deps.store.table('eventTypes'), { where: { origin: 'declared' } }))
      .filter((type) => type.system !== system && type.decl.family === decl.family && type.status !== 'gone');
    const first = others[0];
    return first === undefined ? [] : familyProblems([{ name: first.name, decl: first.decl }, { name: qualify(system, decl.name), decl }]);
  }

  #forget(system: string): void {
    for (const name of [...this.#entries.keys()]) { if (name.startsWith(`${system}/`)) this.#entries.delete(name); }
  }

  /** Turn one event type on or off. */
  async setEnabled(name: QualifiedName, enabled: boolean, by: ActorId): Promise<EventTypeRecord> {
    return this.update(name, { enabled }, by);
  }

  /** Turn every event type of a system on or off (of one origin, or all). */
  async setSystemEnabled(system: SystemName, enabled: boolean, by: ActorId, origin?: EventOrigin): Promise<number> {
    let changed = 0;
    for (const type of await this.list(system)) {
      if (origin !== undefined && type.origin !== origin) continue;
      if (type.enabled === enabled) continue;
      await this.update(type.name, { enabled }, by);
      changed += 1;
    }
    return changed;
  }

  /**
   * Change an event type's settings. A declaration's `listenable: 'admins'` is a floor an admin can only tighten: who
   * may listen stays admins.
   */
  async update(name: QualifiedName, patch: Partial<EventSettings>, by: ActorId): Promise<EventTypeRecord> {
    const had = await this.#deps.store.table('eventTypes').get(name);
    if (had === undefined) throw new Error(`no event type ${name}`);
    const next: EventTypeRecord = { ...had, ...patch, updatedBy: by, updatedAt: this.#deps.clock() };
    if (had.decl.listenable === 'admins') Object.assign(next, { listeners: 'admins' });
    await this.#deps.store.table('eventTypes').put(next);
    this.#entries.delete(name);
    for (const setting of Object.keys(patch) as Array<keyof EventSettings>) { // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the keys of a settings patch
      const from = JSON.stringify(had[setting] ?? null);
      const to = JSON.stringify(next[setting] ?? null);
      if (from !== to) this.#deps.changed?.({ event: name, setting, from, to, by });
    }
    return next;
  }
}
