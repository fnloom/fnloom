/**
 * The background service's own program (`dist/service-runner.js`, copied to `<profile>/service/runner.js` when the
 * service is turned on): `node runner.js <config.json>`. The operating system starts it at sign-in (`background.ts`
 * registers it), and it keeps this computer's hub running until it is asked to stop:
 *
 * - **Runs** `fnloom start` with the port, data folder, fs folder and network choice in the config file (read again
 *   at each start), the same command the app runs (`hub-command.ts`), on a newer runtime a hub update installed in the
 *   data folder when there is one (looked for at each start), and writes the hub's output to the app's hub
 *   log, where the app's "Show the hub's log" finds it.
 * - **Restarts** a hub that stopped on its own, waiting longer each time (5 s, doubling to a minute; back to 5 s once
 *   it has run for 2 minutes).
 * - **Stops** when the stop file appears (how the app and the Windows installer ask, since Windows has no signal to
 *   send), or on SIGTERM, SIGINT or SIGHUP (launchd, systemd): it asks the hub to stop over its IPC channel, ends the
 *   whole process tree after a grace period, and exits 0, which the operating system takes as "don't restart".
 * - **One at a time:** it keeps its process id in the pid file, and a second copy started while one runs exits.
 *
 * The hub runs with an IPC channel, so if this program dies the hub stops too: none is left behind.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hubArgs, hubEnv } from '../main/hub-command.ts';
import { appendLog, eachLine, killTree as endTree } from '../main/proc.ts';
import { resolveRuntime, stagedRuntime } from '../main/runtime.ts';
import { PID_FRESH, parseServiceConfig, type ServiceConfig } from '../main/service-config.ts';

const STOP_GRACE = 20_000;
const FIRST_DELAY = 5_000;
const LONGEST_DELAY = 60_000;
const HEALTHY_AFTER = 120_000;
/** How often (in seconds) the pid file is written again; `PID_FRESH` in background.ts is a few times this. */
const HEARTBEAT_TICKS = 5;

// the last argument, so a launcher that adds its own (an AppImage's) doesn't move it
const configFile = process.argv.length > 2 ? process.argv[process.argv.length - 1] : undefined;
if (configFile === undefined) {
  console.error('usage: runner.js <config.json>');
  process.exit(2);
}

let config = readConfig(configFile);
let child: ChildProcess | undefined;
let stopping = false;
let restartTimer: NodeJS.Timeout | undefined;
let delay = FIRST_DELAY;

if (anotherRunner(config.pidFile)) {
  log('service', 'another copy of the background service is running; this one exits');
  process.exit(0);
}
mkdirSync(dirname(config.pidFile), { recursive: true });
writeFileSync(config.pidFile, String(process.pid));
// a stop file left from before isn't a request to stop this run
rmSync(config.stopFile, { force: true });

process.on('SIGTERM', () => { void stop('SIGTERM'); });
process.on('SIGINT', () => { void stop('SIGINT'); });
process.on('SIGHUP', () => { void stop('SIGHUP'); });
let ticks = 0;
setInterval(() => {
  if (existsSync(config.stopFile)) { void stop('the stop file'); return; }
  // the pid file's time says this program still runs (a pid alone can be another process's after a restart)
  if (++ticks % HEARTBEAT_TICKS === 0) { try { writeFileSync(config.pidFile, String(process.pid)); } catch { /* next time */ } }
}, 1_000);
process.on('exit', () => {
  try { if (readFileSync(config.pidFile, 'utf8').trim() === String(process.pid)) { rmSync(config.pidFile, { force: true }); } } catch { /* already gone */ }
  rmSync(config.stopFile, { force: true });
});

log('service', `background service started (fnloom ${config.version}, pid ${process.pid})`);
startHub();

function startHub(): void {
  restartTimer = undefined;
  if (stopping) { return; }
  try { config = readConfig(configFile ?? ''); } catch (error) { log('service', `the config file doesn't read, using the last one: ${String(error)}`); }
  const app = config.runtime === 'beside-executable'
    ? resolveRuntime({ packaged: true, resources: join(dirname(process.execPath), 'resources'), repository: '', platform: process.platform, env: process.env })
    : config.runtime;
  // the app was removed (or moved) without turning this off: stop, without asking to be restarted
  if (!existsSync(app.node) || !existsSync(app.cli)) {
    log('service', `fnloom isn't at ${app.cli} any more; the background service stops. Open the fnloom app to set it up again, or turn it off there.`);
    process.exit(0);
  }
  // a newer runtime a hub update installed in the data folder, looked for at each start
  const runtime = stagedRuntime(config.data, app, process.platform) ?? app;
  mkdirSync(config.data, { recursive: true });
  mkdirSync(config.root, { recursive: true });
  const env = hubEnv(process.env, runtime.path, process.platform, config.network);
  const started = Date.now();
  log('service', `starting the hub on port ${config.port}`);
  const hub = spawn(runtime.node, hubArgs({ cli: runtime.cli, port: config.port, data: config.data, root: config.root }), {
    cwd: config.root, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
    // its own process group on macOS and Linux, so ending it ends everything it started
    detached: process.platform !== 'win32',
  });
  child = hub;
  eachLine(hub.stdout, (line) => { log('out', line); });
  eachLine(hub.stderr, (line) => { log('err', line); });
  let ended = false;
  const again = (why: string): void => {
    if (ended) { return; }
    ended = true;
    if (child === hub) { child = undefined; }
    if (stopping) { return; }
    if (Date.now() - started > HEALTHY_AFTER) { delay = FIRST_DELAY; }
    log('service', `${why}; starting it again in ${Math.round(delay / 1000)} s`);
    restartTimer = setTimeout(startHub, delay);
    delay = Math.min(delay * 2, LONGEST_DELAY);
  };
  // a process that couldn't be started at all has no exit to follow
  hub.on('error', (error) => { if (hub.pid === undefined) { again(`the hub couldn't start: ${error.message}`); } else { log('service', `the hub: ${error.message}`); } });
  hub.once('exit', (code, signal) => { again(`the hub stopped (exit code ${String(code)}${signal === null ? '' : `, ${signal}`})`); });
}

async function stop(why: string): Promise<void> {
  if (stopping) { return; }
  stopping = true;
  // the watcher keeps writing the pid file while the hub stops
  if (restartTimer !== undefined) { clearTimeout(restartTimer); }
  log('service', `stopping (asked by ${why})`);
  const hub = child;
  if (hub !== undefined && hub.exitCode === null && hub.signalCode === null) {
    const exited = new Promise<void>((done) => { hub.once('exit', () => { done(); }); });
    try { if (hub.connected) { hub.send({ type: 'fnloom.stop' }); } else { killTree(hub); } } catch { killTree(hub); }
    const timer = setTimeout(() => { killTree(hub); }, STOP_GRACE);
    await exited;
    clearTimeout(timer);
  }
  log('service', 'background service stopped');
  process.exit(0);
}

function killTree(hub: ChildProcess): void {
  if (hub.pid !== undefined) { endTree(hub.pid); }
}

function readConfig(file: string): ServiceConfig {
  return parseServiceConfig(JSON.parse(readFileSync(file, 'utf8')));
}

/** Whether the pid file names another copy of this program that is still running (and wrote it lately). */
function anotherRunner(pidFile: string): boolean {
  try {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) { return false; }
    if (Date.now() - statSync(pidFile).mtimeMs > PID_FRESH) { return false; }
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A line in the hub's log (the app's format), starting a new file past 5 MB. */
function log(stream: string, line: string): void {
  appendLog(config.log, `${new Date().toISOString()} background ${stream} ${line}`);
}
