/**
 * Where a sync keeps its working state, in the system's own store: one row per account and scope (`sync_scopes`: its
 * settings, state, delta cursor, progress, counts and last problem) and one row per synced item (`sync_items`: the
 * record it is, the scopes it is in, a hash of what was last written, its size). Values are JSON, so the tables never
 * change shape; keys are `varchar` so every store engine can index them.
 */
import { createHash } from 'node:crypto';
import type { StoreDb, SystemStore } from '../../store.ts';
import type { SyncState } from '../../sync/shapes.ts';
import { migration, type Migration } from '../store/migrations.ts';
import { t } from '../store/portable.ts';

/** What a sync keeps of each item. */
export interface SyncSettings {
  /** Days back (0: everything). */
  readonly backDays: number;
  /** Days ahead (calendars). */
  readonly aheadDays?: number | undefined;
  /** What is kept of each item (the system's own options). */
  readonly keep: string;
  /** Attachment details kept (mail). */
  readonly attachments?: boolean | undefined;
  /** Minutes between background syncs. */
  readonly everyMinutes: number;
}

/** A cleanup a scope's rows go through in the background. */
export interface SyncChore {
  /** `freeze`: mark its records no longer syncing (it was turned off); `delete`: remove them. */
  readonly kind: 'freeze' | 'delete';
  /** The last item row done (rows go in id order). */
  readonly after?: string | undefined;
}

/** One account's scope, as kept. */
export interface ScopeRow {
  /** `<account>\n<scope>` hashed. */
  readonly id: string;
  readonly owner: string;
  /** The connection's id. */
  readonly account: string;
  /** The account as the service names it (an email). */
  readonly accountLabel: string;
  readonly scope: string;
  readonly name: string;
  readonly state: SyncState;
  readonly settings: SyncSettings;
  /** `full`: copying what is there (newest first); `delta`: following changes from `position`. */
  readonly phase: 'full' | 'delta';
  /** Where the listing goes on: a page of the full copy, or the delta cursor. */
  readonly position?: string | undefined;
  /** Which full copy this is: items not seen in a full copy that started over are gone. */
  readonly pass: number;
  /** This full copy started over (a cursor too old, or the person asked): items it didn't see are removed at its end. */
  readonly reconcile?: boolean | undefined;
  readonly items: number;
  readonly bytes: number;
  readonly backlog?: number | undefined;
  /** How many the current full copy wrote so far. */
  readonly copied?: number | undefined;
  readonly lastOk?: number | undefined;
  readonly lastTry?: number | undefined;
  readonly nextDue?: number | undefined;
  /** A background run was started for it then (cleared when it syncs). */
  readonly started?: number | undefined;
  readonly cursorAt?: number | undefined;
  readonly error?: string | undefined;
  readonly errorAt?: number | undefined;
  /** Busy answers in a row (the wait grows with them). */
  readonly busy?: number | undefined;
  readonly chore?: SyncChore | undefined;
  /**
   * The service ids of the items whose new records a page sent to the hub and whose rows aren't kept yet: set before
   * the save, cleared in the page's transaction. Still set on the next page means the answer was lost (the link
   * dropped, the process stopped) after the hub may have saved them: that page looks for their records first
   * (`providerId`, `accountId`) and takes them over instead of making them again.
   */
  readonly pending?: readonly string[] | undefined;
  readonly created: number;
}

/** One synced item, as kept. */
export interface ItemRow {
  /** `<account>\n<item>` hashed. */
  readonly id: string;
  readonly account: string;
  readonly item: string;
  readonly owner: string;
  /** Its hub record. */
  readonly record: string;
  /** The scopes it is in. */
  readonly scopes: readonly string[];
  /** The full copy that last saw it, per scope. */
  readonly seen: Readonly<Record<string, number>>;
  /** A hash of what the sync last wrote (without when). */
  readonly hash: string;
  readonly bytes: number;
  readonly syncing: boolean;
}

/** The sync's tables. */
export interface SyncDb extends StoreDb {
  sync_scopes: { id: string; owner: string; value: unknown };
  sync_items: { id: string; account: string; value: unknown };
}

/** The sync's tables (sorted after a system's own `0xx`/`1xx` migrations; never changed once shipped). */
export const syncMigrations: readonly Migration[] = [
  migration('300-sync', async (db) => {
    await db.schema.createTable('sync_scopes')
      .addColumn('id', 'varchar(64)', (c) => c.primaryKey())
      .addColumn('owner', 'varchar(128)', (c) => c.notNull())
      .addColumn('value', t.json(), (c) => c.notNull())
      .execute();
    await db.schema.createIndex('sync_scopes_owner').on('sync_scopes').column('owner').execute();
    await db.schema.createTable('sync_items')
      .addColumn('id', 'varchar(64)', (c) => c.primaryKey())
      .addColumn('account', 'varchar(128)', (c) => c.notNull())
      .addColumn('value', t.json(), (c) => c.notNull())
      .execute();
    await db.schema.createIndex('sync_items_account').on('sync_items').columns(['account', 'id']).execute();
  }),
];

/** A short stable key. */
export const keyOf = (...parts: readonly string[]): string => createHash('sha256').update(parts.join('\n')).digest('hex');

/**
 * How many rows one statement reads by id or inserts: within every engine's limit on parameters (SQL Server takes
 * 2,100; an item row is 3).
 */
const ROWS_AT_ONCE = 200;

/** A list in parts of `ROWS_AT_ONCE`. */
function parts<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += ROWS_AT_ONCE) { out.push(items.slice(at, at + ROWS_AT_ONCE)); }
  return out;
}

/** A JSON value as kept (text on SQLite and SQL Server, an object on Postgres). */
function parsed<T>(value: unknown): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- written by this module only, as T
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}

/** The sync's rows in a store. */
export class SyncRows {
  readonly #db: SystemStore<SyncDb>;

  constructor(db: SystemStore<SyncDb>) {
    this.#db = db;
  }

  async scopes(where: { readonly owner?: string } = {}): Promise<ScopeRow[]> {
    let query = this.#db.selectFrom('sync_scopes').select(['value']);
    if (where.owner !== undefined) { query = query.where('owner', '=', where.owner); }
    const rows = await query.execute();
    return rows.map((row) => parsed<ScopeRow>(row.value)).sort((a, b) => a.created - b.created || a.name.localeCompare(b.name));
  }

  async scope(id: string): Promise<ScopeRow | undefined> {
    const row = await this.#db.selectFrom('sync_scopes').select(['value']).where('id', '=', id).executeTakeFirst();
    return row === undefined ? undefined : parsed<ScopeRow>(row.value);
  }

  async putScope(row: ScopeRow): Promise<void> {
    const value = JSON.stringify(row);
    const had = await this.#db.selectFrom('sync_scopes').select(['id']).where('id', '=', row.id).executeTakeFirst();
    if (had === undefined) { await this.#db.insertInto('sync_scopes').values({ id: row.id, owner: row.owner, value }).execute(); return; }
    await this.#db.updateTable('sync_scopes').set({ value }).where('id', '=', row.id).execute();
  }

  /** A scope's row read and replaced by `update` of it as it is now, in one transaction; undefined when it is gone. */
  async updateScope(id: string, update: (current: ScopeRow) => ScopeRow): Promise<ScopeRow | undefined> {
    return this.#db.transaction().execute(async (tx) => {
      const row = await tx.selectFrom('sync_scopes').select(['value']).where('id', '=', id).executeTakeFirst();
      if (row === undefined) { return undefined; }
      const next = update(parsed<ScopeRow>(row.value));
      await tx.updateTable('sync_scopes').set({ value: JSON.stringify(next) }).where('id', '=', id).execute();
      return next;
    });
  }

  async removeScope(id: string): Promise<void> {
    await this.#db.deleteFrom('sync_scopes').where('id', '=', id).execute();
  }

  async item(id: string): Promise<ItemRow | undefined> {
    const row = await this.#db.selectFrom('sync_items').select(['value']).where('id', '=', id).executeTakeFirst();
    return row === undefined ? undefined : parsed<ItemRow>(row.value);
  }

  async putItem(row: ItemRow): Promise<void> {
    const value = JSON.stringify(row);
    const had = await this.#db.selectFrom('sync_items').select(['id']).where('id', '=', row.id).executeTakeFirst();
    if (had === undefined) { await this.#db.insertInto('sync_items').values({ id: row.id, account: row.account, value }).execute(); return; }
    await this.#db.updateTable('sync_items').set({ value }).where('id', '=', row.id).execute();
  }

  async removeItem(id: string): Promise<void> {
    await this.#db.deleteFrom('sync_items').where('id', '=', id).execute();
  }

  /** Item rows by id, in one read per `ROWS_AT_ONCE` ids: the ones there. */
  async itemsById(ids: readonly string[]): Promise<Map<string, ItemRow>> {
    const out = new Map<string, ItemRow>();
    for (const part of parts([...new Set(ids)])) {
      const rows = await this.#db.selectFrom('sync_items').select(['value']).where('id', 'in', part).execute();
      for (const row of rows) {
        const item = parsed<ItemRow>(row.value);
        out.set(item.id, item);
      }
    }
    return out;
  }

  /**
   * A page's writes in one transaction: its item rows put (each replaced whole: removed, then inserted together), the
   * rows of items gone removed, and the scope's row read and replaced by `update` of it as it is now (the person may
   * have changed its state meanwhile). Gives the scope as written, or undefined when it is gone (deleted meanwhile).
   */
  async commitPage(page: { readonly items: readonly ItemRow[]; readonly remove: readonly string[]; readonly scope: string; readonly update: (current: ScopeRow) => ScopeRow }): Promise<ScopeRow | undefined> {
    return this.#db.transaction().execute(async (tx) => {
      const gone = [...new Set([...page.items.map((item) => item.id), ...page.remove])];
      for (const part of parts(gone)) { await tx.deleteFrom('sync_items').where('id', 'in', part).execute(); }
      for (const part of parts(page.items)) {
        await tx.insertInto('sync_items').values(part.map((item) => ({ id: item.id, account: item.account, value: JSON.stringify(item) }))).execute();
      }
      const row = await tx.selectFrom('sync_scopes').select(['value']).where('id', '=', page.scope).executeTakeFirst();
      if (row === undefined) { return undefined; }
      const next = page.update(parsed<ScopeRow>(row.value));
      await tx.updateTable('sync_scopes').set({ value: JSON.stringify(next) }).where('id', '=', page.scope).execute();
      return next;
    });
  }

  /** An account's item rows after `after`, in id order, at most `limit`. */
  async items(account: string, after: string | undefined, limit: number): Promise<ItemRow[]> {
    let query = this.#db.selectFrom('sync_items').select(['id', 'value']).where('account', '=', account);
    if (after !== undefined) { query = query.where('id', '>', after); }
    const rows = await query.orderBy('id').limit(limit).execute();
    return rows.map((row) => parsed<ItemRow>(row.value));
  }
}
