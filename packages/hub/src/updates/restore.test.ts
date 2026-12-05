import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { testStore } from '../testing.ts';
import { lostSince, readRestoredNote, removeRestoredNote, swapInBackup, undoSwap, writeRestoredNote } from './restore.ts';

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
  });
});
