import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { testStore } from '../testing.ts';
import { LOST_KINDS, lostSince, readRestoredNote, removeRestoredNote, swapInBackup, undoSwap, writeRestoredNote } from './restore.ts';

describe('putting a backup back', () => {
  it('moves the database and its WAL files aside, copies the backup in, and can undo it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-restore-'));
    const db = join(dir, 'hub.sqlite');
    writeFileSync(db, 'now');
    writeFileSync(`${db}-wal`, 'wal');
    writeFileSync(join(dir, 'copy.sqlite'), 'before');
    const replaced = swapInBackup({ db, backup: join(dir, 'copy.sqlite'), at: Date.parse('2026-12-05T10:00:00Z') });
    expect(readFileSync(db, 'utf8')).toBe('before');
    expect(readFileSync(replaced, 'utf8')).toBe('now');
    expect(readFileSync(`${replaced}-wal`, 'utf8')).toBe('wal');
    expect(existsSync(`${db}-wal`)).toBe(false);
    undoSwap({ db, replaced });
    expect(readFileSync(db, 'utf8')).toBe('now');
    expect(readFileSync(`${db}-wal`, 'utf8')).toBe('wal');
    expect(() => swapInBackup({ db, backup: join(dir, 'gone.sqlite'), at: 1 })).toThrow("isn't there");
  });

  it('leaves a note for the hub that starts on the copy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-restore-note-'));
    expect(readRestoredNote(dir)).toBeUndefined();
    writeRestoredNote(dir, { from: '1.0.0', to: '0.9.0', backup: 'b', replaced: 'r', by: 'automatically', at: 5 });
    expect(readRestoredNote(dir)).toMatchObject({ from: '1.0.0', to: '0.9.0' });
    removeRestoredNote(dir);
    expect(readRestoredNote(dir)).toBeUndefined();
  });

  it('counts what was made since the copy', async () => {
    const store = await testStore();
    expect(await lostSince(store, 0)).toEqual({});
    // every kind is one the store can count by its time
    const table = store.table.bind(store) as unknown as (name: string) => { count(where: Record<string, unknown>): Promise<number> };
    for (const [, name, field] of LOST_KINDS) await expect(table(name).count({ [field]: { gt: 0 } })).resolves.toBe(0);
  });

  it('counts more than chats, messages and runs: records changed, context, votes, model calls and the rest', async () => {
    const asked: string[] = [];
    const lost = await lostSince({ table: (name) => ({ count: (where) => { asked.push(`${name}.${Object.keys(where).join()}`); return Promise.resolve(name === 'records' || name === 'contextChanges' ? 2 : 0); } }) }, 5);
    expect(lost).toEqual({ 'records added or changed': 2, 'changes to context': 2 });
    expect(asked).toEqual(expect.arrayContaining(['sessions.createdAt', 'records.updatedAt', 'contextFeedback.at', 'modelCalls.startedAt']));
  });
});
