/**
 * Whole-hub backups against a real hub, end to end, through the real CLI. A hub of its own gets a chat and a Vault
 * secret; `fnloom backup --passphrase -` asks it for a backup while it runs and follows it; a chat made after
 * the backup is left out of it. `fnloom restore` refuses while the hub runs, then, once it is stopped, puts the backup
 * onto a new data folder (another machine's, as after a disk failure): a hub started there has the chat from before
 * and not the one after, and its Vault opens the secret (the keys came back, unsealed with the passphrase). Restoring
 * onto the first folder moves what was there aside.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { HubBackupsView } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../packages/cli/src/cli.ts';
import type { CliIo } from '../packages/cli/src/command.ts';
import { nodeIo } from '../packages/cli/src/io.ts';
import { fsConfig, ROOT, startStack, type Stack } from '../scripts/stack.ts';
import { settings } from './kit.ts';

/** This suite's hub: its own port and data folders. */
const PORT = Number(process.env['FNLOOM_E2E_BACKUP_PORT'] ?? 4344);
const DATA = resolve(ROOT, `${settings.FNLOOM_E2E_DATA}-backup`);
const MOVED = resolve(ROOT, `${settings.FNLOOM_E2E_DATA}-backup-restored`);
const PASSPHRASE = 'a passphrase for the e2e backup';
const admin = { email: settings.FNLOOM_E2E_EMAIL, password: settings.FNLOOM_E2E_PASSWORD };

let stack: Stack | undefined;
const cwd = mkdtempSync(join(tmpdir(), 'fnloom-backup-e2e-'));

/** Start a hub on a data folder. */
function start(data: string): Promise<Stack> {
  return startStack({
    port: PORT, data, admin, build: false, watch: false, only: new Set(['hub']), systems: { fs: fsConfig(ROOT) },
    hubEnv: { FNLOOM_LOG_FILES: 'false' }, output: () => undefined,
  });
}

/** The real CLI's io (a folder with no `.env`), its output kept. */
function cli(env: Record<string, string>, stdin: readonly string[] = []): CliIo & { lines: string[]; warnings: string[] } {
  const lines: string[] = [];
  const warnings: string[] = [];
  const io = nodeIo(cwd, { ...env, FNLOOM_URL: `http://127.0.0.1:${String(PORT)}`, FNLOOM_ADMIN_EMAIL: admin.email, FNLOOM_ADMIN_PASSWORD: admin.password });
  return {
    ...io, lines, warnings,
    out: { line: (text) => { lines.push(text); }, warn: (text) => { warnings.push(text); } },
    stdin: async function* () { for (const line of stdin) yield line; },
  };
}

/** The hub started last (a test that needs one fails without it). */
function running(): Stack {
  if (stack === undefined) throw new Error('no hub is running');
  return stack;
}

async function titles(hub: Stack): Promise<string[]> {
  return (await hub.admin.hub.call('sessions', { limit: 100 })).items.map((s) => s.title);
}

let backup = '';

beforeAll(async () => {
  for (const dir of [DATA, MOVED]) rmSync(dir, { recursive: true, force: true });
  stack = await start(DATA);
  await stack.admin.hub.call('createSession', { title: 'before the backup' });
  await stack.admin.hub.call('vaultDeclare', { name: 'e2e_backup_key', secret: true, label: 'A key to keep' });
  await stack.admin.hub.call('vaultSet', { name: 'e2e_backup_key', target: 'shared', value: 'sk-kept-through-the-backup' });
}, 300_000);

afterAll(async () => {
  await stack?.stop();
  rmSync(cwd, { recursive: true, force: true });
});

describe('fnloom backup and fnloom restore on a real hub', () => {
  it('backs the hub up while it runs, through the CLI', async () => {
    const io = cli({}, [PASSPHRASE]);
    expect(await runCli(['backup', '--passphrase', '-'], io)).toBe(0);
    const made = io.lines.find((line) => line.startsWith('backed up to '));
    expect(made).toBeDefined();
    backup = (made ?? '').replace(/^backed up to (.*) \(.*\) on the hub's machine$/, '$1');
    expect(backup.startsWith(join(DATA, 'backups'))).toBe(true);
    expect(io.warnings).toEqual([]);
    const hub = running();
    const view: HubBackupsView = await hub.admin.hub.call('hubBackups', {});
    expect(view.backups[0]).toMatchObject({ path: backup, keys: 'sealed', database: 'included' });
    // made after the backup: not in it
    await hub.admin.hub.call('createSession', { title: 'after the backup' });
  }, 300_000);

  it('refuses to restore while the hub runs', async () => {
    const io = cli({ FNLOOM_BACKUP_PASSPHRASE: PASSPHRASE });
    expect(await runCli(['restore', backup, '--data', DATA], io)).toBe(1);
    expect(io.warnings[0]).toMatch(/A hub is running on/);
  });

  it('restores onto another machine\'s folder: chats, the Vault\'s secrets and the data from before', async () => {
    await stack?.stop();
    stack = undefined;
    const io = cli({ FNLOOM_BACKUP_PASSPHRASE: PASSPHRASE });
    expect(await runCli(['restore', backup, '--data', MOVED], io)).toBe(0);
    expect(io.lines.at(-1)).toBe('start the hub to use it (fnloom start)');
    stack = await start(MOVED);
    const hub = stack;
    expect(await titles(hub)).toContain('before the backup');
    expect(await titles(hub)).not.toContain('after the backup');
    const revealed = await hub.admin.hub.call('vaultReveal', { name: 'e2e_backup_key', target: 'shared' });
    expect(revealed.value).toBe('sk-kept-through-the-backup');
  }, 300_000);

  it('restores onto the first folder, moving what was there aside', async () => {
    await stack?.stop();
    stack = undefined;
    const io = cli({ FNLOOM_BACKUP_PASSPHRASE: PASSPHRASE });
    expect(await runCli(['restore', backup, '--data', DATA], io)).toBe(0);
    const aside = readdirSync(DATA).filter((name) => name.includes('.replaced-'));
    expect(aside.some((name) => name.startsWith('hub.sqlite.replaced-'))).toBe(true);
    expect(aside.some((name) => name.startsWith('keys.json.replaced-'))).toBe(true);
    // the backups folder itself isn't part of a backup, so it stays as it was
    expect(existsSync(backup)).toBe(true);
    stack = await start(DATA);
    expect(await titles(stack)).not.toContain('after the backup');
  }, 300_000);
});
