/**
 * The fs system's events over the SDK's link to a fake hub, with real files in a temp folder: each fires where it
 * happens with a payload of its declared type, the per-file events stay quiet until an admin turns them on, the changes
 * fs did not make are folded per root (each file once, its own writes left out), a commit a command makes is told, the
 * Files tab's comments are told, hosted systems' states and crashes are told, and a metric threshold tells once each way.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDefaultResourceRegistry } from '@aeye/resources/default';
import { eventDecl } from '@fnloom/sdk';
import { serve, type RunningSystem } from '@fnloom/sdk/server';
import { FakeHub } from '@fnloom/sdk/server/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { fs } from '../shared/index.ts';
import { fsEvents } from '../shared/events.ts';
import { AeyeDocuments } from './documents.ts';
import { fsEnv } from './env.ts';
import { FOLD_LIST_MAX, type FsEvents } from './events.ts';
import { CommentStore, commentMigrations } from './files-page/comments.ts';
import { createFsImpl } from './impl.ts';
import type { WatchFolder } from './index.ts';
import { DiskSnapshots, fsMigrations } from './snapshots.ts';
import { FakeChanges, FakeGit, NO_IGNORES, FakeOpener, FakeRestarter, FakeShell, configFor, tempFolder } from './testing.ts';

const settings = { ...fsEnv.parse(), FS_SAFE_COMMANDS: ['ls', 'git commit'], FS_COMMAND_TIMEOUT: 1_000 };

/** A watch the test drives: each listener by folder. */
function drivenWatch(): { watch: WatchFolder; fire: (folder: string, event: 'rename' | 'change', file: string) => void; watching: () => string[] } {
  const listeners = new Map<string, (event: 'rename' | 'change', file: string) => void>();
  return {
    watch: (folder, listener) => { listeners.set(folder, listener); return () => { listeners.delete(folder); }; },
    fire: (folder, event, file) => { listeners.get(folder)?.(event, file); },
    watching: () => [...listeners.keys()],
  };
}

/** Run git in a folder (the tests' repository). */
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

describe('fs events', () => {
  let tmp: Awaited<ReturnType<typeof tempFolder>>;
  let root: string;
  let hub: FakeHub;
  let running: RunningSystem<'fs'> | undefined;
  let events: FsEvents;
  let driven: ReturnType<typeof drivenWatch>;

  beforeEach(async () => {
    tmp = await tempFolder();
    root = join(tmp.path, 'root');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'a.txt'), 'alpha\n');
    driven = drivenWatch();
    // a command that commits when it says `git commit`, as a shell would
    const shell = new FakeShell((input) => {
      if (input.command.startsWith('git commit')) { git(input.cwd, 'add', '-A'); git(input.cwd, 'commit', '-q', '-m', 'Fix the cart total'); }
      return { exitCode: 0, stdout: 'ok\n', stderr: '', ended: 'exit' };
    });
    const server = createFsImpl({
      settings, shell,
      git: new FakeGit(new Map()),
      opener: new FakeOpener(),
      snapshots: new DiskSnapshots(join(tmp.path, 'snapshots')),
      comments: new CommentStore({ folder: join(tmp.path, 'photos') }),
      documents: new AeyeDocuments(createDefaultResourceRegistry()),
      restarter: new FakeRestarter(),
      watch: driven.watch,
      changes: new FakeChanges(),
      ignores: NO_IGNORES,
      now: () => Date.now(),
      baseEnv: process.env,
      // folded only when the test asks (`events.fold()`)
      eventsFold: 3_600_000,
    });
    events = server.events;
    hub = new FakeHub({ config: configFor(root) });
    running = await serve(fs, server.impl, { hub: 'ws://hub.test/link', state: join(tmp.path, 'state'), version: '0.0.0', store: { migrations: [...fsMigrations, ...commentMigrations] } }, hub.host());
    await running.ready();
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
    await tmp.cleanup();
  });

  const payloads = (name: string): unknown[] => hub.emitted(`fs/${name}`).map((emit) => emit.payload);

  it('declares every event with a valid sample, the per-file ones off until an admin turns them on', () => {
    for (const [name, def] of Object.entries(fsEvents)) { expect(eventDecl(name, def).name).toBe(name); }
    const off = Object.entries(fsEvents).filter(([, def]) => def.default === 'off').map(([name]) => name).sort();
    expect(off).toEqual(['command.finished', 'file.changed_outside', 'file.removed', 'file.written']);
  });

  it('tells nothing of files while the per-file events are off, and each write, edit and removal once on', async () => {
    await hub.run('fs/write', { path: 'b.txt', text: 'beta\n' });
    expect(payloads('file.written')).toEqual([]);
    await hub.setEventsOn({ 'file.written': true, 'file.removed': true });
    const run = hub.runInfo('fs/write');
    await hub.run('fs/write', { path: 'c.txt', text: 'gamma\n' }, { run });
    await hub.run('fs/edit', { path: 'c.txt', find: 'gamma', replace: 'delta' });
    await hub.run('fs/remove', { path: 'c.txt' });
    expect(payloads('file.written')).toEqual([
      { root: 'work', path: 'c.txt', size: 6, created: true, how: 'write', by: run.user.id },
      { root: 'work', path: 'c.txt', size: 6, created: false, how: 'edit', by: run.user.id },
    ]);
    expect(hub.emitted('fs/file.written')[0]?.run).toBe(run.id);
    expect(payloads('file.removed')).toEqual([{ root: 'work', path: 'c.txt', by: run.user.id }]);
  });

  it('folds the changes made outside fs per root, each file once, leaving out its own writes and ignored folders', async () => {
    await events.fold();
    expect(driven.watching()).toEqual([]);
    await hub.setEventsOn({ 'file.changed_outside': true, 'file.written': false });
    await events.fold();
    expect(driven.watching()).toHaveLength(1);

    await hub.run('fs/write', { path: 'mine.txt', text: 'mine\n' });
    await writeFile(join(root, 'theirs.txt'), 'x');
    driven.fire(driven.watching()[0] ?? root, 'change', 'mine.txt');
    driven.fire(driven.watching()[0] ?? root, 'rename', 'theirs.txt');
    driven.fire(driven.watching()[0] ?? root, 'change', 'theirs.txt');
    driven.fire(driven.watching()[0] ?? root, 'change', 'a.txt');
    driven.fire(driven.watching()[0] ?? root, 'rename', 'gone.txt');
    driven.fire(driven.watching()[0] ?? root, 'change', join('node_modules', 'x', 'index.js'));
    await events.fold();
    expect(payloads('file.changed_outside')).toEqual([{
      root: 'work', more: 0,
      changes: [{ path: 'theirs.txt', change: 'added' }, { path: 'a.txt', change: 'changed' }, { path: 'gone.txt', change: 'removed' }],
    }]);

    // a checkout of many files is one event, the rest counted
    for (let n = 0; n < FOLD_LIST_MAX + 20; n++) { driven.fire(driven.watching()[0] ?? root, 'change', `f${String(n)}.txt`); }
    await events.fold();
    expect(payloads('file.changed_outside').at(-1)).toMatchObject({ more: 20 });
    expect(z.object({ changes: z.array(z.unknown()) }).parse(payloads('file.changed_outside').at(-1)).changes).toHaveLength(FOLD_LIST_MAX);

    // nothing seen, nothing told; turned off, nothing watches
    await events.fold();
    expect(payloads('file.changed_outside')).toHaveLength(2);
    await hub.setEventsOn({ 'file.changed_outside': false });
    await events.fold();
    expect(driven.watching()).toEqual([]);
  });

  it('tells a commit a command made, and the command finishing once on', async () => {
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'First');
    await writeFile(join(root, 'a.txt'), 'changed\n');
    const run = hub.runInfo('fs/bash');
    const ran = await hub.run('fs/bash', { command: 'git commit -am "Fix the cart total"' }, { run });
    expect(ran).toMatchObject({ status: 'done' });
    expect(payloads('git.committed')).toEqual([expect.objectContaining({ root: 'work', message: 'Fix the cart total', files: 1, by: run.user.id })]);
    expect(payloads('command.finished')).toEqual([]);

    await hub.setEventsOn({ 'command.finished': true });
    await hub.run('fs/bash', { command: 'ls' }, { run: hub.runInfo('fs/bash') });
    expect(payloads('command.finished')).toEqual([expect.objectContaining({ root: 'work', command: 'ls', ended: 'exit', exit: 0, changedFiles: 0 })]);
    // a command that commits nothing tells no commit
    expect(payloads('git.committed')).toHaveLength(1);
    await rm(join(root, '.git'), { recursive: true, force: true });
  });

  it('tells comments added, replied to, resolved and deleted', async () => {
    const added = await hub.run('fs/comment_add', { path: 'work/a.txt', line: 1, body: 'This rounds twice.' });
    if (added.status !== 'done') { throw new Error(JSON.stringify(added)); }
    const id = z.object({ id: z.string() }).parse(added.result).id;
    await hub.run('fs/comment_reply', { id, body: 'Fixed.' });
    await hub.run('fs/comment_resolve', { id });
    await hub.run('fs/comment_resolve', { id });
    await hub.run('fs/comment_delete', { id });
    expect(payloads('comment.added')).toEqual([expect.objectContaining({ comment: id, root: 'work', line: 1, text: 'This rounds twice.', status: 'open' })]);
    expect(payloads('comment.replied')).toEqual([expect.objectContaining({ comment: id, text: 'Fixed.' })]);
    // resolving one already resolved tells nothing again
    expect(payloads('comment.resolved')).toEqual([expect.objectContaining({ comment: id, status: 'resolved' })]);
    expect(payloads('comment.deleted')).toEqual([expect.objectContaining({ comment: id })]);
  });

  it('tells hosted systems\' states and crashes, fs restarting, and a threshold once each way', async () => {
    events.hosted({ kind: 'state', system: 'random', instance: 'main', from: 'starting', to: 'connected' });
    events.hosted({ kind: 'crashed', system: 'random', instance: 'main', code: 1, output: 'x'.repeat(3_000), restartsLastHour: 1, gaveUp: false });
    await expect.poll(() => payloads('hosted.crashed').length).toBe(1);
    expect(payloads('hosted.state_changed')).toEqual([{ system: 'random', instance: 'main', from: 'starting', to: 'connected' }]);
    expect(z.object({ outputTail: z.string() }).parse(payloads('hosted.crashed')[0]).outputTail.length).toBeLessThanOrEqual(2_000);

    await hub.run('fs/restart', { reason: 'New settings.' });
    expect(payloads('fs.restarted')).toEqual([expect.objectContaining({ reason: 'New settings.' })]);

    events.thresholds([{ metric: 'memory', above: 90 }, { metric: 'drive.*', below: 100 }]);
    for (const value of [80, 95, 91, 87, 84, 92]) { events.sample('desk', new Map([['memory', value], ['drive.C:.free', 500]])); }
    events.sample('desk', new Map([['drive.C:.free', 50]]));
    await expect.poll(() => payloads('machine.threshold').length).toBe(4);
    expect(payloads('machine.threshold')).toEqual([
      { machine: 'desk', metric: 'memory', value: 95, threshold: 90, direction: 'above', state: 'crossed' },
      { machine: 'desk', metric: 'memory', value: 84, threshold: 90, direction: 'above', state: 'cleared' },
      { machine: 'desk', metric: 'memory', value: 92, threshold: 90, direction: 'above', state: 'crossed' },
      { machine: 'desk', metric: 'drive.C:.free', value: 50, threshold: 100, direction: 'below', state: 'crossed' },
    ]);
  });
});
