/**
 * The Files page's "Open in files", end to end: a hub started the real way (`startHub` with every real module, on a
 * SQLite file), an admin made through its setup, and the fs system paired over a real WebSocket link with one root.
 * The page's quiet reads (`readFn`, as the signed-in person) place a path named the way fs/read and fs/edit name it
 * (relative to the first root, or absolute inside it) and open it; a path outside the roots, a missing file and a
 * sensitive one are refused just as they are to the agent's fns.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client } from '@ayepi/core';
import { createDefaultResourceRegistry } from '@aeye/resources/default';
import { ActorId, InstanceName, QualifiedName, SystemName, hubWebSpec, type HubWebSpec, type Json } from '@fnloom/core';
import { hubModules, memoryLog, recordingPush, startHub, testSettings, type RunningHub } from '@fnloom/hub/boot/testing';
import { LinkHost, serve, type RunningSystem } from '@fnloom/sdk/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FilePlace, FileView } from '../shared/files-page.ts';
import { fs } from '../shared/index.ts';
import { AeyeDocuments } from './documents.ts';
import { fsEnv } from './env.ts';
import { createFsImpl } from './impl.ts';
import { DiskSnapshots, fsMigrations } from './snapshots.ts';
import { FakeChanges, FakeGit, FakeOpener, FakeRestarter, FakeShell, NO_IGNORES } from './testing.ts';

const dir = mkdtempSync(join(tmpdir(), 'fnloom-fs-files-page-'));
const work = join(dir, 'machine', 'work').replaceAll('\\', '/');
const FS = SystemName.parse('fs');
/** The hub writes its setup code here for the first admin (`api/auth.ts` SETUP_FILE). */
const SETUP_FILE = 'setup-code.txt';
let running: RunningHub;
let system: RunningSystem<'fs'> | undefined;
let token = '';

const api = () => client<HubWebSpec>({ baseUrl: `${running.url}/api`, manifest: hubWebSpec, validate: hubWebSpec });
/** A quiet read as the admin, as the Files page makes it. */
const read = (fn: string, args: Record<string, Json>): Promise<Json> =>
  api().call('readFn', { fn: QualifiedName.parse(`fs/${fn}`), args, on: InstanceName.parse('main') }, { headers: { authorization: `Bearer ${token}` } });

/** Wait until `check` holds (the link and the config settle in the background). */
async function until(check: () => Promise<boolean> | boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) { return; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

beforeAll(async () => {
  mkdirSync(join(work, 'src'), { recursive: true });
  writeFileSync(join(work, 'src', 'app.ts'), 'export const one = 1;\nexport const two = 2;\n');
  writeFileSync(join(work, '.env'), 'API_KEY=secret\n');
  writeFileSync(join(dir, 'machine', 'outside.md'), '# Not served\n');

  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DATA: dir, FNLOOM_DB_FILE: join(dir, 'hub.db'), FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules({ llm: () => ({ providers: {}, models: [] }) }),
  });
  const tokens = await api().call('createAdmin', { email: 'ada@example.com', name: 'Ada', password: 'correct horse battery', setup: readFileSync(join(dir, SETUP_FILE), 'utf8') });
  token = tokens.access;
  const ada = ActorId.parse((await api().call('me', { headers: { authorization: `Bearer ${token}` } })).id);
  const pairing = await running.services.link.pairing.createToken({ name: FS, expiresIn: 60_000, by: ada });

  const settings = { ...fsEnv.parse(), FS_COMMAND_TIMEOUT: 1_000 };
  const server = createFsImpl({
    settings, shell: new FakeShell(() => ({ exitCode: 0, stdout: '', stderr: '', ended: 'exit' })), git: new FakeGit(new Map()), opener: new FakeOpener(),
    snapshots: new DiskSnapshots(join(dir, 'fs-state', 'snapshots')), documents: new AeyeDocuments(createDefaultResourceRegistry()), restarter: new FakeRestarter(),
    watch: () => () => undefined, changes: new FakeChanges(), ignores: NO_IGNORES, now: () => Date.now(), baseEnv: process.env,
  });
  system = await serve(fs, server.impl, { hub: `${running.url.replace(/^http/, 'ws')}/link`, state: join(dir, 'fs-state'), version: '0.0.0', pairingToken: pairing.token, store: { migrations: fsMigrations } },
    // the hub asks its systems to stop as it stops: this one must not end the test runner
    new LinkHost({ process: { restart: () => new Promise<never>(() => undefined), exit: () => new Promise<never>(() => undefined) } }));
  await until(async () => (await running.services.store.table('instances').find({ where: { system: FS }, limit: 1 })).items.length > 0, 'fs to pair');
  await until(async () => 'version' in await running.services.link.config.set(FS, { roots: [{ path: work, name: 'work', writable: true, index: 'none' }] }, ada), 'fs config');
  await until(() => running.services.link.connections.connection(FS) !== undefined, 'fs to connect');
}, 120_000);

afterAll(async () => {
  await system?.stop();
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('Open in files on a running hub', () => {
  it('places a path the way fs/read names it and opens it, and refuses what the agent fns refuse', async () => {
    // the config reaches the machine in the background: the first read may still find no roots
    let placed: FilePlace | undefined;
    await until(async () => { placed = await read('files_locate', { path: 'src/app.ts' }).then((got) => FilePlace.parse(got), () => undefined); return placed !== undefined; }, 'the roots');
    expect(placed).toEqual({ path: 'work/src/app.ts', type: 'file' });
    expect(FilePlace.parse(await read('files_locate', { path: `${work}/src` }))).toEqual({ path: 'work/src', type: 'folder' });
    const file = FileView.parse(await read('files_file', { path: 'work/src/app.ts' }));
    expect(file).toMatchObject({ name: 'app.ts', text: 'export const one = 1;\nexport const two = 2;\n' });

    await expect(read('files_locate', { path: `${dir}/machine/outside.md` })).rejects.toThrow('outside the folders');
    await expect(read('files_locate', { path: 'src/gone.ts' })).rejects.toThrow("doesn't exist");
    await expect(read('files_locate', { path: '.env' })).rejects.toThrow('is sensitive');
  }, 60_000);
});
