/**
 * `npm run release:start-check [-- --tarball <fnloom-x.y.z.tgz>] [--timeout <seconds>] [--keep]`: install the packed
 * `fnloom` package as a user would (unpacked into a new folder, its dependencies installed with npm), run
 * `fnloom start` on a free port with a new data folder, and pass once it prints "fnloom is running." and its address
 * answers. It fails if the command exits first or doesn't get there in time, printing the last lines it wrote.
 *
 * The release's pack job runs it before anything is published: the desktop app runs the same command, and a file the
 * package left out (0.10.0: `scripts/launcher/front-door.ts`) stopped `fnloom start` from ever answering.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { REPO } from './config.ts';

const { values } = parseArgs({ options: { tarball: { type: 'string' }, timeout: { type: 'string', default: '600' }, keep: { type: 'boolean', default: false } } });

/** The line `fnloom start` prints once the hub and its systems are up (the desktop app waits for it too). */
const READY_LINE = 'fnloom is running.';
const KEPT_LINES = 40;
/** Windows' own bsdtar (Git's GNU tar reads `C:\…` as a remote host). */
const TAR = process.platform === 'win32' ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

function newestTarball(): string {
  const dir = join(REPO, '.release');
  const found = existsSync(dir) ? readdirSync(dir).filter((name) => /^fnloom-\d.*\.tgz$/.test(name)).map((name) => join(dir, name)) : [];
  found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (found[0] === undefined) { throw new Error('No fnloom tarball in .release/: run npm run release:pack first (or pass --tarball)'); }
  return found[0];
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => { done(port); });
    });
  });
}

function stopTree(pid: number | undefined): void {
  if (pid === undefined) { return; }
  if (process.platform === 'win32') { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); return; }
  try { process.kill(-pid, 'SIGTERM'); } catch { /* gone already */ }
}

const tarball = resolve(values.tarball ?? newestTarball());
const timeout = Number(values.timeout) * 1000;
const work = mkdtempSync(join(tmpdir(), 'fnloom-start-check-'));
const app = join(work, 'fnloom');
const data = join(work, 'data');
const root = join(work, 'root');
mkdirSync(app, { recursive: true });
mkdirSync(root, { recursive: true });

let failed = false;
try {
  console.info('start-check.install', { tarball, into: app });
  execFileSync(TAR, ['-xzf', tarball, '-C', app, '--strip-components=1'], { stdio: 'inherit' });
  execFileSync('npm', ['install', '--omit=dev', '--no-package-lock', '--no-audit', '--no-fund'], { cwd: app, stdio: 'inherit', shell: process.platform === 'win32' });

  const port = await freePort();
  const url = `http://127.0.0.1:${port}/`;
  console.info('start-check.start', { port, data });
  const lines: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, FNLOOM_HOST: '127.0.0.1', FORCE_COLOR: '0' };
  // the checkout's own settings must not reach the installed command
  for (const key of Object.keys(env)) { if (key.startsWith('FNLOOM_') && key !== 'FNLOOM_HOST') { delete env[key]; } }
  const child = spawn(process.execPath, [join(app, 'packages', 'cli', 'bin', 'harness.mjs'), 'start', '--port', String(port), '--data', data, '--root', root], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
  });
  const outcome = await new Promise<string | undefined>((done) => {
    let ready = false;
    const timer = setTimeout(() => { done(`it didn't print "${READY_LINE}" within ${timeout / 1000} seconds`); }, timeout);
    const onData = (chunk: Buffer): void => {
      for (const raw of chunk.toString().split(/\r?\n/)) {
        // eslint-disable-next-line no-control-regex
        const line = raw.replace(/\u001b\[[0-9;]*m/g, '');
        if (line.trim() === '') { continue; }
        lines.push(line);
        if (lines.length > KEPT_LINES) { lines.shift(); }
        if (!ready && line.includes(READY_LINE)) {
          ready = true;
          clearTimeout(timer);
          void fetch(url, { signal: AbortSignal.timeout(30_000) })
            .then((response) => { done(response.ok ? undefined : `it said it was running, but ${url} answered ${response.status}`); })
            .catch((error: unknown) => { done(`it said it was running, but ${url} didn't answer: ${String(error)}`); });
        }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => { clearTimeout(timer); done(`it stopped while starting (exit code ${String(code)})`); });
  });
  stopTree(child.pid);
  if (outcome === undefined) {
    console.info('start-check.passed', { url });
  } else {
    failed = true;
    console.error(`fnloom start from ${tarball} failed: ${outcome}\n\nIts last lines:\n${lines.join('\n')}`);
  }
} finally {
  if (!values.keep) { try { rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 1_000 }); } catch { /* a file still held; the temp folder is the system's to clear */ } }
}
process.exit(failed ? 1 : 0);
