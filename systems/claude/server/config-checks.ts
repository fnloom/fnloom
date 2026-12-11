/**
 * The config page's checks (the contract's `configComponent.actions`), which an admin's config page sends before
 * claude has a valid config: list the folders in a folder for the folder picker (the drives, `/` and the home folder
 * at the top), say whether a path is a folder sessions can start in, whether Claude Code runs here and who it is
 * signed in as (with the models it offers), and whether a hub MCP answers with its secret. They read only names,
 * access and Claude Code's own account, never a file's content, and refuse a relative path rather than resolve it.
 */
import { access, constants, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse } from 'node:path';
import { SECRET_KEPT } from '@fnloom/core';
import type { ClaudeAccountValue, FolderListValue, HubMcpCheckValue, PathCheckValue } from '../shared/index.ts';

/** The most folders one listing returns. */
export const FOLDERS_MAX = 500;

/** What the checks read of the machine: overridable in tests. */
export interface FolderProbe {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  /** Whether a drive's root (`C:\`) is there (Windows). */
  hasDrive(root: string): Promise<boolean>;
}

/** The machine claude runs on. */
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
  if (code === 'EACCES' || code === 'EPERM') { return 'claude isn’t allowed to look inside this folder.'; }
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
    const kept = (await Promise.all(folders.map(async (folder) => ((await stat(folder.path).then((s) => s.isDirectory(), () => false)) ? folder : undefined))))
      .filter((folder) => folder !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
    const more = kept.length > FOLDERS_MAX ? { problem: `Showing the first ${String(FOLDERS_MAX)} of ${String(kept.length)} folders: type the path to go deeper.` } : {};
    return { path: at, parent, folders: kept.slice(0, FOLDERS_MAX), ...more };
  } catch (error) {
    return { path: at, parent, folders: [], problem: readProblem(error) };
  }
}

/** Whether a path is a folder Claude can work in (read, and write). A relative path is refused, not resolved. */
export async function checkFolder(path: string, probe: Pick<FolderProbe, 'platform'> = MACHINE): Promise<PathCheckValue> {
  const at = path.trim();
  if (!absolute(at, probe.platform)) { return { exists: false, folder: false, writable: false, note: 'That isn’t a full path.' }; }
  const found = await stat(at).catch(() => undefined);
  if (found === undefined) { return { exists: false, folder: false, writable: false }; }
  if (!found.isDirectory()) { return { exists: true, folder: false, writable: false }; }
  const readable = await access(at, constants.R_OK).then(() => true, () => false);
  const writable = await access(at, constants.W_OK).then(() => true, () => false);
  if (!readable) { return { exists: true, folder: true, writable, note: 'Found, but claude isn’t allowed to read it.' }; }
  return writable ? { exists: true, folder: true, writable } : { exists: true, folder: true, writable, note: 'Found, but read only: Claude can read here and plan, not change files.' };
}

/** What Claude Code says of itself on this machine: who it is signed in as, and the models it offers. */
export interface ClaudeAccountProbe {
  account(): Promise<ClaudeAccountValue>;
}

/** Claude Code's account, in words, never throwing: a failure to start it is said, not thrown. */
export async function checkClaude(probe: ClaudeAccountProbe): Promise<ClaudeAccountValue> {
  try {
    return await probe.account();
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    const missing = /ENOENT|not found|cannot find/iu.test(text);
    return {
      runs: false, signedIn: false, models: [],
      problem: missing ? 'Claude Code couldn’t be started on this machine: install it, or set CLAUDE_EXECUTABLE to where it is.' : `Claude Code didn’t start: ${text}`,
    };
  }
}

/** How a hub MCP check sends its request: overridable in tests. */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number }>;

/** How long a hub MCP check waits for an answer. */
export const HUB_MCP_TIMEOUT = 10_000;

/**
 * Whether a hub MCP answers its `initialize` with this secret: reached and let in, reached but the secret refused,
 * or not reached. A secret the page shows as kept (`SECRET_KEPT`) is the saved one, when there is one.
 */
export async function checkHubMcp(input: { readonly url: string; readonly secret: string }, saved: string | undefined, send: FetchLike = fetch): Promise<HubMcpCheckValue> {
  let url: URL;
  try { url = new URL(input.url); } catch { return { reached: false, accepted: false, problem: 'That isn’t a web address (it starts with https:// or http://).' }; }
  const secret = input.secret === SECRET_KEPT ? saved : input.secret;
  if (secret === undefined || secret === '') { return { reached: false, accepted: false, problem: 'Paste the hub MCP’s secret first.' }; }
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fnloom-claude-config', version: '1' } } });
  try {
    const answer = await send(url.toString(), {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${secret}` }, body, signal: AbortSignal.timeout(HUB_MCP_TIMEOUT),
    });
    if (answer.status === 401 || answer.status === 403) { return { reached: true, accepted: false, status: answer.status, problem: 'The hub MCP refused this secret.' }; }
    if (answer.status >= 400) { return { reached: true, accepted: false, status: answer.status, problem: `The address answered ${String(answer.status)}: is it the hub MCP’s address?` }; }
    return { reached: true, accepted: true, status: answer.status };
  } catch (error) {
    const late = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { reached: false, accepted: false, problem: late ? `No answer within ${String(HUB_MCP_TIMEOUT / 1000)} s.` : 'This machine couldn’t reach that address.' };
  }
}
