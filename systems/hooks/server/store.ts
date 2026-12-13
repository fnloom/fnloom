/**
 * What the hook engine keeps in the hooks system's store (`ctx.store`, wherever the admin put it): one row per
 * recent firing (its status, the event or events it fired on, its run, its record, its place in a cause chain) and a
 * small state table: each hook's own state (its breaker, the hours it was throttled, a pause it gave itself, a type
 * that changed under it, the last firing that ran for `previous`), each key's (the last firing, whether a `once` key
 * fired) and each open window (the events a debounce or batch is gathering, and when it is due).
 *
 * The firing records themselves are the hub's (`hooks/Firing`, the owner's); these rows let a settled run find its
 * firing, keep each key's firings in order, count a hook's and a person's firings for the limits, and walk the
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

/** One link of a cause chain: a hook fired on a key. */
export const ChainLink = z.object({ hook: z.string(), key: z.string() });
export type ChainLink = z.infer<typeof ChainLink>;

/** One firing as the engine tracks it. */
export const FiringRow = z.object({
  /** `<hook>:<event id>`; a batch `<hook>:batch:<first event id>`; a test `<hook>:test:<n>`. */
  id: z.string(),
  hook: QualifiedName,
  owner: ActorId,
  version: z.number().int().min(1),
  key: z.string(),
  status: FiringStatus,
  /** The events it fires on (one, or a batch's), as the hub delivered them. */
  events: z.array(EventView),
  /** The hooks and keys that fired earlier in this event's cause chain, and this one. */
  chain: z.array(ChainLink),
  run: RunId.optional(),
  args: Json.optional(),
  created: z.number().int(),
  startedAt: z.number().int().optional(),
  endedAt: z.number().int().optional(),
  cost: Usd.optional(),
  /** The one line its owner was (or would have been) told. */
  summary: z.string().optional(),
  /** Its `hooks/Firing` record. */
  record: RecordId.optional(),
  manual: z.boolean(),
  /** While waiting for approval: when it gives up. */
  until: z.number().int().optional(),
  /** Whether telling its owner was decided (sent, or not to be sent). */
  told: z.boolean(),
});
export type FiringRow = z.infer<typeof FiringRow>;

/** A hook's own state. */
export const Hookstate = z.object({
  hook: QualifiedName,
  /** Failed firings in a row. */
  failures: z.number().int().min(0),
  /** The hours (`YYYY-MM-DDTHH`) it hit its rate cap, newest last. */
  throttled: z.array(z.string()),
  /** A pause it gave itself (the breaker), until its owner resumes it. */
  broken: z.object({ at: z.number().int(), why: z.string() }).optional(),
  /** An event type changed under it: why, and whether its owner was told. */
  stale: z.object({ why: z.string(), told: z.boolean() }).optional(),
  /** Its firings that ran, for `hook.firings`. */
  ran: z.number().int().min(0),
  /** Events its condition skipped (counted, not all kept). */
  skipped: z.number().int().min(0),
  /** The last firing that ran or failed, for `previous`. */
  previous: z.object({ at: z.number().int(), status: z.string(), result: Json.optional() }).optional(),
  prunedAt: z.number().int().optional(),
});
export type Hookstate = z.infer<typeof Hookstate>;

/** A key's state: its last firing and whether a `once` key fired. */
export const KeyState = z.object({ lastAt: z.number().int(), fired: z.boolean() });
export type KeyState = z.infer<typeof KeyState>;

/** A window gathering events for one hook and key (debounce or batch). */
export const WindowRow = z.object({
  hook: QualifiedName,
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
export interface HooksDb extends StoreDb {
  hook_firings: { id: string; hook: string; owner: string; key: string; status: string; run: string | null; created: number; started: number | null; value: unknown };
  hook_state: { id: string; kind: string; due: number | null; value: unknown };
}

/** The hooks system's store, as its code sees it. */
export type HooksStore = SystemStore<HooksDb>;

/** The store's migrations. Keys are `varchar` (SQL Server can't index longer text); never change one once shipped. */
export const hooksMigrations: readonly Migration[] = [
  migration('001-engine', async (db) => {
    await db.schema.createTable('hook_firings')
      .addColumn('id', 'varchar(450)', (c) => c.primaryKey())
      .addColumn('hook', 'varchar(255)', (c) => c.notNull())
      .addColumn('owner', 'varchar(128)', (c) => c.notNull())
      .addColumn('key', 'varchar(450)', (c) => c.notNull())
      .addColumn('status', 'varchar(32)', (c) => c.notNull())
      .addColumn('run', 'varchar(128)')
      .addColumn('created', 'bigint', (c) => c.notNull())
      .addColumn('started', 'bigint')
      .addColumn('value', t.json(), (c) => c.notNull())
      .execute();
    await db.schema.createIndex('hook_firings_run').on('hook_firings').column('run').execute();
    await db.schema.createIndex('hook_firings_hook').on('hook_firings').columns(['hook', 'status']).execute();
    await db.schema.createIndex('hook_firings_owner').on('hook_firings').columns(['owner', 'started']).execute();
    await db.schema.createIndex('hook_firings_status').on('hook_firings').columns(['status', 'created']).execute();
    await db.schema.createTable('hook_state')
      .addColumn('id', 'varchar(450)', (c) => c.primaryKey())
      .addColumn('kind', 'varchar(16)', (c) => c.notNull())
      .addColumn('due', 'bigint')
      .addColumn('value', t.json(), (c) => c.notNull())
      .execute();
    await db.schema.createIndex('hook_state_due').on('hook_state').columns(['kind', 'due']).execute();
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

const stateId = (hook: string): string => `t:${hook}`;
const keyId = (hook: string, key: string): string => `k:${hook}\u0000${key}`.slice(0, 450);
const windowId = (hook: string, key: string): string => `w:${hook}\u0000${key}`.slice(0, 450);

/** How many rows an update changed, as Kysely reports it. */
const updated = (result: { readonly numUpdatedRows: bigint }): number => Number(result.numUpdatedRows);

/** The engine's tables in the store, one step at a time. */
export class EngineStore {
  readonly db: HooksStore;
  #turn: Promise<unknown> = Promise.resolve();

  constructor(db: HooksStore) {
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
      const row = await this.db.selectFrom('hook_firings').select('value').where('run', '=', run).executeTakeFirst();
      return row === undefined ? undefined : FiringRow.parse(ValueRow.parse(row).value);
    });
  }

  /** Every firing of the event (a hook's run that caused another event is found by its event). */
  firingsOfEvent(eventId: string): Promise<FiringRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('hook_firings').select('value').where('id', 'like', `%:${eventId}`).execute();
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
      const rows = await this.db.selectFrom('hook_firings').select('value').where('status', '=', 'matched').orderBy('created').limit(limit).execute();
      return rows.map((row) => FiringRow.parse(ValueRow.parse(row).value));
    });
  }

  /** A hook's firings still going (running or waiting). */
  going(hook?: string): Promise<FiringRow[]> {
    return this.#step(async () => {
      let query = this.db.selectFrom('hook_firings').select('value').where('status', 'in', GOING);
      if (hook !== undefined) query = query.where('hook', '=', hook);
      const rows = await query.execute();
      return rows.map((row) => FiringRow.parse(ValueRow.parse(row).value));
    });
  }

  /** How many of a hook's firings started since a time (its rate limits). */
  startedSince(hook: string, since: number): Promise<number> {
    return this.#step(async () => {
      const row = await this.db.selectFrom('hook_firings').select((eb) => eb.fn.countAll().as('n'))
        .where('hook', '=', hook).where('started', '>=', since).executeTakeFirst();
      return CountRow.parse(row ?? { n: 0 }).n;
    });
  }

  /** How many of a person's firings started since a time (the per-person limit). */
  ownerStartedSince(owner: string, since: number): Promise<number> {
    return this.#step(async () => {
      const row = await this.db.selectFrom('hook_firings').select((eb) => eb.fn.countAll().as('n'))
        .where('owner', '=', owner).where('started', '>=', since).executeTakeFirst();
      return CountRow.parse(row ?? { n: 0 }).n;
    });
  }

  /** What a hook's firings that started since a time spent, and how many of them are still going. */
  spentSince(hook: string, since: number): Promise<{ spent: number; going: number }> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('hook_firings').select('value').where('hook', '=', hook).where('started', '>=', since).execute();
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

  /** A hook's newest skipped firings past the newest `keep`, oldest first (their records are pruned). */
  skippedPast(hook: string, keep: number): Promise<FiringRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('hook_firings').select('value').where('hook', '=', hook).where('status', '=', 'skipped').orderBy('created', 'desc').execute();
      return rows.slice(keep).map((row) => FiringRow.parse(ValueRow.parse(row).value));
    });
  }

  /** Every settled firing older than a time whose telling was decided. */
  settledBefore(before: number): Promise<FiringRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('hook_firings').select('value').where('created', '<', before).where('status', 'not in', ACTIVE).execute();
      return rows.map((row) => FiringRow.parse(ValueRow.parse(row).value)).filter((row) => row.told);
    });
  }

  /** Settled firings whose telling wasn't decided (the system stopped between the two). */
  untold(): Promise<FiringRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('hook_firings').select('value').where('status', 'not in', ACTIVE).where('created', '>', 0).execute();
      return rows.map((row) => FiringRow.parse(ValueRow.parse(row).value)).filter((row) => !row.told);
    });
  }

  removeFirings(ids: readonly string[]): Promise<void> {
    return this.#step(async () => {
      if (ids.length > 0) await this.db.deleteFrom('hook_firings').where('id', 'in', [...ids]).execute();
    });
  }

  async #firing(id: string): Promise<FiringRow | undefined> {
    const row = await this.db.selectFrom('hook_firings').select('value').where('id', '=', id).executeTakeFirst();
    return row === undefined ? undefined : FiringRow.parse(ValueRow.parse(row).value);
  }

  async #putFiring(row: FiringRow): Promise<FiringRow> {
    const value = FiringRow.parse(row);
    const changed = updated(await this.db.updateTable('hook_firings').set({ status: value.status, run: value.run ?? null, started: value.startedAt ?? null, value }).where('id', '=', value.id).executeTakeFirst());
    if (changed === 0) {
      await this.db.insertInto('hook_firings').values({
        id: value.id, hook: value.hook, owner: value.owner, key: value.key.slice(0, 450), status: value.status, run: value.run ?? null, created: value.created, started: value.startedAt ?? null, value,
      }).execute();
    }
    return value;
  }

  // ─── state ──────────────────────────────────────────────────────────────────

  state(hook: string): Promise<Hookstate> {
    return this.#step(() => this.#state(hook));
  }

  updateState(hook: string, change: (state: Hookstate) => Hookstate): Promise<Hookstate> {
    return this.#step(async () => {
      const next = Hookstate.parse(change(await this.#state(hook)));
      await this.#put(stateId(hook), 'hook', null, next);
      return next;
    });
  }

  key(hook: string, key: string): Promise<KeyState | undefined> {
    return this.#step(async () => {
      const value = await this.#get(keyId(hook, key));
      return value === undefined ? undefined : KeyState.parse(value);
    });
  }

  putKey(hook: string, key: string, state: KeyState): Promise<void> {
    return this.#step(() => this.#put(keyId(hook, key), 'key', null, KeyState.parse(state)));
  }

  window(hook: string, key: string): Promise<WindowRow | undefined> {
    return this.#step(async () => {
      const value = await this.#get(windowId(hook, key));
      return value === undefined ? undefined : WindowRow.parse(value);
    });
  }

  putWindow(row: WindowRow): Promise<void> {
    return this.#step(() => this.#put(windowId(row.hook, row.key), 'window', row.due, WindowRow.parse(row)));
  }

  removeWindow(hook: string, key: string): Promise<void> {
    return this.#step(async () => { await this.db.deleteFrom('hook_state').where('id', '=', windowId(hook, key)).execute(); });
  }

  /** Windows due at or before a time. */
  dueWindows(now: number): Promise<WindowRow[]> {
    return this.#step(async () => {
      const rows = await this.db.selectFrom('hook_state').select('value').where('kind', '=', 'window').where('due', '<=', now).orderBy('due').execute();
      return rows.map((row) => WindowRow.parse(ValueRow.parse(row).value));
    });
  }

  /** Forget a removed hook's state, keys and windows. */
  forget(hook: string): Promise<void> {
    return this.#step(async () => {
      await this.db.deleteFrom('hook_state').where('id', '=', stateId(hook)).execute();
      await this.db.deleteFrom('hook_state').where('id', 'like', `k:${hook}\u0000%`).execute();
      await this.db.deleteFrom('hook_state').where('id', 'like', `w:${hook}\u0000%`).execute();
    });
  }

  async #state(hook: string): Promise<Hookstate> {
    const value = await this.#get(stateId(hook));
    return value === undefined ? { hook: QualifiedName.parse(hook), failures: 0, throttled: [], ran: 0, skipped: 0 } : Hookstate.parse(value);
  }

  async #get(id: string): Promise<unknown> {
    const row = await this.db.selectFrom('hook_state').select('value').where('id', '=', id).executeTakeFirst();
    return row === undefined ? undefined : ValueRow.parse(row).value;
  }

  async #put(id: string, kind: string, due: number | null, value: unknown): Promise<void> {
    const changed = updated(await this.db.updateTable('hook_state').set({ due, value }).where('id', '=', id).executeTakeFirst());
    if (changed === 0) await this.db.insertInto('hook_state').values({ id, kind, due, value }).execute();
  }
}
