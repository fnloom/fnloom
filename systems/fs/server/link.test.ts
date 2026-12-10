/**
 * The fs system end to end over the SDK's real link runtime: `serve` connects to an in-memory hub (`FakeHub`), sends
 * the manifest, gets its config, and every call below crosses the link as JSON and is checked against the contract on
 * both sides. Only the shell, git and file manager are fakes; files are real, in a temp folder.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createDefaultResourceRegistry } from '@aeye/resources/default';
import { SystemPackageManifest, mintId, type Json, type OutcomeWire } from '@fnloom/core';
import { contentHash, packageProblems, serve, type RunningSystem } from '@fnloom/sdk/server';
import { FakeHub, TEST_USER } from '@fnloom/sdk/server/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fs } from '../shared/index.ts';
import { AeyeDocuments } from './documents.ts';
import { fsEnv } from './env.ts';
import { createFsImpl } from './impl.ts';
import { fileUri } from './paths.ts';
import { DiskSnapshots, LEGACY_INDEX, StoreSnapshotIndex, fsMigrations } from './snapshots.ts';
import { FakeChanges, FakeGit, NO_IGNORES, FakeOpener, FakeRestarter, FakeShell, configFor, tempFolder } from './testing.ts';

const settings = { ...fsEnv.parse(), FS_SAFE_COMMANDS: ['ls'], FS_COMMAND_TIMEOUT: 1_000, FS_TRANSFER_MAX: 1_000 };

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

describe('fs over the link', () => {
  let tmp: Awaited<ReturnType<typeof tempFolder>>;
  let root: string;
  let hub: FakeHub;
  let shell: FakeShell;
  let running: RunningSystem<'fs'> | undefined;
  let snapshotIndex: StoreSnapshotIndex;
  /** A copy an older fs kept, listed in its `index.json`. */
  const OLD = { text: 'kept before', hash: contentHash(new TextEncoder().encode('kept before')) };

  beforeEach(async () => {
    tmp = await tempFolder();
    root = `${tmp.path}/root`;
    await mkdir(`${root}/src`, { recursive: true });
    await writeFile(`${root}/a.txt`, 'alpha\nbeta\n');
    // an older fs's snapshots: a copy and its JSON index, which come into the store as fs starts
    const snapshotFolder = `${tmp.path}/state/snapshots`;
    await mkdir(snapshotFolder, { recursive: true });
    await writeFile(`${snapshotFolder}/${OLD.hash}`, OLD.text);
    await writeFile(`${snapshotFolder}/${LEGACY_INDEX}`, JSON.stringify([{ hash: OLD.hash, path: `${root}/old.txt`, size: 11, at: 5 }]));
    snapshotIndex = new StoreSnapshotIndex({ folder: snapshotFolder });
    shell = new FakeShell((input) => ({ exitCode: 0, stdout: `ran ${input.command} in ${input.cwd}\n`, stderr: '', ended: 'exit' }));
    const server = createFsImpl({
      settings, shell,
      git: new FakeGit(new Map([[root, { branch: 'main', tracking: undefined, changes: ['M a.txt'] }]])),
      opener: new FakeOpener(),
      snapshots: new DiskSnapshots(snapshotFolder, undefined, Date.now, snapshotIndex),
      snapshotIndex,
      documents: new AeyeDocuments(createDefaultResourceRegistry()),
      restarter: new FakeRestarter(),
      watch: () => () => undefined,
      changes: new FakeChanges(),
      ignores: NO_IGNORES,
      now: () => 0,
      baseEnv: process.env,
    });
    hub = new FakeHub({ config: configFor(root) });
    running = await serve(fs, server.impl, { hub: 'ws://hub.test/link', state: `${tmp.path}/state`, version: '0.0.0', store: { migrations: fsMigrations } }, hub.host());
    await running.ready();
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
    await tmp.cleanup();
  });

  it('sends a manifest with every fn, the Entry type, the mention and the git hook', () => {
    const manifest = hub.manifests[0];
    expect(manifest?.name).toBe('fs');
    const text = JSON.stringify(manifest);
    for (const name of ['read', 'write', 'edit', 'list', 'glob', 'grep', 'cd', 'bash', 'remove', 'restart', 'explore', 'Entry', 'files', 'git', 'tree', 'guide']) {
      expect(text).toContain(`"${name}"`);
    }
  });

  it('reads, writes with a diff attachment, and undoes the write', async () => {
    expect(done(await hub.run('fs/read', { path: 'a.txt' }))).toEqual({ text: 'alpha\nbeta', lines: 2, truncated: false });
    const run = hub.runInfo('fs/write');
    const written = await hub.run('fs/write', { path: 'a.txt', text: 'gamma\n' }, { run });
    expect(done(written)).toEqual({ created: false });
    expect(hub.attachments.at(-1)).toMatchObject({ run: run.id, item: { attachment: 'fs/diff', title: 'Wrote a.txt', data: { before: 'alpha\nbeta\n', after: 'gamma\n' } } });
    expect(await readFile(`${root}/a.txt`, 'utf8')).toBe('gamma\n');
    const payload = written.status === 'done' ? written.undo : undefined;
    expect(payload).toMatchObject({ path: `${root}/a.txt`, previous: { mime: 'text/plain; charset=utf-8' } });
    const undone = await hub.peer().call('undo', { run, fn: 'write', kind: 'native', payload: payload ?? null });
    expect(undone.status).toBe('undone');
    expect(await readFile(`${root}/a.txt`, 'utf8')).toBe('alpha\nbeta\n');
  });

  it('saves a resource\'s bytes as a file, keeping what it replaces for undo, and refuses what isn\'t a resource uri', async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff]);
    const ref = hub.put(pdf, 'application/pdf');
    hub.onResource = (read) => Promise.resolve({ stat: { uri: read.uri, name: 'plan.pdf', type: 'file', mime: 'application/pdf', version: 'v1' }, bytes: ref });
    const created = await hub.run('fs/save_resource', { uri: 'hub://resources/private/act_1/artifacts/rec_1/plan.pdf', path: 'docs/plan.pdf' });
    expect(done(created)).toEqual({ created: true, size: 7 });
    expect(new Uint8Array(await readFile(`${root}/docs/plan.pdf`))).toEqual(pdf);
    const run = hub.runInfo('fs/save_resource');
    const replaced = await hub.run('fs/save_resource', { uri: 'hub://resources/x.pdf', path: 'a.txt' }, { run });
    expect(done(replaced)).toEqual({ created: false, size: 7 });
    const payload = replaced.status === 'done' ? replaced.undo : undefined;
    const undone = await hub.peer().call('undo', { run, fn: 'save_resource', kind: 'native', payload: payload ?? null });
    expect(undone.status).toBe('undone');
    expect(await readFile(`${root}/a.txt`, 'utf8')).toBe('alpha\nbeta\n');
    expect(await hub.run('fs/save_resource', { uri: 'not a uri', path: 'b.pdf' })).toMatchObject({ status: 'invalid-input' });
    // create only: the file that is there stays
    const kept = await hub.run('fs/save_resource', { uri: 'hub://resources/x.pdf', path: 'a.txt', replace: false });
    expect(kept).toMatchObject({ status: 'invalid-input' });
    expect(JSON.stringify(kept)).toContain('already exists');
    expect(await readFile(`${root}/a.txt`, 'utf8')).toBe('alpha\nbeta\n');
    expect(done(await hub.run('fs/save_resource', { uri: 'hub://resources/x.pdf', path: 'docs/new.pdf', replace: false }))).toEqual({ created: true, size: 7 });
  });

  it('sends a file to the person as a download, giving the model only its name, type and size', async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0xff]);
    await mkdir(`${root}/dist`, { recursive: true });
    await writeFile(`${root}/dist/report.pdf`, pdf);
    const run = hub.runInfo('fs/send_file');
    const sent = await hub.run('fs/send_file', { path: 'dist/report.pdf', name: 'Q4 report.pdf' }, { run });
    expect(done(sent)).toEqual({ name: 'Q4 report.pdf', mime: 'application/pdf', size: pdf.byteLength });
    // nothing of the file's contents in what the model reads
    expect(JSON.stringify(done(sent))).not.toContain('PDF-1.7');
    const attached = hub.attachments.at(-1);
    expect(attached).toMatchObject({ run: run.id, item: { link: { title: 'Q4 report.pdf', file: { mime: 'application/pdf', size: pdf.byteLength } } } });
    const item = attached?.item;
    const ref = item !== undefined && 'link' in item && 'file' in item.link ? item.link.file : undefined;
    // the bytes are in the hub, for the person's download
    expect(hub.content.get(ref?.hash ?? '')).toEqual(pdf);
    expect((await hub.run('fs/send_file', { path: '../outside.txt' })).status).not.toBe('done');
  });

  it('refuses to send or save a file over FS_TRANSFER_MAX, before reading it whole', async () => {
    await writeFile(`${root}/big.bin`, new Uint8Array(2_000));
    const sent = await hub.run('fs/send_file', { path: 'big.bin' });
    expect(sent).toMatchObject({ status: 'invalid-input' });
    expect(JSON.stringify(sent)).toContain('FS_TRANSFER_MAX');
    const big = hub.put(new Uint8Array(2_000), 'application/octet-stream');
    hub.onResource = (read) => Promise.resolve({ stat: { uri: read.uri, name: 'big.bin', type: 'file', mime: 'application/octet-stream', version: 'v1', size: 2_000 }, bytes: big });
    expect(await hub.run('fs/save_resource', { uri: 'hub://resources/uploads/2026-12-09/big.bin', path: 'copy.bin' })).toMatchObject({ status: 'invalid-input' });
    expect(existsSync(`${root}/copy.bin`)).toBe(false);
  });

  it('lists its store\'s drivers in system.json', async () => {
    const manifest = SystemPackageManifest.parse(JSON.parse(await readFile(new URL('../system.json', import.meta.url), 'utf8')));
    expect(packageProblems(fs, manifest)).toEqual([]);
  });

  it('keeps its undo snapshots\' index in its store, the older index.json brought in and renamed', async () => {
    expect(hub.storeStatuses.at(-1)).toMatchObject({ state: 'ready' });
    expect(existsSync(`${tmp.path}/state/snapshots/${LEGACY_INDEX}`)).toBe(false);
    expect(existsSync(`${tmp.path}/state/snapshots/${LEGACY_INDEX}.imported`)).toBe(true);
    await hub.run('fs/write', { path: 'a.txt', text: 'delta\n' });
    expect((await snapshotIndex.list()).map((entry) => entry.path)).toEqual([`${root}/old.txt`, `${root}/a.txt`]);
  });

  it('fails a path outside the roots as the caller\'s problem, with its code', async () => {
    const outcome = await hub.run('fs/read', { path: `${tmp.path}/state/x` });
    expect(outcome).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'outside' } });
  });

  it('keeps cd in session state and runs bash there, asking the hub to confirm unsafe commands', async () => {
    const run = hub.runInfo('fs/cd');
    expect(done(await hub.run('fs/cd', { path: 'src' }, { run }))).toEqual({ cwd: `${root}/src` });
    expect(hub.state.get(`run:${run.id}`)?.values).toEqual({ cwd: `${root}/src` });

    hub.onHandle = () => Promise.resolve({ ok: true, value: true });
    const bash = await hub.run('fs/bash', { command: 'npm run build' }, { run: { ...hub.runInfo('fs/bash'), session: run.session }, handlers: ['confirm'] });
    expect(bash.status).toBe('done');
    expect(hub.handled.at(-1)).toMatchObject({ handler: 'confirm', args: { command: 'npm run build' } });
    expect(shell.calls.at(-1)?.command).toBe('npm run build');
  });

  it('serves the roots as resources and answers mentions and the git hook', async () => {
    const peer = hub.peer();
    expect((await peer.call('roots', undefined)).map((r) => r.name)).toEqual(['work']);
    const read = await peer.call('read', { uri: fileUri(`${root}/a.txt`), want: ['text'] });
    expect(read.text).toEqual({ inline: 'alpha\nbeta\n' });
    const time = { now: 0, timeZone: 'UTC', local: '1970-01-01T00:00:00Z' };
    const asker = { session: 'ses_1' as never, actor: TEST_USER.id, user: TEST_USER, time }; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a test session id
    const options = await peer.call('mentions', { ...asker, provider: 'files', query: 'a.t', request: mintId('mentionRequest') });
    expect(options[0]).toMatchObject({ label: 'a.txt', target: { root: 'work', path: 'a.txt' } });
    const blocks = await peer.call('hook', { hook: 'git', message: { session: asker.session, turn: 'trn_1', text: 'hi', user: TEST_USER, time } });
    expect(JSON.stringify(blocks)).toContain('branch main');
  });

  it('serves a root that is never indexed live, for the file explorer: listed and read on request, nothing reported or kept', async () => {
    await hub.configure(configFor(root, { index: 'none' }));
    const peer = hub.peer();
    const roots = await peer.call('roots', undefined);
    expect(roots).toMatchObject([{ name: 'work', index: 'none' }]);
    const uri = roots[0]?.uri;
    if (uri === undefined) { throw new Error('no root'); }
    const listed = await peer.call('list', { uri });
    expect(listed.items.map((item) => item.name).sort()).toEqual(['a.txt', 'src']);
    const file = listed.items.find((item) => item.name === 'a.txt');
    if (file === undefined) { throw new Error('no a.txt'); }
    const read = await peer.call('read', { uri: file.uri, want: ['text'] });
    expect(JSON.stringify(read)).toContain('alpha');
    expect(hub.changes).toEqual([]);
  });

  it('brings every file fn with its guide, and gives each fn instructions, examples and what it does to data', () => {
    const manifest = hub.manifests[0];
    expect(manifest?.context.find((item) => item.name === 'guide')?.fns.sort()).toEqual(['fs/bash', 'fs/cd', 'fs/edit', 'fs/glob', 'fs/grep', 'fs/list', 'fs/read', 'fs/remove', 'fs/write']);
    for (const decl of manifest?.fns ?? []) {
      expect(decl.instructions, decl.name).toBeTruthy();
      expect(decl.examples?.length ?? 0, decl.name).toBeGreaterThan(0);
    }
    expect(manifest?.fns.find((item) => item.name === 'read')?.effects).toEqual({ mode: 'read', free: true });
    expect(manifest?.fns.find((item) => item.name === 'remove')?.effects).toEqual({ mode: 'delete', free: true });
  });
});
