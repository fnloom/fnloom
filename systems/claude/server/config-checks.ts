/**
 * The config page's checks (the contract's `configComponent.actions`), which an admin's config page sends before
 * claude has a valid config: list the folders in a folder for the folder picker (the drives, `/` and the home folder
 * at the top), say whether a path is a folder sessions can start in, whether Claude Code runs here and who it is
 * signed in as (with the models it offers), and whether a hub MCP the hub mints a token for opens a session with it. They read only names,
 * access and Claude Code's own account, never a file's content, and refuse a relative path rather than resolve it.
 */
import { access, constants, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse } from 'node:path';
import { McpClient, McpHttpClientTransport, McpHttpError } from '@ayepi/mcp';
import { HubMcpId, messageOf, type McpConnectAnswer } from '@fnloom/core';
import type { HubMcpGrants } from '@fnloom/sdk';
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

/** How a hub MCP check reaches the MCP: overridable in tests. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** How long a hub MCP check waits for an answer. */
export const HUB_MCP_TIMEOUT = 10_000;

/** How long the check's token lasts: it is used once, at once. */
export const CHECK_TOKEN_TTL = 60_000;

/** The label the check's token shows on the MCP's activity. */
export const CHECK_LABEL = 'Claude config check';

/**
 * Whether a hub MCP works for the Claude system: the hub mints a short session token for it (refused when the MCP is
 * gone or off, or doesn't let the Claude system give its sessions its tools), and an MCP client (`@ayepi/mcp`'s) opens
 * a session with that token at the address the hub gave, then closes it.
 */
export async function checkHubMcp(mcp: string, hub: Pick<HubMcpGrants, 'connectHubMcp'>, send: FetchLike = fetch): Promise<HubMcpCheckValue> {
  const id = HubMcpId.safeParse(mcp);
  if (!id.success) { return { minted: false, reached: false, accepted: false, problem: 'Pick a hub MCP first.' }; }
  let connection: McpConnectAnswer;
  try { connection = await hub.connectHubMcp({ mcp: id.data, label: CHECK_LABEL, ttl: CHECK_TOKEN_TTL }); } catch (error) {
    return { minted: false, reached: false, accepted: false, problem: `The hub didn’t give a token: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!connection.ok) { return { minted: false, reached: false, accepted: false, problem: connection.problem }; }
  const timeout = AbortSignal.timeout(HUB_MCP_TIMEOUT);
  /** The status of the first `POST` (the `initialize`), once it has come. */
  let status: number | undefined;
  const timed: typeof fetch = async (input, init) => {
    const response = await send(input, { ...init, signal: init?.signal === undefined || init.signal === null ? timeout : AbortSignal.any([init.signal, timeout]) });
    if (init?.method === 'POST') { status ??= response.status; }
    return response;
  };
  const transport = new McpHttpClientTransport(connection.url, { fetch: timed, headers: { authorization: `Bearer ${connection.token}` }, events: false });
  try {
    const client = await McpClient.connect(transport, { clientInfo: { name: 'fnloom-claude-config', version: '1' }, protocolVersion: '2025-06-18' });
    await client.close();
    return { minted: true, reached: true, accepted: true, status: status ?? 200 };
  } catch (error) {
    await transport.close();
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return { minted: true, reached: status !== undefined, accepted: false, problem: `No answer within ${String(HUB_MCP_TIMEOUT / 1000)} s.` };
    }
    if (error instanceof McpHttpError) { return { minted: true, reached: true, accepted: false, status: error.status, problem: 'The hub MCP refused the token the hub gave.' }; }
    if (status === undefined) { return { minted: true, reached: false, accepted: false, problem: `This machine couldn’t reach the hub MCP at ${connection.url}: is the hub’s public address one this machine can reach?` }; }
    if (status >= 400) { return { minted: true, reached: true, accepted: false, status, problem: `The hub MCP answered ${String(status)}.` }; }
    return { minted: true, reached: true, accepted: false, status, problem: `The hub MCP didn’t answer as an MCP: ${messageOf(error)}` };
  }
}
