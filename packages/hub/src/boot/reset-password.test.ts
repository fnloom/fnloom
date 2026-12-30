/**
 * A lost password set again from a real data folder: `resetPasswordFrom` loads the settings, license and extensions as
 * the hub does, opens `hub.sqlite`, sets the password, ends the person's sign-ins and makes `admin.json` follow; a folder
 * with no hub is refused without making one. The hub's `reset-password` one-shot (`main.ts`) runs the same, reading the
 * new password from stdin.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ActorId, AuthSessionId } from '@fnloom/core';
import { keepOwner } from '../access/people.ts';
import { ScryptHasher } from '../api/hash.ts';
import { memoryLog, testStore } from '../testing.ts';
import { tempDir } from '../store/fixtures.ts';
import { resetPasswordFrom } from './reset-password.ts';

const ADA = ActorId.parse('act_ada');
const hasher = new ScryptHasher(10);
const folders: Array<ReturnType<typeof tempDir>> = [];
afterEach(() => { for (const folder of folders.splice(0)) folder.dispose(); });

/** A data folder with a hub in it: Ada, its owner, with a password and two devices signed in, and `admin.json` for her. */
async function hubFolder(): Promise<{ dir: string }> {
  const folder = tempDir();
  folders.push(folder);
  const store = await testStore({ file: folder.file('hub.sqlite') });
  await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  await store.table('credentials').insert({ user: ADA, kind: 'password', secretHash: await hasher.hash('the old password'), createdAt: 1 });
  await keepOwner(store, ADA, 1);
  for (const id of ['aus_phone', 'aus_laptop']) {
    await store.table('authSessions').insert({ id: AuthSessionId.parse(id), user: ADA, version: 1, refreshHash: 'h', device: id, createdAt: 1, lastSeenAt: 1 });
  }
  await store.close();
  writeFileSync(folder.file('admin.json'), JSON.stringify({ url: 'http://127.0.0.1:4300', email: 'ada@example.com', password: 'the old password' }));
  return { dir: folder.dir };
}

/** What the folder's hub holds for Ada now. */
async function adaNow(dir: string): Promise<{ verifies: (password: string) => Promise<boolean>; sessions: number }> {
  const store = await testStore({ file: join(dir, 'hub.sqlite') });
  const credential = await store.table('credentials').get({ user: ADA, kind: 'password' });
  const sessions = await store.table('authSessions').count({ user: ADA });
  await store.close();
  return { verifies: (password) => hasher.verify(password, credential?.secretHash ?? ''), sessions };
}

const settingsFor = (dir: string) => ({ FNLOOM_DATA: dir, FNLOOM_PASSWORD_COST: '10', FNLOOM_EXTENSIONS: '' });

describe('reset-password on a data folder', () => {
  it('sets the owner’s password, signs her devices out and updates admin.json', async () => {
    const { dir } = await hubFolder();
    const outcome = await resetPasswordFrom(settingsFor(dir), { password: 'a brand new one' }, memoryLog().log);
    expect(outcome).toEqual({ exit: 0, result: { email: 'ada@example.com', name: 'Ada', owner: true, signedOut: 2, disabled: false, made: false, savedAdmin: true } });
    const ada = await adaNow(dir);
    expect(ada.sessions).toBe(0);
    await expect(ada.verifies('a brand new one')).resolves.toBe(true);
    await expect(ada.verifies('the old password')).resolves.toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'admin.json'), 'utf8'))).toMatchObject({ email: 'ada@example.com', password: 'a brand new one' });
  });

  it('refuses a folder with no hub in it, and makes none', async () => {
    const folder = tempDir();
    folders.push(folder);
    const outcome = await resetPasswordFrom(settingsFor(folder.dir), { password: 'a brand new one' }, memoryLog().log);
    expect(outcome.exit).toBe(1);
    expect(outcome.result['refused']).toContain('There is no hub in');
    expect(existsSync(folder.file('hub.sqlite'))).toBe(false);
  });

  it('runs as the hub’s one-shot command, the password from stdin', async () => {
    const { dir } = await hubFolder();
    const tsx = createRequire(import.meta.url).resolve('tsx/cli');
    const main = fileURLToPath(new URL('../main.ts', import.meta.url));
    const child = spawn(process.execPath, [tsx, main, 'reset-password', '--email', 'ADA@example.com'], {
      cwd: dir, env: { ...process.env, ...settingsFor(dir) }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end('typed on stdin!\n');
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    const code = await new Promise<number | null>((resolve) => { child.on('exit', resolve); });
    expect(code).toBe(0);
    expect(JSON.parse(out.trim().split('\n').at(-1) ?? '{}')).toMatchObject({ email: 'ada@example.com', signedOut: 2, savedAdmin: true });
    await expect((await adaNow(dir)).verifies('typed on stdin!')).resolves.toBe(true);
  }, 120_000);
});
