#!/usr/bin/env node
/**
 * The `harness` binary. It starts the CLI under tsx, as the hub and systems run: the CLI loads systems' TypeScript
 * (their contracts, when building) and aeye's dist, which plain Node can't load. In the published package it first
 * makes sure `node_modules/@fnloom/*` link to the package's own folders (`scripts/release/link.cjs`; nothing to do in
 * the repository, where npm workspaces make them).
 *
 * When an update installed a newer runtime in the data folder (`runtimes/current.json`; `@fnloom/hub/runtime` decides),
 * the command runs again on it instead. It waits for that run and exits with its code, passing on what its own parent
 * sends over an IPC channel (the desktop app and the background service ask `fnloom start` to stop that way) and a
 * closed channel (the app went away), and the signals a service manager sends, so a stop reaches the hub that runs.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const links = fileURLToPath(new URL('../../../scripts/release/link.cjs', import.meta.url));
if (existsSync(links)) { createRequire(import.meta.url)(links).ensureLinks(); }

const { register } = await import('tsx/esm/api');
register();

/** The data folder the command uses: `--data`, else `FNLOOM_DATA`, else the usual one. */
function dataFolder(defaultDataFolder) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--data');
  const inline = args.find((arg) => arg.startsWith('--data='));
  const given = at >= 0 ? args[at + 1] : inline !== undefined ? inline.slice('--data='.length) : process.env.FNLOOM_DATA;
  return given !== undefined && given !== '' ? resolve(given) : defaultDataFolder().path;
}

/** The newer runtime an update installed, when there is one and this isn't already a run on it. */
async function newerInstalled() {
  if (process.env.FNLOOM_RUNTIME_REEXEC === '1') return undefined;
  const { cliVersion, defaultDataFolder, installedRuntime } = await import('../../hub/src/updates/installed-runtime.ts');
  return installedRuntime(dataFolder(defaultDataFolder), { own: cliVersion(fileURLToPath(import.meta.url)), fallbackNode: process.execPath });
}

/** Run the command on another runtime and exit as it does, passing on IPC messages, a closed channel and signals. */
function runOn(runtime) {
  const ipc = typeof process.send === 'function';
  const child = spawn(runtime.node, [runtime.cli, ...process.argv.slice(2)], {
    stdio: ipc ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
    env: { ...process.env, FNLOOM_RUNTIME_REEXEC: '1' },
  });
  if (ipc) {
    process.on('message', (message) => { if (child.connected) child.send(message); });
    child.on('message', (message) => { if (process.connected) process.send(message); });
    // the parent went away: close the run's channel too, which stops `fnloom start` (`scripts/run-stack.ts`)
    process.on('disconnect', () => { if (child.connected) child.disconnect(); });
  }
  // a terminal's Ctrl+C reaches both processes; a service manager signals only this one
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => { if (signal !== 'SIGINT' && child.exitCode === null) { try { child.kill(signal); } catch { /* gone */ } } });
  }
  child.on('error', (error) => {
    console.error(`fnloom: the installed runtime at ${runtime.path} couldn't start: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => { process.exit(code ?? (signal === null ? 1 : 128 + (signalNumber(signal) ?? 0))); });
}

/** A signal's number, for the conventional 128 + n exit code. */
function signalNumber(signal) {
  return { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 }[signal];
}

const installed = await newerInstalled();
if (installed !== undefined) {
  runOn(installed);
} else {
  await import('../src/main.ts');
}
