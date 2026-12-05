/**
 * Putting a backup back (Restore backup), offered when going back to the version before an update is refused because
 * that update changed data the older version can't read.
 *
 * - **What would be lost** (`lostSince`): rows made or changed since the copy, counted by kind (`LOST_KINDS`), shown
 *   before anyone confirms, with what isn't counted.
 * - **The swap** is the launcher's (`backup.restore`): it stops the hub, moves the database file (and its WAL files)
 *   aside as `hub.sqlite.replaced-<time>`, copies the backup in its place, starts the version that made the copy, and
 *   writes a note (`<data>/updates/restored.json`). The database the update's row was in is the one set aside, so the
 *   hub that starts on the copy reads the note and records the restore in its own history (`readRestoredNote`).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

/**
 * What a restore loses that a person can count: rows made (or, where a row keeps when it last changed, changed) since
 * the copy, by table and the time it keeps, in customer words. Rows without a time of their own (settings, people,
 * fns, systems, …) aren't counted; the Restore confirmation says so.
 */
export const LOST_KINDS: ReadonlyArray<readonly [words: string, table: string, field: string]> = [
  ['chats', 'sessions', 'createdAt'],
  ['messages', 'messages', 'createdAt'],
  ['runs', 'runs', 'createdAt'],
  ['records added or changed', 'records', 'updatedAt'],
  ['changes to context', 'contextChanges', 'at'],
  ['context proposals', 'contextProposals', 'createdAt'],
  ['source syncs', 'sourceSyncs', 'startedAt'],
  ['feedback votes', 'contextFeedback', 'at'],
  ['notifications', 'notifications', 'createdAt'],
  ['model calls', 'modelCalls', 'startedAt'],
  ['vault uses', 'vaultUses', 'at'],
  ['spending entries', 'ledger', 'at'],
];

/** Rows made (or changed) since a time, by kind in customer words (kinds with none are left out). */
export async function lostSince(store: { table(name: string): { count(where: Record<string, unknown>): Promise<number> } }, since: number): Promise<Record<string, number>> {
  const lost: Record<string, number> = {};
  for (const [words, table, field] of LOST_KINDS) {
    try {
      const n = await store.table(table).count({ [field]: { gt: since } });
      if (n > 0) lost[words] = n;
    } catch {
      // a kind that can't be counted is left out rather than guessed
    }
  }
  return lost;
}

/** The note the launcher leaves after a restore. */
export const RestoredNote = z.object({
  /** The version that was running before the restore, and the one the copy was made by. */
  from: z.string(),
  to: z.string(),
  backup: z.string(),
  /** Where the database that was replaced was moved. */
  replaced: z.string(),
  by: z.string(),
  at: z.number(),
});
export type RestoredNote = z.infer<typeof RestoredNote>;

function notePath(data: string): string {
  return join(data, 'updates', 'restored.json');
}

/** The launcher's note, if there is one. */
export function readRestoredNote(data: string): RestoredNote | undefined {
  try {
    return RestoredNote.parse(JSON.parse(readFileSync(notePath(data), 'utf8')));
  } catch {
    return undefined;
  }
}

export function removeRestoredNote(data: string): void {
  rmSync(notePath(data), { force: true });
}

/**
 * Swap the database for a backup (the hub must be stopped): the files it replaces are moved aside, never deleted.
 * Returns where the old database went.
 */
export function swapInBackup(options: { readonly db: string; readonly backup: string; readonly at: number }): string {
  if (!existsSync(options.backup)) throw new Error(`the backup ${options.backup} isn't there any more`);
  const stamp = new Date(options.at).toISOString().replace(/[:.]/g, '-');
  const replaced = `${options.db}.replaced-${stamp}`;
  mkdirSync(dirname(options.db), { recursive: true });
  if (existsSync(options.db)) renameSync(options.db, replaced);
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${options.db}${suffix}`)) renameSync(`${options.db}${suffix}`, `${replaced}${suffix}`);
  }
  try {
    copyFileSync(options.backup, `${options.db}.restoring`);
    renameSync(`${options.db}.restoring`, options.db);
  } catch (error) {
    // put the one that was there back
    if (existsSync(replaced)) renameSync(replaced, options.db);
    for (const suffix of ['-wal', '-shm']) if (existsSync(`${replaced}${suffix}`)) renameSync(`${replaced}${suffix}`, `${options.db}${suffix}`);
    throw error;
  }
  return replaced;
}

/** Put the replaced database back (a restore whose version didn't start): the copy is dropped. */
export function undoSwap(options: { readonly db: string; readonly replaced: string }): void {
  rmSync(options.db, { force: true });
  for (const suffix of ['-wal', '-shm']) rmSync(`${options.db}${suffix}`, { force: true });
  renameSync(options.replaced, options.db);
  for (const suffix of ['-wal', '-shm']) if (existsSync(`${options.replaced}${suffix}`)) renameSync(`${options.replaced}${suffix}`, `${options.db}${suffix}`);
}

/** Write the note for the hub that starts on the copy. */
export function writeRestoredNote(data: string, note: RestoredNote): void {
  mkdirSync(join(data, 'updates'), { recursive: true });
  writeFileSync(notePath(data), `${JSON.stringify(note, null, 2)}\n`);
}
