/**
 * Process plumbing the app (`main.ts`, `local-hub.ts`) and the background service (`service/runner.ts`) share:
 *
 * - **`killTree`** ends a process and everything it started, at once (`taskkill /T /F` on Windows; elsewhere the
 *   process group the hub leads, as it is spawned detached).
 * - **`appendLog`** adds a line to a log file, starting a new one (the old one kept as `<file>.1`) past 5 MB. Logging
 *   never throws.
 * - **`eachLine`** reads a child's output line by line with `readline`, which keeps a line split across chunks whole
 *   (so "fnloom is running." is never missed) and decodes UTF-8 across chunks (a character is never cut in two). Colour
 *   codes are taken out and blank lines skipped.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

/** How large a log file grows before a new one is started. */
export const LOG_LIMIT = 5 * 1024 * 1024;

/** How `killTree` reaches the operating system (tests give their own). */
export interface KillDeps {
  readonly platform?: NodeJS.Platform;
  readonly run?: (command: string, args: readonly string[]) => void;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
}

/** End a process and everything it started. */
export function killTree(pid: number, deps: KillDeps = {}): void {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') {
    const run = deps.run ?? ((command, args) => { spawnSync(command, [...args], { stdio: 'ignore', windowsHide: true }); });
    run('taskkill', ['/pid', String(pid), '/T', '/F']);
    return;
  }
  const kill = deps.kill ?? ((target, signal) => { process.kill(target, signal); });
  // the hub leads its own process group (spawned detached), so this ends the systems it started too
  try { kill(-pid, 'SIGKILL'); } catch { try { kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
}

/** Append a line to a log file, starting a new one past `limit` bytes (the old one kept as `<file>.1`). */
export function appendLog(file: string, line: string, limit: number = LOG_LIMIT): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file) && statSync(file).size > limit) { renameSync(file, `${file}.1`); }
    appendFileSync(file, `${line}\n`);
  } catch { /* logging never stops the app or the hub */ }
}

/** A line without its terminal colour codes. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/** Call `onLine` with each line a stream gives (whole, colour codes removed, blank ones skipped). */
export function eachLine(stream: Readable | null | undefined, onLine: (line: string) => void): void {
  if (stream === null || stream === undefined) { return; }
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  lines.on('line', (raw) => {
    const line = stripAnsi(raw);
    if (line.trim() !== '') { onLine(line); }
  });
}
