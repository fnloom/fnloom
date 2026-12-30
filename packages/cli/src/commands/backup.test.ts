/**
 * `fnloom backup` and `fnloom restore`: a backup asked of a running hub (followed until made, failed, or copied with
 * `--to`), a stopped hub's folder backed up with `--data` and put back onto another folder, a sealed backup that needs
 * its passphrase, and a folder that isn't a backup refused.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { HubBackupEntry, HubBackupsView } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../cli.ts';
import { FakeHub, testIo } from '../testing.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fnloom-backup-cli-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const entry = (extra: Partial<HubBackupEntry> = {}): HubBackupEntry => ({
  name: 'fnloom-backup-20261229T101500000Z-abcdef', path: '/hub/data/backups/fnloom-backup-20261229T101500000Z-abcdef', madeAt: 2_000, version: '0.15.0', bytes: 3 * 1024 * 1024, keys: 'sealed', database: 'included', ...extra,
});
const view = (extra: Partial<HubBackupsView> = {}): HubBackupsView => ({ folder: '/hub/data/backups', keep: 5, backups: [], databaseExternal: false, ...extra });

/** A stopped hub's folder: a database with a chat, keys and an upload. */
function hubFolder(data: string): void {
  mkdirSync(join(data, 'files'), { recursive: true });
  const db = new Database(join(data, 'hub.sqlite'));
  db.exec("create table notes (text text); insert into notes values ('first chat')");
  db.close();
  writeFileSync(join(data, 'keys.json'), '{"secretKey":"s"}');
  writeFileSync(join(data, 'files', 'upload.txt'), 'hello');
}

describe('fnloom backup', () => {
  it('asks the running hub for a backup and follows it until it is made', async () => {
    let polls = 0;
    const asked: unknown[] = [];
    const hub = new FakeHub({
      makeHubBackup: (body: unknown) => { asked.push(body); return view({ current: { startedAt: 1_000, by: 'act_admin', step: 'Copying the database', done: 0, total: 4_000_000 } }); },
      hubBackups: () => {
        polls += 1;
        return polls < 2 ? view({ current: { startedAt: 1_000, by: 'act_admin', step: 'Copying files', done: 2_000_000, total: 4_000_000 } }) : view({ backups: [entry()] });
      },
    });
    const io = testIo({ hub, env: { FNLOOM_BACKUP_PASSPHRASE: 'correct horse' } });
    expect(await runCli(['backup'], io)).toBe(0);
    expect(asked).toEqual([{ passphrase: 'correct horse' }]);
    expect(io.lines).toEqual([
      'Copying the database (0 B of 3.8 MB)',
      'Copying files (1.9 MB of 3.8 MB)',
      'backed up to /hub/data/backups/fnloom-backup-20261229T101500000Z-abcdef (3.0 MB) on the hub\'s machine',
    ]);
    expect(io.warnings).toEqual([]);
    expect(hub.closed).toBe(1);
  });

  it('says when it failed, and warns about unsealed keys', async () => {
    const failing = new FakeHub({ makeHubBackup: () => view({ current: { startedAt: 1_000, by: 'a', step: 'Starting', done: 0, total: 0 } }), hubBackups: () => view({ failed: { at: 1_500, error: 'disk full' } }) });
    const io = testIo({ hub: failing });
    expect(await runCli(['backup'], io)).toBe(1);
    expect(io.warnings).toEqual(['the backup failed: disk full']);

    const plain = new FakeHub({ makeHubBackup: () => view({ backups: [entry({ keys: 'plain', madeAt: Date.now() + 60_000 })] }) });
    const io2 = testIo({ hub: plain });
    expect(await runCli(['backup'], io2)).toBe(0);
    expect(io2.warnings[0]).toContain('keys unsealed');
  });

  it('refuses a short passphrase', async () => {
    const io = testIo({ hub: new FakeHub({}), stdin: ['short'] });
    expect(await runCli(['backup', '--passphrase', '-'], io)).toBe(1);
    expect(io.warnings).toEqual(['the passphrase needs at least 8 characters']);
  });

  it('copies the backup with --to when the hub is on this machine', async () => {
    const made = join(dir, 'hub-backups', 'fnloom-backup-20261229T101500000Z-abcdef');
    mkdirSync(made, { recursive: true });
    writeFileSync(join(made, 'backup.json'), '{}');
    const hub = new FakeHub({ makeHubBackup: () => view({ backups: [entry({ path: made, madeAt: Date.now() + 60_000 })] }) });
    const io = testIo({ hub, cwd: dir });
    expect(await runCli(['backup', '--to', 'mine'], io)).toBe(0);
    expect(io.lines.at(-1)).toBe(`copied to ${join(dir, 'mine', 'fnloom-backup-20261229T101500000Z-abcdef')}`);
    expect(readFileSync(join(dir, 'mine', 'fnloom-backup-20261229T101500000Z-abcdef', 'backup.json'), 'utf8')).toBe('{}');
  });
});

describe('fnloom backup --data and fnloom restore', () => {
  it('backs up a stopped hub\'s folder and puts it back onto another one', async () => {
    hubFolder(join(dir, 'old'));
    const io = testIo({ cwd: dir });
    expect(await runCli(['backup', '--data', 'old', '--to', 'out'], io)).toBe(0);
    const made = io.lines.find((line) => line.startsWith('backed up to '))?.replace(/^backed up to (.*) \(.*\)$/, '$1') ?? '';
    expect(existsSync(join(made, 'backup.json'))).toBe(true);
    expect(io.lines[0]).toMatch(/^Copying the database \(/);
    expect(io.warnings.at(-1)).toContain('keys unsealed');

    const restore = testIo({ cwd: dir });
    expect(await runCli(['restore', made, '--data', 'new'], restore)).toBe(0);
    expect(restore.lines.slice(0, 3)).toEqual(['Checking the backup', 'Copying the backup in', 'Putting it in place']);
    expect(restore.lines.at(-1)).toBe('start the hub to use it (fnloom start)');
    expect(readFileSync(join(dir, 'new', 'keys.json'), 'utf8')).toBe('{"secretKey":"s"}');
    expect(readFileSync(join(dir, 'new', 'files', 'upload.txt'), 'utf8')).toBe('hello');
    const db = new Database(join(dir, 'new', 'hub.sqlite'), { readonly: true });
    expect(db.prepare('select text from notes').pluck().all()).toEqual(['first chat']);
    db.close();
  });

  it('needs the passphrase of a sealed backup, and refuses a folder that isn\'t a backup', async () => {
    hubFolder(join(dir, 'old'));
    const io = testIo({ cwd: dir, stdin: ['correct horse'] });
    expect(await runCli(['backup', '--data', 'old', '--to', 'out', '--passphrase', '-'], io)).toBe(0);
    const made = io.lines.find((line) => line.startsWith('backed up to '))?.replace(/^backed up to (.*) \(.*\)$/, '$1') ?? '';

    const without = testIo({ cwd: dir });
    expect(await runCli(['restore', made, '--data', 'new'], without)).toBe(1);
    expect(without.warnings[0]).toContain('sealed with a passphrase');
    expect(existsSync(join(dir, 'new'))).toBe(false);
    const withIt = testIo({ cwd: dir, env: { FNLOOM_BACKUP_PASSPHRASE: 'correct horse' } });
    expect(await runCli(['restore', made, '--data', 'new'], withIt)).toBe(0);

    const notBackup = testIo({ cwd: dir });
    expect(await runCli(['restore', 'old', '--data', 'new'], notBackup)).toBe(1);
    expect(notBackup.warnings[0]).toMatch(/isn't a fnloom backup/);
  });
});
