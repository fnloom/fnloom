/**
 * Whole-hub backups over real folders and SQLite files: what a backup holds and leaves out, consistent copies of
 * databases being written (the hub's and a store's, with a write transaction open), restoring onto a stopped hub (what
 * was there is moved aside, and a swap that can't finish is undone), the checks a restore makes before it changes
 * anything (a damaged copy, a newer format, data this version can't read, a sealed key without the right passphrase, a
 * hub still running), and the running hub's service (one at a time, progress, older backups pruned).
 */
import { createServer, type Server } from 'node:net';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { HUB_BACKUP_MANIFEST, HubBackupManifest } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { MemoryEventBus } from '../bus/memory.ts';
import { tempDir } from '../store/fixtures.ts';
import { HUB_SCHEMA } from '../store/hub-meta.ts';
import { SqliteCopier } from '../store/copy-thread.ts';
import { makeHubBackup } from './make.ts';
import { backupPathsFor, type HubBackupPaths } from './paths.ts';
import { BackupProblem, checkHubBackup, restoreHubBackup } from './restore.ts';
import { hubInUse } from './running.ts';
import { openKeys, sealKeys, WrongPassphraseError } from './seal.ts';
import { HubBackups } from './service.ts';

let temp: ReturnType<typeof tempDir>;
const open: Database.Database[] = [];
const now = Date.UTC(2026, 11, 29, 10, 15);

beforeEach(() => { temp = tempDir(); });
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  temp.dispose();
});

/** A SQLite file in WAL mode with a `notes` table; the connection stays open (as the hub's would). */
function database(file: string, notes: readonly string[], epoch?: { epoch: number; minReader: number; by: string }): Database.Database {
  mkdirSync(join(file, '..'), { recursive: true });
  const db = new Database(file);
  open.push(db);
  db.pragma('journal_mode = WAL');
  db.exec('create table notes (text text)');
  for (const text of notes) db.prepare('insert into notes values (?)').run(text);
  if (epoch !== undefined) {
    db.exec('create table _hub (key text primary key, value text)');
    db.prepare('insert into _hub values (?, ?)').run('epoch', JSON.stringify({ ...epoch, at: 0 }));
    db.prepare('insert into _hub values (?, ?)').run('lastVersion', epoch.by);
  }
  return db;
}

function notesIn(file: string): string[] {
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare('select text from notes order by rowid').pluck().all().map(String);
  } finally {
    db.close();
  }
}

/** A hub's data folder as a hub leaves it, with a write transaction open on its database and on a store. */
function hubFolder(name: string, version = '0.15.0'): { paths: HubBackupPaths; hub: Database.Database; store: Database.Database } {
  const data = join(temp.dir, name);
  const hub = database(join(data, 'hub.sqlite'), ['first chat'], { epoch: HUB_SCHEMA.epoch, minReader: HUB_SCHEMA.minReader, by: version });
  const store = database(join(data, 'stores', 'notes', 'main.db'), ['a note']);
  // written but not committed: a copy holds what was committed only
  hub.exec('begin'); hub.prepare('insert into notes values (?)').run('half written');
  store.exec('begin'); store.prepare('insert into notes values (?)').run('half written');
  writeFileSync(join(data, 'keys.json'), JSON.stringify({ secretKey: 'k'.repeat(43) }));
  mkdirSync(join(data, 'files', 'ab'), { recursive: true });
  writeFileSync(join(data, 'files', 'ab', 'upload.txt'), 'hello');
  mkdirSync(join(data, 'systems', 'notes'), { recursive: true });
  writeFileSync(join(data, 'systems', 'notes', 'system.json'), '{"name":"notes"}');
  mkdirSync(join(data, 'stores', 'notes', 'snapshots', 'main'), { recursive: true });
  writeFileSync(join(data, 'stores', 'notes', 'snapshots', 'main', 'old.db'), 'not sqlite, copied as it is');
  mkdirSync(join(data, 'stores', 'notes', 'moving'), { recursive: true });
  writeFileSync(join(data, 'stores', 'notes', 'moving', 'main.export.db'), 'crossing the link');
  for (const dir of ['tls', 'logs', 'run', 'runtimes', 'updates', 'backups', 'remote/hub/fs/main']) mkdirSync(join(data, dir), { recursive: true });
  writeFileSync(join(data, 'tls', 'ca.pem'), 'certificate');
  writeFileSync(join(data, 'logs', 'hub.log'), 'log');
  writeFileSync(join(data, 'updates', 'control-key.pem'), 'key');
  writeFileSync(join(data, 'backups', 'hub-0.14.0-to-0.15.0.sqlite'), 'an update copy');
  writeFileSync(join(data, 'remote', 'hub', 'fs', 'main', 'state.json'), '{}');
  writeFileSync(join(data, 'admin.json'), '{}');
  return { paths: backupPathsFor(data, {}), hub, store };
}

function manifestOf(folder: string): HubBackupManifest {
  return HubBackupManifest.parse(JSON.parse(readFileSync(join(folder, HUB_BACKUP_MANIFEST), 'utf8')));
}

describe('making a backup', () => {
  it('holds the database, keys, files, systems, stores and the rest of the folder, consistently, and leaves out what can be made again', async () => {
    const { paths } = hubFolder('data');
    const steps: string[] = [];
    const made = await makeHubBackup({ paths, dir: join(temp.dir, 'out'), version: '0.15.0', hub: 'Home', madeBy: 'folder', clock: () => now, progress: (step) => { steps.push(step); } });
    expect(made.name).toMatch(/^fnloom-backup-20261229T101500000Z-[0-9a-f]{6}$/);
    const manifest = manifestOf(made.path);
    expect(manifest).toMatchObject({ kind: 'fnloom-backup', format: 1, version: '0.15.0', hub: 'Home', madeBy: 'folder', database: 'included', keys: 'plain', lastVersion: '0.15.0' });
    expect(manifest.schema).toEqual({ epoch: HUB_SCHEMA.epoch, minReader: HUB_SCHEMA.minReader, by: '0.15.0' });
    expect(manifest.parts).toEqual(['database', 'keys', 'files', 'systems', 'stores', 'data']);
    expect(manifest.files.map((f) => f.path).sort()).toEqual([
      'data/admin.json', 'data/remote/hub/fs/main/state.json', 'data/tls/ca.pem',
      'database/hub.sqlite', 'files/ab/upload.txt', 'keys/keys.json',
      'stores/notes/main.db', 'stores/notes/snapshots/main/old.db', 'systems/notes/system.json',
    ]);
    // committed rows only, from the hub's database and a store being written
    expect(notesIn(join(made.path, 'database', 'hub.sqlite'))).toEqual(['first chat']);
    expect(notesIn(join(made.path, 'stores', 'notes', 'main.db'))).toEqual(['a note']);
    expect(readFileSync(join(made.path, 'stores', 'notes', 'snapshots', 'main', 'old.db'), 'utf8')).toBe('not sqlite, copied as it is');
    expect(manifest.files.find((f) => f.path === 'files/ab/upload.txt')).toEqual({ path: 'files/ab/upload.txt', bytes: 5, sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' });
    expect(steps[0]).toBe('Copying the database');
    expect(steps.at(-1)).toBe('Done');
    expect(readdirSync(join(temp.dir, 'out'))).toEqual([made.name]);
  });

  it('seals the keys with a passphrase, and says when the database is the deployment\'s', async () => {
    const { paths } = hubFolder('data');
    const made = await makeHubBackup({ paths: { ...paths, db: undefined }, dir: join(temp.dir, 'out'), version: '0.15.0', madeBy: 'hub', database: () => Promise.resolve(false), passphrase: 'correct horse', clock: () => now });
    const manifest = manifestOf(made.path);
    expect(manifest.keys).toBe('sealed');
    expect(manifest.database).toBe('external');
    expect(manifest.parts).not.toContain('database');
    expect(manifest.skipped[0]).toContain('backed up by its deployment');
    expect(existsSync(join(made.path, 'keys', 'keys.json'))).toBe(false);
    expect(readFileSync(join(made.path, 'keys', 'keys.sealed.json'), 'utf8')).not.toContain('kkkk');
  });

  it('leaves nothing behind when it fails', async () => {
    const { paths } = hubFolder('data');
    await expect(makeHubBackup({ paths, dir: join(temp.dir, 'out'), version: '0.15.0', madeBy: 'hub', database: () => Promise.reject(new Error('disk full')), clock: () => now })).rejects.toThrow('disk full');
    expect(readdirSync(join(temp.dir, 'out'))).toEqual([]);
  });
});

describe('restoring a backup', () => {
  async function backupOf(name: string, passphrase?: string): Promise<string> {
    const { paths } = hubFolder(name);
    return (await makeHubBackup({ paths, dir: join(temp.dir, 'out'), version: '0.15.0', madeBy: 'folder', passphrase, clock: () => now })).path;
  }

  it('puts every part back onto a stopped hub and moves what was there aside', async () => {
    const backup = await backupOf('old');
    // the hub it goes onto has data of its own
    const data = join(temp.dir, 'new');
    mkdirSync(data, { recursive: true });
    const there = new Database(join(data, 'hub.sqlite'));
    there.exec("create table notes (text text); insert into notes values ('newer chat')");
    there.close();
    writeFileSync(join(data, 'keys.json'), '{"secretKey":"other"}');
    const paths = backupPathsFor(data, {});
    const steps: string[] = [];
    const restored = await restoreHubBackup({ folder: backup, paths, version: '0.15.0', clock: () => now + 60_000, inUse: () => Promise.resolve(undefined), progress: (step) => { steps.push(step); } });
    expect(steps).toEqual(['Checking the backup', 'Copying the backup in', 'Putting it in place']);
    expect(notesIn(join(data, 'hub.sqlite'))).toEqual(['first chat']);
    expect(JSON.parse(readFileSync(join(data, 'keys.json'), 'utf8'))).toEqual({ secretKey: 'k'.repeat(43) });
    expect(readFileSync(join(data, 'files', 'ab', 'upload.txt'), 'utf8')).toBe('hello');
    expect(notesIn(join(data, 'stores', 'notes', 'main.db'))).toEqual(['a note']);
    expect(readFileSync(join(data, 'tls', 'ca.pem'), 'utf8')).toBe('certificate');
    expect(readFileSync(join(data, 'remote', 'hub', 'fs', 'main', 'state.json'), 'utf8')).toBe('{}');
    // what was there before, kept
    const aside = restored.replaced.find((path) => path.includes('hub.sqlite.replaced-'));
    expect(aside).toBeDefined();
    expect(notesIn(aside ?? '')).toEqual(['newer chat']);
    expect(readFileSync(restored.replaced.find((path) => path.includes('keys.json.replaced-')) ?? '', 'utf8')).toBe('{"secretKey":"other"}');
    expect(readdirSync(data).filter((name) => name.includes('.restoring-'))).toEqual([]);
  });

  it('opens sealed keys only with the right passphrase, before changing anything', async () => {
    const backup = await backupOf('old', 'correct horse');
    const data = join(temp.dir, 'new');
    const paths = backupPathsFor(data, {});
    const options = { folder: backup, paths, version: '0.15.0', clock: () => now, inUse: () => Promise.resolve(undefined) };
    await expect(restoreHubBackup(options)).rejects.toMatchObject({ code: 'PASSPHRASE' });
    await expect(restoreHubBackup({ ...options, passphrase: 'wrong horse' })).rejects.toMatchObject({ code: 'PASSPHRASE' });
    expect(existsSync(data)).toBe(false);
    await restoreHubBackup({ ...options, passphrase: 'correct horse' });
    expect(JSON.parse(readFileSync(join(data, 'keys.json'), 'utf8'))).toEqual({ secretKey: 'k'.repeat(43) });
  });

  it('refuses a damaged backup, a newer format and data this version can\'t read', async () => {
    const backup = await backupOf('old');
    writeFileSync(join(backup, 'files', 'ab', 'upload.txt'), 'HELLO');
    await expect(checkHubBackup(backup, { version: '0.15.0' })).rejects.toMatchObject({ code: 'DAMAGED', message: expect.stringContaining('files/ab/upload.txt has changed') });
    writeFileSync(join(backup, 'files', 'ab', 'upload.txt'), 'hello');
    await checkHubBackup(backup, { version: '0.15.0' });

    const manifest = manifestOf(backup);
    writeFileSync(join(backup, HUB_BACKUP_MANIFEST), JSON.stringify({ ...manifest, format: 99 }));
    await expect(checkHubBackup(backup, { version: '0.15.0' })).rejects.toMatchObject({ code: 'FORMAT' });
    writeFileSync(join(backup, HUB_BACKUP_MANIFEST), JSON.stringify({ ...manifest, files: [{ ...manifest.files[0], path: 'data/../../escape' }] }));
    await expect(checkHubBackup(backup, { version: '0.15.0' })).rejects.toMatchObject({ code: 'DAMAGED' });
    await expect(checkHubBackup(join(temp.dir, 'old'), { version: '0.15.0' })).rejects.toMatchObject({ code: 'NOT_A_BACKUP' });
  });

  it('refuses data a newer version wrote that this one can\'t read, and notes a newer version it can', async () => {
    const data = join(temp.dir, 'newer');
    database(join(data, 'hub.sqlite'), ['from the future'], { epoch: HUB_SCHEMA.epoch + 1, minReader: HUB_SCHEMA.epoch + 1, by: '9.0.0' });
    const tooNew = await makeHubBackup({ paths: backupPathsFor(data, {}), dir: join(temp.dir, 'out'), version: '9.0.0', madeBy: 'folder', clock: () => now });
    await expect(checkHubBackup(tooNew.path, { version: '0.15.0' })).rejects.toMatchObject({ code: 'TOO_NEW', message: expect.stringContaining('fnloom 9.0.0 or later') });

    const readable = join(temp.dir, 'readable');
    database(join(readable, 'hub.sqlite'), ['fine'], { epoch: HUB_SCHEMA.epoch + 1, minReader: HUB_SCHEMA.epoch, by: '0.16.0' });
    const newer = await makeHubBackup({ paths: backupPathsFor(readable, {}), dir: join(temp.dir, 'out'), version: '0.16.0', madeBy: 'folder', clock: () => now + 1 });
    const checked = await checkHubBackup(newer.path, { version: '0.15.0' });
    expect(checked.notes.join(' ')).toContain('made by fnloom 0.16.0, newer than this 0.15.0');
  });

  it('refuses while a hub runs on the folder; --force passes a process that only seems alive', async () => {
    const backup = await backupOf('old');
    const paths = backupPathsFor(join(temp.dir, 'new'), {});
    const base = { folder: backup, paths, version: '0.15.0', clock: () => now };
    await expect(restoreHubBackup({ ...base, inUse: () => Promise.resolve({ pid: 42, version: '0.15.0', how: 'answers' as const }), force: true })).rejects.toMatchObject({ code: 'HUB_RUNNING' });
    await expect(restoreHubBackup({ ...base, inUse: () => Promise.resolve({ pid: 42, version: undefined, how: 'alive' as const }) })).rejects.toBeInstanceOf(BackupProblem);
    await restoreHubBackup({ ...base, inUse: () => Promise.resolve({ pid: 42, version: undefined, how: 'alive' as const }), force: true });
    expect(notesIn(join(temp.dir, 'new', 'hub.sqlite'))).toEqual(['first chat']);
  });
});

describe('whether a hub runs on a folder', () => {
  let server: Server | undefined;
  afterEach(async () => { await new Promise<void>((done) => { if (server === undefined) done(); else server.close(() => { done(); }); }); server = undefined; });

  it('answers when its control channel takes a connection, else by whether its process is alive', async () => {
    const data = join(temp.dir, 'data');
    expect(await hubInUse(data)).toBeUndefined();
    const address = process.platform === 'win32' ? `\\\\.\\pipe\\fnloom-backup-test-${String(process.pid)}-${String(Date.now())}` : join(data, 'run', 'test.sock');
    mkdirSync(join(data, 'run'), { recursive: true });
    writeFileSync(join(data, 'run', 'hub.json'), JSON.stringify({ address, pid: 999_999, boot: 'b', version: '0.15.0' }));
    expect(await hubInUse(data, { alive: () => false })).toBeUndefined();
    expect(await hubInUse(data, { alive: () => true })).toEqual({ pid: 999_999, version: '0.15.0', how: 'alive' });
    server = createServer((socket) => { socket.end(); });
    await new Promise<void>((done) => { server?.listen(address, done); });
    expect(await hubInUse(data, { alive: () => false })).toEqual({ pid: 999_999, version: '0.15.0', how: 'answers' });
  });
});

describe('sealing keys', () => {
  it('opens with the passphrase it was sealed with only', async () => {
    const sealed = await sealKeys(Buffer.from('{"secretKey":"s"}'), 'correct horse');
    expect((await openKeys(sealed, 'correct horse')).toString()).toBe('{"secretKey":"s"}');
    await expect(openKeys(sealed, 'Correct horse')).rejects.toBeInstanceOf(WrongPassphraseError);
  });
});

describe('the copier', () => {
  it('copies what was committed beside an open write transaction, off the event loop, and refuses a file that isn\'t a database', async () => {
    const file = join(temp.dir, 'live.db');
    const db = database(file, ['kept']);
    db.exec('begin');
    db.prepare('insert into notes values (?)').run('not yet');
    const copier = new SqliteCopier();
    try {
      await copier.copy(file, join(temp.dir, 'copy.db'));
      expect(notesIn(join(temp.dir, 'copy.db'))).toEqual(['kept']);
      writeFileSync(join(temp.dir, 'plain.db'), 'just text');
      await expect(copier.copy(join(temp.dir, 'plain.db'), join(temp.dir, 'plain-copy.db'))).rejects.toThrow();
      expect(existsSync(join(temp.dir, 'plain-copy.db'))).toBe(false);
    } finally {
      await copier.close();
    }
  });
});

describe('the running hub\'s backups', () => {
  it('makes one at a time in the background, shows its progress, and keeps the newest few', async () => {
    const { paths } = hubFolder('data');
    let clock = now;
    const bus = new MemoryEventBus(() => undefined);
    const done: string[] = [];
    bus.subscribe('backup.done', ({ where }) => { done.push(where); });
    const backups = new HubBackups({
      paths, dir: join(temp.dir, 'backups'), keep: 2, version: '0.15.0', hubName: () => 'Home', database: undefined,
      clock: () => clock, log: memoryLog().log, bus,
    });
    expect((await backups.view()).backups).toEqual([]);
    for (let i = 0; i < 3; i += 1) {
      clock += 60_000;
      backups.start('act_admin');
      const during = await backups.view();
      expect(during.current).toMatchObject({ by: 'act_admin' });
      expect(() => { backups.start('act_admin'); }).toThrow(/being made already/);
      expect(await backups.settled()).toBeDefined();
    }
    const view = await backups.view();
    expect(view.current).toBeUndefined();
    expect(view.backups).toHaveLength(2);
    expect(view.backups[0]?.madeAt).toBe(now + 180_000);
    expect(view.databaseExternal).toBe(true);
    await Promise.resolve();
    expect(done).toHaveLength(3);
  });
});
