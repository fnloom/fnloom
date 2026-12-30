/**
 * The background service's program (`runner.ts`), run as a process on stand-in CLIs: it starts the hub on a newer
 * runtime a hub update installed in the data folder (never an older one), logs its output by whole lines, and stops it
 * over its IPC channel when the stop file appears.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const RUNNER = fileURLToPath(new URL('./runner.ts', import.meta.url));
const REPOSITORY = fileURLToPath(new URL('../../../../', import.meta.url));

/** A stand-in for `fnloom start`: says who it is, then waits for a message, which it prints before exiting 0. */
const cli = (name: string): string => `
process.stdout.write('${name} ' + process.argv.slice(2, 4).join(' ') + '\\n');
process.on('message', (m) => { process.stdout.write('got ' + JSON.stringify(m) + '\\n'); process.exit(0); });
setInterval(() => undefined, 1000);
`;

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** Run the service until its hub has started, then ask it to stop; resolves with its exit code and its log. */
async function runService(installedVersion: string): Promise<{ code: number | null; log: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'fnloom-runner-'));
  made.push(dir);
  // the app's own package, 1.0.0
  mkdirSync(join(dir, 'app', 'packages', 'cli', 'bin'), { recursive: true });
  writeFileSync(join(dir, 'app', 'package.json'), JSON.stringify({ version: '1.0.0' }));
  writeFileSync(join(dir, 'app', 'packages', 'cli', 'bin', 'harness.mjs'), cli('app'));
  // the runtime a hub update installed in the data folder
  const runtime = join(dir, 'data', 'runtimes', installedVersion);
  mkdirSync(runtime, { recursive: true });
  writeFileSync(join(runtime, 'cli.mjs'), cli('installed'));
  writeFileSync(join(runtime, 'runtime.json'), JSON.stringify({ format: 1, version: installedVersion, node: process.execPath, cli: 'cli.mjs' }));
  writeFileSync(join(runtime, '.verified'), JSON.stringify({ manifestSha256: 'm' }));
  writeFileSync(join(dir, 'data', 'runtimes', 'current.json'), JSON.stringify({ version: installedVersion, path: runtime, manifestSha256: 'm', since: 1 }));
  const config = {
    version: '1.0.0', runtime: { node: process.execPath, cli: join(dir, 'app', 'packages', 'cli', 'bin', 'harness.mjs'), path: [] }, port: 4999,
    data: join(dir, 'data'), root: join(dir, 'files'), network: false, log: join(dir, 'hub.log'), stopFile: join(dir, 'stop'), pidFile: join(dir, 'pid'),
  };
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  const service = spawn(process.execPath, ['--import', 'tsx', RUNNER, join(dir, 'config.json')], { cwd: REPOSITORY, stdio: 'ignore' });
  const exited = new Promise<number | null>((resolve) => { service.on('exit', resolve); });
  const log = (): string => { try { return readFileSync(config.log, 'utf8'); } catch { return ''; } };
  try {
    await vi.waitFor(() => { expect(log()).toMatch(/ out (app|installed) start --port/); }, { timeout: 20_000, interval: 100 });
    writeFileSync(config.stopFile, '');
    return { code: await exited, log: log() };
  } finally {
    if (service.exitCode === null) service.kill();
  }
}

describe('the background service', () => {
  it('runs the hub on a newer installed runtime and stops it over IPC', async () => {
    const { code, log } = await runService('2.0.0');
    expect(log).toContain('background out installed start --port');
    expect(log).toContain('background out got {"type":"fnloom.stop"}');
    expect(log).toContain('background service stopped');
    expect(code).toBe(0);
  }, 40_000);

  it('runs the app’s own CLI when the installed runtime is older', async () => {
    const { code, log } = await runService('0.9.0');
    expect(log).toContain('background out app start --port');
    expect(log).not.toContain('installed start');
    expect(code).toBe(0);
  }, 40_000);
});
