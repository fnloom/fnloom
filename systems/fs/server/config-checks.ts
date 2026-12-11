/**
 * The config page's checks (the contract's `configComponent.actions`), which an admin's folder picker sends before fs
 * has a valid config: list the folders in a folder (the drives, `/` and the home folder at the top), and say whether a
 * path is a folder fs can read and write in. They read only names and access, never a file's content, and refuse a
 * relative path rather than resolve it against the folder fs started in. Also: the command limits a config sets.
 */
import { access, constants, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse } from 'node:path';
import type { CommandLimitsValue, FolderListValue, PathCheckValue } from '../shared/index.ts';

/** The most folders one listing returns. */
export const FOLDERS_MAX = 500;

/** What the checks read of the machine: overridable in tests. */
export interface FolderProbe {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  /** Whether a drive's root (`C:\`) is there (Windows). */
  hasDrive(root: string): Promise<boolean>;
}

/** The machine fs runs on. */
export const MACHINE: FolderProbe = {
  platform: process.platform,
  home: homedir(),
  hasDrive: (root) => stat(root).then((found) => found.isDirectory(), () => false),
};

/** Whether a path is absolute on this machine's platform (a Windows path needs its drive). */
function absolute(path: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/u.test(path) : isAbsolute(path);
}

/** Why a folder couldn't be read, in words. */
function readProblem(error: unknown): string {
  const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  if (code === 'ENOENT') { return 'There is no folder here any more.'; }
  if (code === 'EACCES' || code === 'EPERM') { return 'fs isn’t allowed to look inside this folder.'; }
  if (code === 'ENOTDIR') { return 'That is a file, not a folder.'; }
  return 'This folder couldn’t be read.';
}

/** The top of the picker: the drives on Windows; `/` and the home folder elsewhere. */
async function top(probe: FolderProbe): Promise<FolderListValue> {
  if (probe.platform === 'win32') {
    const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZAB'.match(/[A-Z]/gu) ?? [];
    const found = await Promise.all(letters.map(async (letter) => ((await probe.hasDrive(`${letter}:\\`)) ? letter : undefined)));
    const drives = found.filter((letter) => letter !== undefined).map((letter) => ({ name: `${letter}:`, path: `${letter}:\\` }));
    return { path: null, parent: null, folders: [{ name: 'Home', path: probe.home }, ...drives] };
  }
  return { path: null, parent: null, folders: [{ name: 'Home', path: probe.home }, { name: '/', path: '/' }] };
}

/** The folders in a folder (hidden ones left out), by name; `null` lists the top. */
export async function listFolders(path: string | null, probe: FolderProbe = MACHINE): Promise<FolderListValue> {
  if (path === null || path.trim() === '') { return top(probe); }
  const at = path.trim();
  if (!absolute(at, probe.platform)) { return { path: null, parent: null, folders: (await top(probe)).folders, problem: `“${at}” isn’t a full path, so the list starts from the top.` }; }
  const up = dirname(at);
  const parent = up === at || parse(at).root === at ? null : up;
  try {
    const entries = await readdir(at, { withFileTypes: true });
    const folders = entries
      .filter((entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
      .map((entry) => ({ name: entry.name, path: join(at, entry.name) }));
    // a link counts when it leads to a folder
    const kept = (await Promise.all(folders.map(async (folder) => ((await stat(folder.path).then((s) => s.isDirectory(), () => false)) ? folder : undefined))))
      .filter((folder) => folder !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
    const more = kept.length > FOLDERS_MAX ? { problem: `Showing the first ${String(FOLDERS_MAX)} of ${String(kept.length)} folders: type the path to go deeper.` } : {};
    return { path: at, parent, folders: kept.slice(0, FOLDERS_MAX), ...more };
  } catch (error) {
    return { path: at, parent, folders: [], problem: readProblem(error) };
  }
}

/** Whether a path is a folder fs can read, and write in. A relative path is never there: it is refused, not resolved. */
export async function checkFolder(path: string, probe: Pick<FolderProbe, 'platform'> = MACHINE): Promise<PathCheckValue> {
  const at = path.trim();
  if (!absolute(at, probe.platform)) { return { exists: false, folder: false, writable: false, note: 'That isn’t a full path.' }; }
  const found = await stat(at).catch(() => undefined);
  if (found === undefined) { return { exists: false, folder: false, writable: false }; }
  if (!found.isDirectory()) { return { exists: true, folder: false, writable: false }; }
  const readable = await access(at, constants.R_OK).then(() => true, () => false);
  const writable = await access(at, constants.W_OK).then(() => true, () => false);
  return readable ? { exists: true, folder: true, writable } : { exists: true, folder: true, writable, note: 'Found, but fs isn’t allowed to read it.' };
}

/** How long commands may run: the config's limits over the machine's (`FS_COMMAND_TIMEOUT`, `FS_COMMAND_TIMEOUT_MAX`). */
export function commandLimitsOf(config: { readonly commands?: CommandLimitsValue | undefined }, machine: { readonly timeout: number; readonly maxTimeout: number }): { readonly timeout: number; readonly maxTimeout: number } {
  const maxTimeout = config.commands?.maxTimeout ?? machine.maxTimeout;
  return { timeout: Math.min(config.commands?.timeout ?? machine.timeout, maxTimeout), maxTimeout };
}
