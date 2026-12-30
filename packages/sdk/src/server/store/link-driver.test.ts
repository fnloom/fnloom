/**
 * The hub store engine's link driver on its own: Kysely over `LinkDialect`, its statements answered by a hub double
 * that runs them on a real SQLite file in memory and keeps one transaction lease at a time, as the hub's store host
 * does. Statements travel as compiled SQL with their parameters encoded (bytes as base64, booleans as 0/1), rows come
 * back decoded, a transaction's statements carry its lease, and commit and rollback end it.
 */
import Database from 'better-sqlite3';
import { Kysely, sql, type DatabaseConnection, type Driver } from 'kysely';
import { cellValue, LinkLimits, storeCell, StoreLeaseId, type StoreCell, type StoreStatement } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { HubAccess, HubLink } from '../link.ts';
import { LinkDialect } from './link-driver.ts';

interface Db {
  items: { id: string; n: number; blob: Uint8Array | null; flag: number };
}

interface Sent { readonly name: string; readonly data: unknown; readonly signal: AbortSignal | undefined }

/** A hub that runs the link's store statements on one SQLite file, one lease at a time. */
class StoreHub {
  readonly sent: Sent[] = [];
  readonly db = new Database(':memory:');
  lease: StoreLeaseId | undefined;
  readies = 0;
  #leases = 0;

  access(): HubAccess {
    const link = { call: (name: string, data: unknown, options?: { signal?: AbortSignal }) => this.#answer(name, data, options?.signal) };
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the driver only ever uses `call`; this double answers it
    const hub = link as unknown as HubLink;
    return {
      ready: () => { this.readies += 1; return Promise.resolve(hub); },
      now: () => hub,
      limits: () => LinkLimits.parse({ maxFrame: 4_096, maxChunk: 4_096, heartbeat: 1_000 }),
    };
  }

  #answer(name: string, data: unknown, signal: AbortSignal | undefined): Promise<unknown> {
    this.sent.push({ name, data, signal });
    try {
      return Promise.resolve(this.#handle(name, data));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  #handle(name: string, data: unknown): unknown {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the bodies the store endpoints take
    const body = data as Partial<StoreStatement> & { lease?: StoreLeaseId };
    if (name === 'storeBegin') {
      if (this.lease !== undefined) { throw new Error('a transaction is open'); }
      this.#leases += 1;
      this.lease = StoreLeaseId.parse(`lease_${String(this.#leases).padStart(8, '0')}`);
      this.db.exec('BEGIN');
      return { lease: this.lease, expiresAt: Date.now() + 30_000 };
    }
    if (name === 'storeCommit' || name === 'storeRollback') {
      if (body.lease !== this.lease) { throw new Error('that lease is no longer open'); }
      this.db.exec(name === 'storeCommit' ? 'COMMIT' : 'ROLLBACK');
      this.lease = undefined;
      return {};
    }
    if (name !== 'storeRun') { throw new Error(`unexpected ${name}`); }
    if (this.lease !== undefined && body.lease !== this.lease) { throw new Error('the store is in another transaction'); }
    const params = (body.params ?? []).map((cell: StoreCell) => {
      const value = cellValue(cell);
      return value instanceof Uint8Array ? Buffer.from(value) : value;
    });
    const statement = this.db.prepare(body.sql ?? '');
    if (statement.reader) {
      const rows = statement.all(...params) as Record<string, unknown>[]; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- better-sqlite3 rows
      return { rows: rows.map((row) => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, storeCell(value instanceof Buffer ? new Uint8Array(value) : value)]))) };
    }
    const info = statement.run(...params);
    return { rows: [], changes: info.changes, insertId: Number(info.lastInsertRowid) };
  }
}

let hub: StoreHub;
let db: Kysely<Db>;
const controller = new AbortController();

async function open(): Promise<void> {
  hub = new StoreHub();
  db = new Kysely<Db>({ dialect: new LinkDialect(hub.access(), controller.signal) });
  await db.schema.createTable('items')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('n', 'integer', (c) => c.notNull())
    .addColumn('blob', 'blob')
    .addColumn('flag', 'integer', (c) => c.notNull().defaultTo(0))
    .execute();
  hub.sent.length = 0;
}

afterEach(async () => {
  await db.destroy();
  hub.db.close();
});

describe('the link driver', () => {
  it('sends each statement as compiled SQL with its parameters encoded, and decodes the rows', async () => {
    await open();
    const bytes = new Uint8Array([0, 1, 254, 255]);
    const inserted = await db.insertInto('items').values({ id: 'a', n: 2, blob: bytes, flag: 1 }).executeTakeFirstOrThrow();
    expect(inserted.numInsertedOrUpdatedRows).toBe(1n);
    expect(inserted.insertId).toBe(1n);
    expect(hub.sent).toHaveLength(1);
    expect(hub.sent[0]).toMatchObject({ name: 'storeRun', data: { sql: 'insert into "items" ("id", "n", "blob", "flag") values (?, ?, ?, ?)', params: ['a', 2, { $bytes: 'AAH+/w==' }, 1] } });
    expect(hub.sent[0]?.data).not.toHaveProperty('lease');
    // the system's signal goes with every call, so stopping the system stops what it is waiting on
    expect(hub.sent[0]?.signal).toBe(controller.signal);
    const row = await db.selectFrom('items').selectAll().where('id', '=', 'a').executeTakeFirstOrThrow();
    expect(row).toEqual({ id: 'a', n: 2, blob: bytes, flag: 1 });
    expect(row.blob).toBeInstanceOf(Uint8Array);
  });

  it('reports the rows a write changed, and none for a read', async () => {
    await open();
    await db.insertInto('items').values([{ id: 'a', n: 1, blob: null, flag: 0 }, { id: 'b', n: 2, blob: null, flag: 0 }]).execute();
    const updated = await db.updateTable('items').set({ n: 9 }).where('n', '<', 5).executeTakeFirstOrThrow();
    expect(updated.numUpdatedRows).toBe(2n);
    const deleted = await db.deleteFrom('items').where('id', '=', 'a').executeTakeFirstOrThrow();
    expect(deleted.numDeletedRows).toBe(1n);
    const read = await sql<{ n: number }>`select n from items`.execute(db);
    expect(read.rows).toEqual([{ n: 9 }]);
    expect(read.numAffectedRows).toBeUndefined();
  });

  it('streams a query as the one answer the hub gives', async () => {
    await open();
    await db.insertInto('items').values([{ id: 'a', n: 1, blob: null, flag: 0 }, { id: 'b', n: 2, blob: null, flag: 0 }]).execute();
    const seen: string[] = [];
    for await (const row of db.selectFrom('items').select('id').orderBy('id').stream()) { seen.push(row.id); }
    expect(seen).toEqual(['a', 'b']);
    expect(hub.sent.filter((s) => s.name === 'storeRun')).toHaveLength(2);
  });

  it('runs a transaction under one lease: every statement carries it, and commit ends it', async () => {
    await open();
    await db.transaction().execute(async (trx) => {
      await trx.insertInto('items').values({ id: 'a', n: 1, blob: null, flag: 0 }).execute();
      await trx.updateTable('items').set({ n: 2 }).where('id', '=', 'a').execute();
    });
    expect(hub.sent.map((s) => s.name)).toEqual(['storeBegin', 'storeRun', 'storeRun', 'storeCommit']);
    const lease = 'lease_00000001';
    expect(hub.sent.map((s) => s.data)).toMatchObject([{}, { lease }, { lease }, { lease }]);
    expect(hub.lease).toBeUndefined();
    expect(await db.selectFrom('items').select('n').executeTakeFirstOrThrow()).toEqual({ n: 2 });
  });

  it('rolls a failed transaction back under its lease, leaving nothing written, and the store usable', async () => {
    await open();
    await expect(db.transaction().execute(async (trx) => {
      await trx.insertInto('items').values({ id: 'a', n: 1, blob: null, flag: 0 }).execute();
      throw new Error('changed my mind');
    })).rejects.toThrow('changed my mind');
    expect(hub.sent.map((s) => s.name)).toEqual(['storeBegin', 'storeRun', 'storeRollback']);
    expect(hub.lease).toBeUndefined();
    expect(await db.selectFrom('items').selectAll().execute()).toEqual([]);
    // plain statements go without a lease again
    await db.insertInto('items').values({ id: 'b', n: 1, blob: null, flag: 0 }).execute();
    expect(hub.sent.at(-1)?.data).not.toHaveProperty('lease');
  });

  it('passes the hub\'s refusal of a statement to the caller', async () => {
    await open();
    await expect(sql`select * from missing`.execute(db)).rejects.toThrow(/no such table/);
  });

  it('refuses a second begin on one connection, an end with none open, and a connection that is not its own', async () => {
    await open();
    const driver: Driver = new LinkDialect(hub.access(), controller.signal).createDriver();
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    await expect(driver.beginTransaction(connection, {})).rejects.toThrow(/already open/);
    await driver.commitTransaction(connection);
    await expect(driver.commitTransaction(connection)).rejects.toThrow(/No transaction is open/);
    await expect(driver.rollbackTransaction(connection)).rejects.toThrow(/No transaction is open/);
    const foreign: DatabaseConnection = { executeQuery: () => Promise.reject(new Error('unused')), streamQuery: () => { throw new Error('unused'); } };
    expect(() => driver.beginTransaction(foreign, {})).toThrow(/not its own/);
    await driver.releaseConnection(connection);
    await driver.destroy();
  });

  it('waits for the hub before each call', async () => {
    await open();
    const before = hub.readies;
    await db.transaction().execute(async (trx) => { await trx.selectFrom('items').selectAll().execute(); });
    // begin, the statement and commit each ask for the hub as it is now (the link may have been replaced)
    expect(hub.readies - before).toBe(3);
  });
});
