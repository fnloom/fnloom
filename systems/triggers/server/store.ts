/**
 * What the trigger engine keeps in the triggers system's store (`ctx.store`, wherever the admin put it): one row per
 * recent firing (its status, the event or events it fired on, its run, its record, its place in a cause chain) and a
 * small state table: each trigger's own state (its breaker, the hours it was throttled, a pause it gave itself, a type
 * that changed under it, the last firing that ran for `previous`), each key's (the last firing, whether a `once` key
 * fired) and each open window (the events a debounce or batch is gathering, and when it is due).
 *
 * The firing records themselves are the hub's (`triggers/Firing`, the owner's); these rows let a settled run find its
 * firing, keep each key's firings in order, count a trigger's and a person's firings for the limits, and walk the
 * cause chain for the loop guards.
 *
 * Every method is one step, run one at a time in this process, so a change made of a read and a write never loses
 * another made meanwhile.
 */
import { migration, t, type Migration } from '@fnloom/sdk/server';
import type { StoreDb, SystemStore } from '@fnloom/sdk';
import { z } from 'zod';
import { ActorId, EventView, Json, QualifiedName, RecordId, RunId, Usd } from '@fnloom/core';
import { FiringStatus } from '../shared/types.ts';

/** One link of a cause chain: a trigger fired on a key. */
export const ChainLink = z.object({ trigger: z.string(), key: z.string() });
export type ChainLink = z.infer<typeof ChainLink>;

/** One firing as the engine tracks it. */
export const FiringRow = z.object({
  /** `<trigger>:<event id>`; a batch `<trigger>:batch:<first event id>`; a test `<trigger>:test:<n>`. */
  id: z.string(),
  trigger: QualifiedName,
  owner: ActorId,
  version: z.number().int().min(1),
  key: z.string(),
  status: FiringStatus,
  /** The events it fires on (one, or a batch's), as the hub delivered them. */
  events: z.array(EventView),
  /** The triggers and keys that fired earlier in this event's cause chain, and this one. */
  chain: z.array(ChainLink),
  run: RunId.optional(),
  args: Json.optional(),
  created: z.number().int(),
  startedAt: z.number().int().optional(),
  endedAt: z.number().int().optional(),
  cost: Usd.optional(),
  /** The one line its owner was (or would have been) told. */
  summary: z.string().optional(),
  /** Its `triggers/Firing` record. */
  record: RecordId.optional(),
  manual: z.boolean(),
  /** While waiting for approval: when it gives up. */
  until: z.number().int().optional(),
  /** Whether telling its owner was decided (sent, or not to be sent). */
  told: z.boolean(),
});
export type FiringRow = z.infer<typeof FiringRow>;

/** A trigger's own state. */
export const TriggerState = z.object({
  trigger: QualifiedName,
  /** Failed firings in a row. */
  failures: z.number().int().min(0),
  /** The hours (`YYYY-MM-DDTHH`) it hit its rate cap, newest last. */
  throttled: z.array(z.string()),
  /** A pause it gave itself (the breaker), until its owner resumes it. */
  broken: z.object({ at: z.number().int(), why: z.string() }).optional(),
  /** An event type changed under it: why, and whether its owner was told. */
  stale: z.object({ why: z.string(), told: z.boolean() }).optional(),
  /** Its firings that ran, for `trigger.firings`. */
  ran: z.number().int().min(0),
  /** Events its condition skipped (counted, not all kept). */
  skipped: z.number().int().min(0),
  /** The last firing that ran or failed, for `previous`. */
  previous: z.object({ at: z.number().int(), status: z.string(), result: Json.optional() }).optional(),
  prunedAt: z.number().int().optional(),
});
export type TriggerState = z.infer<typeof TriggerState>;

/** A key's state: its last firing and whether a `once` key fired. */
export const KeyState = z.object({ lastAt: z.number().int(), fired: z.boolean() });
export type KeyState = z.infer<typeof KeyState>;

/** A window gathering events for one trigger and key (debounce or batch). */
export const WindowRow = z.object({
  trigger: QualifiedName,
  owner: ActorId,
  version: z.number().int().min(1),
  key: z.string(),
  mode: z.enum(['debounce', 'batch']),
  start: z.number().int(),
  due: z.number().int(),
  events: z.array(EventView),
  chain: z.array(ChainLink),
});
export type WindowRow = z.infer<typeof WindowRow>;

/** The engine's tables, as Kysely sees them. Times are milliseconds (`bigint`). */
export interface TriggersDb extends StoreDb {
  trigger_firings: { id: string; trigger: string; owner: string; key: string; status: string; run: string | null; created: number; started: number | null; value: unknown };
  trigger_state: { id: string; kind: string; due: number | null; value: unknown };
}

/** The triggers system's store, as its code sees it. */
export type TriggersStore = SystemStore<TriggersDb>;

/** The store's migrations. Keys are `varchar` (SQL Server can't index longer text); never change one once shipped. */
export const triggersMigrations: readonly Migration[] = [
  migration('001-engine', async (db) => {
    await db.schema.createTable('trigger_firings')
      .addColumn('id', 'varchar(450)', (c) => c.primaryKey())
      .addColumn('trigger', 'varchar(255)', (c) => c.notNull())
      .addColumn('owner', 'varchar(128)', (c) => c.notNull())
      .addColumn('key', 'varchar(450)', (c) => c.notNull())
      .addColumn('status', 'varchar(32)', (c) => c.notNull())
      .addColumn('run', 'varchar(128)')
      .addColumn('created', 'bigint', (c) => c.notNull())
      .addColumn('started', 'bigint')
      .addColumn('value', t.json(), (c) => c.notNull())
      .execute();
    await db.schema.createIndex('trigger_firings_run').on('trigger_firings').column('run').execute();
    await db.schema.createIndex('trigger_firings_trigger').on('trigger_firings').columns(['trigger', 'status']).execute();
    await db.schema.createIndex('trigger_firings_owner').on('trigger_firings').columns(['owner', 'started']).execute();
    await db.schema.createIndex('trigger_firings_status').on('trigger_firings').columns(['status', 'created']).execute();
    await db.schema.createTable('trigger_state')
      .addColumn('id', 'varchar(450)', (c) => c.primaryKey())
      .addColumn('kind', 'varchar(16)', (c) => c.notNull())
      .addColumn('due', 'bigint')
      .addColumn('value', t.json(), (c) => c.notNull())
      .execute();
    await db.schema.createIndex('trigger_state_due').on('trigger_state').columns(['kind', 'due']).execute();
  }),
];

/** Numbers as engines give them back: Postgres sends `bigint` and counts as text. */
const CountRow = z.object({ n: z.coerce.number() });
const SumRow = z.object({ value: z.unknown() });
const ValueRow = z.object({ value: z.unknown() });

/** The statuses of a firing still to settle. */
export const ACTIVE: readonly FiringStatus[] = ['matched', 'running', 'waiting'];
/** The statuses of a firing whose run is going. */
export const GOING: readonly FiringStatus[] = ['running', 'waiting'];

const stateId = (trigger: string): string => `t:${trigger}`;
const keyId = (trigger: string, key: string): string => `k:${trigger}\u0000${key}`.slice(0, 450);
const windowId = (trigger: string, key: string): string => `w:${trigger}\u0000${key}`.slice(0, 450);

/** How many rows an update changed, as Kysely reports it. */
const updated = (result: { readonly numUpdatedRows: bigint }): number => Number(result.numUpdatedRows);

/** The engine's tables in the store, one step at a time. */
export class EngineStore {
  readonly db: TriggersStore;
  #turn: Promise<unknown> = Promise.resolve();

  constructor(db: TriggersStore) {
    this.db = db;
  }

  /** Run one step after the ones before it. */
  #step<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#turn.then(work, work);
    this.#turn = next.catch(() => undefined);
    return next;
  }

  // ─── firings ────────────────────────────────────────────────────────────────

  firing(id: string): Promise<FiringRow | undefined> {
    return this.#step(() => this.#firing(id));
  }

  firingByRun(run: string): Promise<FiringRow | undefined> {
    return this.#step(async () => {
      const row = await this.db.selectFrom('trigger_firings').select('value').where('run', '=', run).executeTakeFirst();
      return row === undefined ? undefined : FiringRow.parse(ValueRow.parse(row).value);
    });
  }

  /** Every firing of the event (a trigger's run that caused another event is found by its event). */
  firingsOfEvent(eventId: string): Promise<FiringRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('trigger_firings').select('value').where('id', 'like', `%:${eventId}`).execute();
      return rows.map((row) => FiringRow.parse(ValueRow.parse(row).value));
    });
  }

  putFiring(row: FiringRow): Promise<FiringRow> {
    return this.#step(() => this.#putFiring(row));
  }

  /** Write a firing only when there is none with its id: false when it was there (a re-delivered event). */
  addFiring(row: FiringRow): Promise<boolean> {
    return this.#step(async () => {
      if (await this.#firing(row.id) !== undefined) return false;
      await this.#putFiring(row);
      return true;
    });
  }

  /** Change a firing's row; nothing when there is none. */
  updateFiring(id: string, change: (row: FiringRow) => FiringRow): Promise<FiringRow | undefined> {
    return this.#step(async () => {
      const row = await this.#firing(id);
      return row === undefined ? undefined : this.#putFiring(change(row));
    });
  }

  /** Firings waiting to start, oldest first. */
  matched(limit = 200): Promise<FiringRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('trigger_firings').select('value').where('status', '=', 'matched').orderBy('created').limit(limit).execute();
      return rows.map((row) => FiringRow.parse(ValueRow.parse(row).value));
    });
  }

  /** A trigger's firings still going (running or waiting). */
  going(trigger?: string): Promise<FiringRow[]> {
    return this.#step(async () => {
      let query = this.db.selectFrom('trigger_firings').select('value').where('status', 'in', GOING);
      if (trigger !== undefined) query = query.where('trigger', '=', trigger);
      const rows = await query.execute();
      return rows.map((row) => FiringRow.parse(ValueRow.parse(row).value));
    });
  }

  /** How many of a trigger's firings started since a time (its rate limits). */
  startedSince(trigger: string, since: number): Promise<number> {
    return this.#step(async () => {
      const row = await this.db.selectFrom('trigger_firings').select((eb) => eb.fn.countAll().as('n'))
        .where('trigger', '=', trigger).where('started', '>=', since).executeTakeFirst();
      return CountRow.parse(row ?? { n: 0 }).n;
    });
  }

  /** How many of a person's firings started since a time (the per-person limit). */
  ownerStartedSince(owner: string, since: number): Promise<number> {
    return this.#step(async () => {
      const row = await this.db.selectFrom('trigger_firings').select((eb) => eb.fn.countAll().as('n'))
        .where('owner', '=', owner).where('started', '>=', since).executeTakeFirst();
      return CountRow.parse(row ?? { n: 0 }).n;
    });
  }

  /** What a trigger's firings that started since a time spent, and how many of them are still going. */
  spentSince(trigger: string, since: number): Promise<{ spent: number; going: number }> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('trigger_firings').select('value').where('trigger', '=', trigger).where('started', '>=', since).execute();
      let spent = 0;
      let going = 0;
      for (const row of rows) {
        const firing = FiringRow.parse(SumRow.parse(row).value);
        spent += firing.cost ?? 0;
        if (GOING.includes(firing.status)) going += 1;
      }
      return { spent, going };
    });
  }

  /** A trigger's newest skipped firings past the newest `keep`, oldest first (their records are pruned). */
  skippedPast(trigger: string, keep: number): Promise<FiringRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('trigger_firings').select('value').where('trigger', '=', trigger).where('status', '=', 'skipped').orderBy('created', 'desc').execute();
      return rows.slice(keep).map((row) => FiringRow.parse(ValueRow.parse(row).value));
    });
  }

  /** Every settled firing older than a time whose telling was decided. */
  settledBefore(before: number): Promise<FiringRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('trigger_firings').select('value').where('created', '<', before).where('status', 'not in', ACTIVE).execute();
      return rows.map((row) => FiringRow.parse(ValueRow.parse(row).value)).filter((row) => row.told);
    });
  }

  /** Settled firings whose telling wasn't decided (the system stopped between the two). */
  untold(): Promise<FiringRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('trigger_firings').select('value').where('status', 'not in', ACTIVE).where('created', '>', 0).execute();
      return rows.map((row) => FiringRow.parse(ValueRow.parse(row).value)).filter((row) => !row.told);
    });
  }

  removeFirings(ids: readonly string[]): Promise<void> {
    return this.#step(async () => {
      if (ids.length > 0) await this.db.deleteFrom('trigger_firings').where('id', 'in', [...ids]).execute();
    });
  }

  async #firing(id: string): Promise<FiringRow | undefined> {
    const row = await this.db.selectFrom('trigger_firings').select('value').where('id', '=', id).executeTakeFirst();
    return row === undefined ? undefined : FiringRow.parse(ValueRow.parse(row).value);
  }

  async #putFiring(row: FiringRow): Promise<FiringRow> {
    const value = FiringRow.parse(row);
    const changed = updated(await this.db.updateTable('trigger_firings').set({ status: value.status, run: value.run ?? null, started: value.startedAt ?? null, value }).where('id', '=', value.id).executeTakeFirst());
    if (changed === 0) {
      await this.db.insertInto('trigger_firings').values({
        id: value.id, trigger: value.trigger, owner: value.owner, key: value.key.slice(0, 450), status: value.status, run: value.run ?? null, created: value.created, started: value.startedAt ?? null, value,
      }).execute();
    }
    return value;
  }

  // ─── state ──────────────────────────────────────────────────────────────────

  state(trigger: string): Promise<TriggerState> {
    return this.#step(() => this.#state(trigger));
  }

  updateState(trigger: string, change: (state: TriggerState) => TriggerState): Promise<TriggerState> {
    return this.#step(async () => {
      const next = TriggerState.parse(change(await this.#state(trigger)));
      await this.#put(stateId(trigger), 'trigger', null, next);
      return next;
    });
  }

  key(trigger: string, key: string): Promise<KeyState | undefined> {
    return this.#step(async () => {
      const value = await this.#get(keyId(trigger, key));
      return value === undefined ? undefined : KeyState.parse(value);
    });
  }

  putKey(trigger: string, key: string, state: KeyState): Promise<void> {
    return this.#step(() => this.#put(keyId(trigger, key), 'key', null, KeyState.parse(state)));
  }

  window(trigger: string, key: string): Promise<WindowRow | undefined> {
    return this.#step(async () => {
      const value = await this.#get(windowId(trigger, key));
      return value === undefined ? undefined : WindowRow.parse(value);
    });
  }

  putWindow(row: WindowRow): Promise<void> {
    return this.#step(() => this.#put(windowId(row.trigger, row.key), 'window', row.due, WindowRow.parse(row)));
  }

  removeWindow(trigger: string, key: string): Promise<void> {
    return this.#step(async () => { await this.db.deleteFrom('trigger_state').where('id', '=', windowId(trigger, key)).execute(); });
  }

  /** Windows due at or before a time. */
  dueWindows(now: number): Promise<WindowRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('trigger_state').select('value').where('kind', '=', 'window').where('due', '<=', now).orderBy('due').execute();
      return rows.map((row) => WindowRow.parse(ValueRow.parse(row).value));
    });
  }

  /** Forget a removed trigger's state, keys and windows. */
  forget(trigger: string): Promise<void> {
    return this.#step(async () => {
      await this.db.deleteFrom('trigger_state').where('id', '=', stateId(trigger)).execute();
      await this.db.deleteFrom('trigger_state').where('id', 'like', `k:${trigger}\u0000%`).execute();
      await this.db.deleteFrom('trigger_state').where('id', 'like', `w:${trigger}\u0000%`).execute();
    });
  }

  async #state(trigger: string): Promise<TriggerState> {
    const value = await this.#get(stateId(trigger));
    return value === undefined ? { trigger: QualifiedName.parse(trigger), failures: 0, throttled: [], ran: 0, skipped: 0 } : TriggerState.parse(value);
  }

  async #get(id: string): Promise<unknown> {
    const row = await this.db.selectFrom('trigger_state').select('value').where('id', '=', id).executeTakeFirst();
    return row === undefined ? undefined : ValueRow.parse(row).value;
  }

  async #put(id: string, kind: string, due: number | null, value: unknown): Promise<void> {
    const changed = updated(await this.db.updateTable('trigger_state').set({ due, value }).where('id', '=', id).executeTakeFirst());
    if (changed === 0) await this.db.insertInto('trigger_state').values({ id, kind, due, value }).execute();
  }
}
