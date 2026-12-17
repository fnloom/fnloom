/**
 * Folders on an fs machine as a context source, end to end: a hub started the real way (`startHub` with every real
 * module, on a SQLite file), the fs system pairing with it over a real WebSocket link with a pairing token and getting
 * its roots as config, and an admin adding an `fs` source for one of its folders. A sync lists the folder through fs,
 * leaves out what the source's exclusions and fs's sensitivity rules say (`node_modules`, logs, env files), and imports
 * the rest as context; a file changed on disk is imported again by the next sync, and one deleted goes.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultResourceRegistry } from '@aeye/resources/default';
import { ActorId, SystemName, WELL_KNOWN_GROUPS, mintId, type ContextSourceId } from '@fnloom/core';
import { hubModules, memoryLog, recordingPush, startHub, testSettings, type RunningHub } from '@fnloom/hub/boot/testing';
import { LinkHost, serve, type RunningSystem } from '@fnloom/sdk/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fs } from '../shared/index.ts';
import { AeyeDocuments } from './documents.ts';
import { fsEnv } from './env.ts';
import { createFsImpl } from './impl.ts';
import { DiskSnapshots, fsMigrations } from './snapshots.ts';
import { FakeChanges, FakeGit, FakeOpener, FakeRestarter, FakeShell, NO_IGNORES } from './testing.ts';

const dir = mkdtempSync(join(tmpdir(), 'fnloom-fs-source-'));
const work = join(dir, 'machine', 'work').replaceAll('\\', '/');
const ADA = ActorId.parse(mintId('actor'));
const FS = SystemName.parse('fs');
const admin = { actor: ADA, admin: true };
let running: RunningHub;
let system: RunningSystem<'fs'> | undefined;

/** Wait until `check` holds (the link and the kinds settle in the background). */
async function until(check: () => Promise<boolean> | boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) { return; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

beforeAll(async () => {
  mkdirSync(join(work, 'docs', 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(work, 'docs', 'plan.md'), '# Plan\n\nThe launch is on Monday.\n');
  writeFileSync(join(work, 'docs', 'notes.md'), '# Notes\n\nKeep the notes short.\n');
  writeFileSync(join(work, 'docs', 'debug.log'), 'a log line\n');
  writeFileSync(join(work, 'docs', '.env'), 'API_KEY=secret\n');
  writeFileSync(join(work, 'docs', 'node_modules', 'pkg', 'readme.md'), '# A package\n');
  writeFileSync(join(work, 'elsewhere.md'), '# Not chosen\n');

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
  await running.services.store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  const { token } = await running.services.link.pairing.createToken({ name: FS, expiresIn: 60_000, by: ADA });

  const settings = { ...fsEnv.parse(), FS_COMMAND_TIMEOUT: 1_000 };
  const server = createFsImpl({
    settings, shell: new FakeShell(() => ({ exitCode: 0, stdout: '', stderr: '', ended: 'exit' })), git: new FakeGit(new Map()), opener: new FakeOpener(),
    snapshots: new DiskSnapshots(join(dir, 'fs-state', 'snapshots')), documents: new AeyeDocuments(createDefaultResourceRegistry()), restarter: new FakeRestarter(),
    watch: () => () => undefined, changes: new FakeChanges(), ignores: NO_IGNORES, now: () => Date.now(), baseEnv: process.env,
  });
  system = await serve(fs, server.impl, { hub: `${running.url.replace(/^http/, 'ws')}/link`, state: join(dir, 'fs-state'), version: '0.0.0', pairingToken: token, store: { migrations: fsMigrations } },
    // the hub asks its systems to stop as it stops: this one must not end the test runner
    new LinkHost({ process: { restart: () => new Promise<never>(() => undefined), exit: () => new Promise<never>(() => undefined) } }));
  // paired by the token; its roots come as its config
  await until(async () => (await running.services.store.table('instances').find({ where: { system: FS }, limit: 1 })).items.length > 0, 'fs to pair');
  // once its contract has come, its config can be set
  await until(async () => 'version' in await running.services.link.config.set(FS, { roots: [{ path: work, name: 'work', writable: false, index: 'none' }] }, ADA), 'fs config');
  await until(() => running.services.resources.sources.kinds.get('fs') !== undefined && running.services.link.connections.connection(FS) !== undefined, 'the fs source kind');
}, 120_000);

afterAll(async () => {
  await system?.stop();
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** Sync a source and wait for the sync to end. */
async function synced(source: ContextSourceId): Promise<void> {
  const { sources } = running.services.resources;
  await sources.sync({ source }, admin);
  await until(async () => {
    await sources.settled(source);
    const record = await running.services.store.table('contextSources').get(source);
    return record !== undefined && record.syncing === undefined && record.state !== 'listing' && record.state !== 'importing';
  }, 'the sync to end', 60_000);
  await sources.settled(source);
}

/** The source's ledger, by path. */
async function ledger(source: ContextSourceId): Promise<Map<string, { decision: string; import?: string | undefined; items: readonly string[]; goneAt?: number | undefined }>> {
  const rows = (await running.services.store.table('sourceFiles').find({ where: { source }, limit: 100 })).items;
  return new Map(rows.map((row) => [row.path, row]));
}

describe('an fs folder as a context source on a running hub', () => {
  it('offers the instance and its folders, syncs the folder without what is excluded, and picks up a changed file', async () => {
    const { sources } = running.services.resources;
    const systems = sources.kinds.systems;
    expect((await systems?.choices('fs', 'instance', {}, undefined, undefined, admin))?.map((one) => one.value)).toEqual(['main']);
    expect((await systems?.choices('fs', 'folders', { instance: 'main' }, undefined, 'work', admin))?.map((one) => one.value)).toEqual(['work/docs']);

    const view = await sources.add({
      name: 'Docs on the machine', group: WELL_KNOWN_GROUPS.shared, kind: 'fs', location: { instance: 'main', folders: 'work/docs' },
      rules: { types: ['text', 'documents'], exclude: ['**/node_modules/**', '*.log'] },
    }, admin);
    const id = view.source.id;
    await synced(id);
    let files = await ledger(id);
    expect(files.get('work/docs/plan.md')).toMatchObject({ decision: 'included', import: 'imported' });
    expect(files.get('work/docs/notes.md')).toMatchObject({ decision: 'included', import: 'imported' });
    expect(files.get('work/docs/debug.log')).toMatchObject({ decision: 'ruled-out' });
    // fs never lists what it ignores or what a sensitivity rule keeps from reads; nothing outside the chosen folder
    for (const path of ['work/docs/node_modules/pkg/readme.md', 'work/docs/.env', 'work/elsewhere.md']) expect(files.has(path)).toBe(false);
    const planItems = files.get('work/docs/plan.md')?.items ?? [];
    expect(planItems.length).toBeGreaterThan(0);
    const text = async (names: readonly string[]) => (await Promise.all(names.map(async (name) => (await running.services.store.table('context').get(name as never))?.decl.content ?? ''))).join('\n'); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- an item's qualified name from the ledger
    expect(await text(planItems)).toContain('Monday');

    // a file changed on disk is imported again; one deleted goes
    writeFileSync(join(work, 'docs', 'plan.md'), '# Plan\n\nThe launch moved to Thursday, with a bigger room.\n');
    await unlink(join(work, 'docs', 'notes.md'));
    await synced(id);
    files = await ledger(id);
    expect(await text(files.get('work/docs/plan.md')?.items ?? [])).toContain('Thursday');
    expect(files.get('work/docs/notes.md')?.goneAt).toBeDefined();
  }, 180_000);
});
