/**
 * Folders of chats in the chat list (`Session.folder`): the listed chats split into one section per folder, folders by
 * name, each keeping the list's own order inside, and the chats in no folder after them. A folder is only a name a chat
 * carries, so the folders shown are the ones the loaded chats are in, plus any the hub named.
 */
import type { SessionSummary } from '@fnloom/core';

/** The drag data type a chat row carries (its id), dropped on a folder's heading to file it there. */
export const CHAT_DRAG = 'application/x-fnloom-chat';

/** One folder's section: its name and its chats in the list's order. */
export interface FolderSection<S extends Pick<SessionSummary, 'folder'>> {
  readonly name: string;
  readonly items: readonly S[];
}

/** The list split by folder: the folders (by name) first, then the chats in none. */
export interface FolderedList<S extends Pick<SessionSummary, 'folder'>> {
  readonly folders: readonly FolderSection<S>[];
  readonly loose: readonly S[];
}

/** Sort folder names as a person reads them: case and accents aside, numbers in order (`Trip 2` before `Trip 10`). */
export function byFolderName(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
}

/**
 * Split the listed chats into folder sections and the loose ones, keeping each one's order. Not `grouped`, every chat is
 * loose (the list shown flat).
 */
export function folderedList<S extends Pick<SessionSummary, 'folder'>>(items: readonly S[], grouped = true): FolderedList<S> {
  if (!grouped) { return { folders: [], loose: [...items] }; }
  const folders = new Map<string, S[]>();
  const loose: S[] = [];
  for (const item of items) {
    if (item.folder === undefined) { loose.push(item); continue; }
    const section = folders.get(item.folder);
    if (section === undefined) { folders.set(item.folder, [item]); } else { section.push(item); }
  }
  return { folders: [...folders.entries()].sort(([a], [b]) => byFolderName(a, b)).map(([name, list]) => ({ name, items: list })), loose };
}

/** Every folder name known: the loaded chats' and the hub's (`listValues`), once each, by name. */
export function knownFolders(items: readonly Pick<SessionSummary, 'folder'>[], named: readonly string[] = []): string[] {
  const seen = new Map<string, string>();
  for (const name of [...items.map((item) => item.folder), ...named]) {
    if (name === undefined || name.trim() === '') { continue; }
    const key = name.toLocaleLowerCase();
    if (!seen.has(key)) { seen.set(key, name); }
  }
  return [...seen.values()].sort(byFolderName);
}
