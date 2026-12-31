/**
 * Test helpers for the store: an in-memory or temp-file store (the shared `testStore` with the test embedder), and row builders for the
 * tables the tests use. Only tests import this file.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ActorId, LedgerId, NotificationId, RunId, SessionId, SystemName, type LedgerEntry, type Notification, type UserActor,
} from '@fnloom/core';
import type { StoreOptions } from './index.ts';
import type { StoreDriver } from './driver.ts';
import { DriverStore } from './driver-store.ts';
import { sqliteDriver, type SqliteStore } from './sqlite.ts';
import { memoryLog } from '../testing.ts';

/** The embedder the tests give vectors for, and its (small) dimensions. */
export const TEST_EMBEDDER = 'embedder/test';
export const TEST_DIMENSIONS = 3;

/**
 * The drivers the store's tests can run on, by name: SQLite here, and any a driver package registers (in a vitest setup
 * file) to run the same tests against its database, chosen with `FNLOOM_TEST_STORE_DRIVER`.
 */
const TEST_DRIVERS = new Map<string, StoreDriver>([[sqliteDriver.name, sqliteDriver]]);

/**
 * Whether each registered driver's database is still working on something the tests set off (a statement sent and not
 * yet answered), by driver name. SQLite answers before the call returns, so it has none.
 */
const BUSY = new Map<string, () => boolean>();

/**
 * Let the store's tests run on another driver (`FNLOOM_TEST_STORE_DRIVER=<name>`). A driver over the network gives
 * `busy` (a statement is waiting for its answer), so `settle` in the tests waits for its answers as SQLite's come at once.
 */
export function registerTestDriver(driver: StoreDriver, options: { readonly busy?: () => boolean } = {}): void {
  TEST_DRIVERS.set(driver.name, driver);
  if (options.busy === undefined) BUSY.delete(driver.name);
  else BUSY.set(driver.name, options.busy);
}

/** Whether the test driver's database is still answering a statement; undefined for a driver that answers at once. */
export function testDriverBusy(): (() => boolean) | undefined {
  return BUSY.get(process.env['FNLOOM_TEST_STORE_DRIVER'] ?? sqliteDriver.name);
}

/** The driver the store's tests run on. */
export function testDriver(): StoreDriver {
  const name = process.env['FNLOOM_TEST_STORE_DRIVER'] ?? sqliteDriver.name;
  const driver = TEST_DRIVERS.get(name);
  if (driver === undefined) throw new Error(`FNLOOM_TEST_STORE_DRIVER=${name}: no test driver by that name (register it with registerTestDriver)`);
  return driver;
}

/**
 * Open and migrate a store with the test embedder's table on the test driver (`testDriver`): `:memory:` unless a file
 * is given. Tests that only use the `HubStore` port open their stores here, so they run on every driver.
 */
export async function openTestStore(options: Partial<StoreOptions> = {}): Promise<SqliteStore> {
  const driver = testDriver();
  const full: StoreOptions = { file: ':memory:', log: memoryLog().log, dimensions: { [TEST_EMBEDDER]: TEST_DIMENSIONS }, ...options };
  const store = DriverStore.on(await driver.connect(full), driver.sql, full);
  await store.migrate();
  return store;
}


/**
 * A temporary folder, removed by `dispose`. On Windows a file just closed can still be held for a moment (a database
 * file, a virus scan), so removing it is retried on EPERM/EBUSY rather than failing a test that already passed.
 */
export function tempDir(): { dir: string; file: (name: string) => string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'harness-store-'));
  return { dir, file: (name) => join(dir, name), dispose: () => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}

export const actorId = (n: number | string) => ActorId.parse(`act_${n}`);

export function user(n: number, fields: Partial<UserActor> = {}): UserActor {
  return {
    id: actorId(n), kind: 'user', name: `User ${n}`, about: '', createdAt: 1_000 + n, disabled: false, email: `u${n}@example.com`, role: 'member',
    ...fields,
  };
}

export function ledger(n: number, fields: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id: LedgerId.parse(`led_${String(n).padStart(4, '0')}`), at: 10_000 + n, cost: n / 100, tokens: n * 10, actor: actorId(1), fn: 'hub/chat',
    run: RunId.parse(`run_${n}`), ...fields,
  };
}

export function notification(n: number, fields: Partial<Notification> = {}): Notification {
  return {
    id: NotificationId.parse(`ntf_${n}`), user: actorId(1), reason: 'replied', title: `Title ${n}`, body: 'body', link: { session: SessionId.parse('ses_1') },
    read: false, pushed: false, createdAt: 5_000 + n, ...fields,
  };
}

export const systemName = (name: string) => SystemName.parse(name);
