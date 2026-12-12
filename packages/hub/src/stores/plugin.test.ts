/**
 * The stores' link slice (`plugin.ts`) over the real stores service, moves and store host (`movingStores`): a system
 * whose store is on the hub opens it, runs statements, transactions (committed and rolled back), snapshots and
 * restores, and reports its status; a worker replica only reads; a system whose store isn't on the hub is refused; and
 * the move endpoints answer only for a move that is going.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeHub } from '@fnloom/sdk/server/testing';
import { InstanceName, StoreDecl, StoreMoveId, SystemName, type InstanceRecord, type InstanceRef, type LinkSession } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { storesLinkPlugin } from './plugin.ts';
import { hubStores, movingStores, type MovingStores } from './testing.ts';

const REF: InstanceRef = { system: SystemName.parse('notes'), instance: InstanceName.parse('main') };
const LINK: LinkSession = { ...REF, boot: 'b1' };
const REPLICA: LinkSession = { system: REF.system, instance: InstanceName.parse('worker'), boot: 'b2' };
const ELSEWHERE: LinkSession = { system: REF.system, instance: InstanceName.parse('other'), boot: 'b3' };

/** A link plugin's handlers by endpoint, as the hub's link server mounts them (the plugin's own implementation). */
function handlersOf(linkPlugin: unknown): Record<string, (payload: unknown) => Promise<unknown>> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin's runtime, as `@ayepi/plugin`'s host reads it
  const runtime = linkPlugin as { __implement(ctx: unknown): { __bag: { handlers: Map<string, (payload: unknown) => Promise<unknown>> } } };
  return Object.fromEntries(runtime.__implement({}).__bag.handlers);
}

/** A loosely typed answer (a fn's result, a handler's) read as the shape the test expects of it. */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each test names the shape its call answers with
const shaped = <T>(value: unknown): T => value as T;

let dir: string;
let rig: MovingStores;
let h: Record<string, (payload: unknown) => Promise<unknown>>;
// a handler that refuses at once is a rejected call, as the link server answers it
const call = async (endpoint: string, data: unknown, link: LinkSession = LINK): Promise<unknown> => h[endpoint]?.({ data, link });
const sql = (text: string, params: unknown[] = [], lease?: string) => ({ sql: text, params, ...(lease === undefined ? {} : { lease }) });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fnloom-stores-plugin-'));
  rig = movingStores({ dir: join(dir, 'hub'), ref: REF, store: StoreDecl.parse({ description: 'Notes.' }), dataDir: join(dir, 'data') });
  const onHub: InstanceRecord = { ...rig.record(), store: { placement: { placement: 'hub' } } };
  await rig.stores.welcome(onHub);
  await rig.stores.welcomeReplica({ system: REPLICA.system, instance: REPLICA.instance }, onHub);
  h = handlersOf(storesLinkPlugin(() => rig.stores, () => rig.moves));
});
afterEach(async () => {
  await rig.host.closeAll();
  await rm(dir, { recursive: true, force: true });
});

describe('a store on the hub, over the link', () => {
  it('opens, runs statements, and keeps a committed transaction but not a rolled-back one', async () => {
    expect(shaped<{ bytes: number }>(await call('storeOpen', {})).bytes).toBeGreaterThanOrEqual(0);
    expect(rig.host.isOpen(REF)).toBe(true);
    await call('storeRun', sql('CREATE TABLE notes (title TEXT)'));
    const kept = shaped<{ lease: string }>(await call('storeBegin', {}));
    await call('storeRun', sql('INSERT INTO notes (title) VALUES (?)', ['kept'], kept.lease));
    await call('storeCommit', { lease: kept.lease });
    const dropped = shaped<{ lease: string }>(await call('storeBegin', {}));
    await call('storeRun', sql('INSERT INTO notes (title) VALUES (?)', ['dropped'], dropped.lease));
    await call('storeRollback', { lease: dropped.lease });
    await expect(call('storeRun', sql('SELECT title FROM notes'))).resolves.toMatchObject({ rows: [{ title: 'kept' }] });
  });

  it('snapshots and restores the store', async () => {
    await call('storeOpen', {});
    await call('storeRun', sql('CREATE TABLE notes (title TEXT)'));
    await call('storeRun', sql('INSERT INTO notes (title) VALUES (?)', ['before']));
    const { snapshot } = shaped<{ snapshot: string }>(await call('storeSnapshot', {}));
    expect(snapshot).toMatch(/\.db$/);
    await call('storeRun', sql('INSERT INTO notes (title) VALUES (?)', ['after']));
    await call('storeRestore', { snapshot });
    await expect(call('storeRun', sql('SELECT title FROM notes'))).resolves.toMatchObject({ rows: [{ title: 'before' }] });
  });

  it('keeps the status the system reports', async () => {
    await call('storeStatus', { state: 'ready', engine: 'sqlite', migrations: { applied: [], pending: [] } });
    expect(rig.stores.liveState(REF)).toBe('ready');
    expect(rig.record().store?.status).toMatchObject({ state: 'ready', engine: 'sqlite' });
  });

  it('lets a worker replica read its instance\'s store (opened again for it) but change nothing', async () => {
    await call('storeOpen', {});
    await call('storeRun', sql('CREATE TABLE notes (title TEXT)'));
    await call('storeRun', sql('INSERT INTO notes (title) VALUES (?)', ['shared']));
    await rig.host.close(REF);
    await expect(call('storeRun', sql('SELECT title FROM notes'), REPLICA)).resolves.toMatchObject({ rows: [{ title: 'shared' }] });
    await expect(call('storeRun', sql('INSERT INTO notes (title) VALUES (?)', ['no']), REPLICA)).rejects.toThrow();
    for (const endpoint of ['storeBegin', 'storeSnapshot']) {
      await expect(call(endpoint, {}, REPLICA)).rejects.toMatchObject({ status: 403, code: 'STORE_READ_ONLY' });
    }
    await expect(call('storeCommit', { lease: 'l' }, REPLICA)).rejects.toMatchObject({ code: 'STORE_READ_ONLY' });
    await expect(call('storeRollback', { lease: 'l' }, REPLICA)).rejects.toMatchObject({ code: 'STORE_READ_ONLY' });
    await expect(call('storeRestore', { snapshot: 'a.db' }, REPLICA)).rejects.toMatchObject({ code: 'STORE_READ_ONLY' });
  });

  it('refuses an instance whose store is not on the hub', async () => {
    await expect(call('storeOpen', {}, ELSEWHERE)).rejects.toMatchObject({ status: 409, code: 'STORE_NOT_ON_HUB' });
  });

  it('answers the move endpoints only for a move that is going', async () => {
    const move = 'smv_nothing';
    await expect(call('storeExport', { move })).rejects.toThrow();
    await expect(call('storeDownload', { move, offset: 0, length: 10 })).rejects.toThrow();
    await expect(call('storeUpload', { move, offset: 0, chunk: '' })).rejects.toThrow();
    await expect(call('storeUploadDone', { move, bytes: 0, hash: 'h' })).rejects.toThrow();
    await expect(call('storeMoveProgress', { move, progress: { tables: { done: 0, total: 1 }, rows: 0, bytes: { done: 0, total: 1 } } })).rejects.toThrow(/no move/);
  });
});

describe('hubStores', () => {
  it('serves one instance\'s store to a fake hub through the real host', async () => {
    const stores = hubStores(join(dir, 'plain'), { lease: 1_000, clock: () => 5 });
    const endpoints = stores.endpoints(REF);
    await endpoints.open();
    await endpoints.run({ sql: 'CREATE TABLE t (a INTEGER)', params: [] });
    const lease = await endpoints.begin();
    await endpoints.run({ sql: 'INSERT INTO t (a) VALUES (1)', params: [], lease: lease.lease });
    await endpoints.rollback(lease.lease);
    const again = await endpoints.begin();
    await endpoints.run({ sql: 'INSERT INTO t (a) VALUES (2)', params: [], lease: again.lease });
    await endpoints.commit(again.lease);
    const snapshot = await endpoints.snapshot();
    await endpoints.run({ sql: 'INSERT INTO t (a) VALUES (3)', params: [] });
    await endpoints.restore(snapshot);
    await expect(endpoints.run({ sql: 'SELECT a FROM t', params: [] })).resolves.toMatchObject({ rows: [{ a: 2 }] });
    await stores.host.closeAll();
  });
});

describe('movingStores attached to a fake hub', () => {
  it('answers the fake hub\'s store endpoints and hears its store reports, as the real hub does', async () => {
    const hub = new FakeHub();
    rig.attach(hub);
    const stores = hub.stores;
    await stores.open();
    await stores.run({ sql: 'CREATE TABLE t (a INTEGER)', params: [] });
    const lease = await stores.begin();
    await stores.run({ sql: 'INSERT INTO t (a) VALUES (1)', params: [], lease: lease.lease });
    await stores.commit(lease.lease);
    const other = await stores.begin();
    await stores.rollback(other.lease);
    const snapshot = await stores.snapshot();
    await stores.restore(snapshot);
    await expect(stores.run({ sql: 'SELECT a FROM t', params: [] })).resolves.toMatchObject({ rows: [{ a: 1 }] });
    // no move is going: the move endpoints refuse
    const move = StoreMoveId.parse('move_00000000');
    await expect(stores.export?.(move)).rejects.toThrow(/no move/);
    await expect(stores.download?.(move, 0, 1)).rejects.toThrow(/no move/);
    await expect(stores.upload?.(move, 0, '')).rejects.toThrow(/no move/);
    await expect(stores.uploadDone?.(move, 0, 'h')).rejects.toThrow(/no move/);
    expect(() => hub.onStoreMoveProgress({ move, progress: { tables: { done: 0, total: 1 }, rows: 0, bytes: { done: 0, total: 1 } } })).toThrow(/no move/);
    await hub.onStoreStatus({ state: 'ready', engine: 'sqlite', migrations: { applied: [], pending: [] } });
    expect(rig.stores.liveState(REF)).toBe('ready');
  });
});

describe('the store host\'s copies', () => {
  it('copies a store whether it is open or closed', async () => {
    await call('storeOpen', {});
    await call('storeRun', sql('CREATE TABLE notes (title TEXT)'));
    const open = await rig.host.exportCopy(REF, join(dir, 'copies', 'open.db'));
    expect(rig.host.isOpen(REF)).toBe(true);
    await rig.host.close(REF);
    expect(rig.host.isOpen(REF)).toBe(false);
    const closed = await rig.host.exportCopy(REF, join(dir, 'copies', 'closed.db'));
    expect(open).toBeGreaterThan(0);
    expect(closed).toBe(open);
  });
});

describe('the stores service', () => {
  it('opens an external store whose sealed connection is gone at an address that says so', async () => {
    const opened = await rig.stores.opening(REF, { placement: 'external', engine: 'postgres', schema: 'notes', connection: { $secret: 'sec_gone' } });
    expect(opened).toEqual({ placement: 'external', engine: 'postgres', schema: 'notes', connection: 'missing://the-sealed-store-connection-is-gone' });
  });

  it('shows an instance\'s store as its last report says, and a failed one as failed', async () => {
    await call('storeStatus', { state: 'failed', engine: 'sqlite', migrations: { applied: [], pending: [] }, error: 'disk full' });
    const view = await rig.stores.view(REF);
    expect(view).toMatchObject({ system: REF.system, instance: REF.instance, placement: { placement: 'system' }, status: { state: 'failed', error: 'disk full' }, backups: [] });
  });
});
