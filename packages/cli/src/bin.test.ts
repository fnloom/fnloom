/**
 * The `harness` binary itself (`bin/harness.mjs`), run as a process: it runs this CLI unless an update installed a newer
 * runtime in the data folder, and then runs the command on that one, passing on its parent's IPC messages and a closed
 * channel (how the desktop app and the background service stop `fnloom start`), and exiting as that run does.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

const BIN = fileURLToPath(new URL('../bin/harness.mjs', import.meta.url));
const OWN = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))).version;

/**
 * A stand-in for an installed runtime's CLI: it prints what it was run with, says `ready` over IPC, prints a message it
 * is sent and exits 7, notes a closed channel in `disconnected` and exits 8; without IPC it exits 3.
 */
const FAKE_CLI = `
import { writeFileSync } from 'node:fs';
process.stdout.write('fake ' + process.argv.slice(2).join(' ') + ' reexec=' + process.env.FNLOOM_RUNTIME_REEXEC + '\\n');
if (process.send === undefined) process.exit(3);
process.on('message', (m) => { process.stdout.write('got ' + JSON.stringify(m) + '\\n'); process.exit(7); });
process.on('disconnect', () => { writeFileSync(new URL('./disconnected', import.meta.url), 'yes'); process.exit(8); });
process.send({ type: 'ready' });
`;

const made: string[] = [];
const running: ChildProcess[] = [];
afterEach(() => {
  for (const child of running.splice(0)) if (child.exitCode === null) child.kill();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A data folder with an installed runtime of `version` whose CLI is the stand-in; `undefined` makes none. */
function dataWith(version: string | undefined): { data: string; runtime: string } {
  const data = mkdtempSync(join(tmpdir(), 'fnloom-bin-'));
  made.push(data);
  const runtime = join(data, 'runtimes', version ?? 'none');
  if (version !== undefined) {
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, 'cli.mjs'), FAKE_CLI);
    writeFileSync(join(runtime, 'runtime.json'), JSON.stringify({ format: 1, version, node: process.execPath, cli: 'cli.mjs' }));
    writeFileSync(join(runtime, '.verified'), JSON.stringify({ manifestSha256: 'm-1' }));
    writeFileSync(join(data, 'runtimes', 'current.json'), JSON.stringify({ version, path: runtime, manifestSha256: 'm-1', since: 1 }));
  }
  return { data, runtime };
}

/** Run the binary; resolves with its exit code and output. `withIpc` gets the process to talk to while it runs. */
function run(args: readonly string[], data: string, withIpc?: (child: ChildProcess, ready: Promise<void>) => void): Promise<{ code: number | null; out: string }> {
  const env: Record<string, string | undefined> = { ...process.env, FNLOOM_DATA: data, FNLOOM_RUNTIME_REEXEC: undefined };
  const child = spawn(process.execPath, [BIN, ...args], { env, stdio: withIpc === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'ipc'] });
  running.push(child);
  let out = '';
  child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  const ready = new Promise<void>((resolve) => { child.on('message', (m: unknown) => { if (typeof m === 'object' && m !== null && Reflect.get(m, 'type') === 'ready') resolve(); }); });
  withIpc?.(child, ready);
  return new Promise((resolve) => { child.on('exit', (code) => { resolve({ code, out }); }); });
}

describe('bin/harness.mjs', () => {
  it('runs this CLI when no runtime is installed, or the installed one is older or the same', async () => {
    for (const version of [undefined, '0.0.1', OWN]) {
      const { data } = dataWith(version);
      const { code, out } = await run(['--help'], data);
      expect(code).toBe(0);
      expect(out).toContain('start [--port <n>]');
      expect(out).not.toContain('fake');
    }
  }, 60_000);

  it('runs the command on a newer installed runtime and exits with its code', async () => {
    const { data } = dataWith('999.0.0');
    const { code, out } = await run(['start', '--port', '4999'], data);
    expect(out).toContain('fake start --port 4999 reexec=1');
    expect(code).toBe(3);
  }, 30_000);

  it("passes its parent's IPC messages on to that run (a stop reaches the hub that runs)", async () => {
    const { data } = dataWith('999.0.0');
    const { code, out } = await run(['start'], data, (child, ready) => { void ready.then(() => child.send({ type: 'fnloom.stop' })); });
    expect(out).toContain('got {"type":"fnloom.stop"}');
    expect(code).toBe(7);
  }, 30_000);

  it('closes the run’s channel when its parent goes away, so no hub is left behind', async () => {
    const { data, runtime } = dataWith('999.0.0');
    const { code } = await run(['start'], data, (child, ready) => { void ready.then(() => { child.disconnect(); }); });
    expect(code).toBe(8);
    expect(existsSync(join(runtime, 'disconnected'))).toBe(true);
  }, 30_000);
});
