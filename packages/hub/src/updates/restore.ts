/**
 * Putting a backup back (Restore backup), offered when going back to the version before an update is refused because
 * that update changed data the older version can't read.
 *
 * - **What would be lost** (`lostSince`): rows made since the copy, counted by kind, shown before anyone confirms.
 * - **The swap** is the launcher's (`backup.restore`): it stops the hub, moves the database file (and its WAL files)
 *   aside as `hub.sqlite.replaced-<time>`, copies the backup in its place, starts the version that made the copy, and
 *   writes a note (`<data>/updates/restored.json`). The database the update's row was in is the one set aside, so the
 *   hub that starts on the copy reads the note and records the restore in its own history (`readRestoredNote`).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { HubStore } from '../store/index.ts';
import { isTableName } from '../store/schema.ts';

/** The kinds of rows counted as lost, in customer words. */
const COUNTED: ReadonlyArray<readonly [string, string]> = [
  ['sessions', 'chats'],
  ['messages', 'messages'],
  ['runs', 'runs'],
  ['context', 'context items'],
  ['contextChanges', 'context changes'],
];

/** Rows made since a time, by kind (kinds with none are left out). */
export async function lostSince(store: Pick<HubStore, 'table'>, since: number): Promise<Record<string, number>> {
  const lost: Record<string, number> = {};
  for (const [table, words] of COUNTED) {
    if (!isTableName(table)) continue;
    try {
      // every counted table keeps `createdAt`; a where the store's types can't see through
      const count = await (store.table(table) as unknown as { count(where: object): Promise<number> }).count({ createdAt: { gt: since } });
      if (count > 0) lost[words] = count;
    } catch {
      // a table that can't be counted this way is left out rather than guessed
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
