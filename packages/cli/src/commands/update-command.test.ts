/**
 * `fnloom update` against a fake hub: status, check, install (with and without an update found, dry run and
 * `--allow-data`), rollback and restore (with and without a copy to put back), each closing the hub after.
 */
import type { UpdatesView } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { runCli } from '../cli.ts';
import { FakeHub, testIo } from '../testing.ts';

const settings: UpdatesView['settings'] = { check: true, autoInstall: false, channel: 'stable', when: 'idle', quietHours: { start: '02:00', end: '05:00' }, dataChanges: 'ask' };
const available: NonNullable<UpdatesView['available']> = {
  version: '1.1.0', versions: ['1.1.0'], steppingStones: [], rolling: false, rollingWhy: [], frontendRefresh: 'none', destructive: [], actions: [],
  notes: [{ version: '1.1.0', notes: { title: 'Faster', summary: '', items: [] } }], warnings: [], extraCapabilities: ['db.write'], customUpdater: true, foundAt: 0,
};
/** An Updates page: nothing found unless given. */
const view = (extra: Partial<UpdatesView> = {}): UpdatesView => ({
  version: '1.0.0', settings, lastCheck: { at: 0, ok: true }, install: { ok: true }, asks: [], actions: [], activity: [], history: [], ...extra,
});
const running: NonNullable<UpdatesView['current']> = { id: 'u', from: '1.0.0', to: '1.1.0', path: [], state: 'downloading', rolling: false, by: 'me', startedAt: 0, dryRun: false, log: [] };

describe('fnloom update', () => {
  it('shows the status by default and checks when asked', async () => {
    const hub = new FakeHub({ updates: () => view(), checkUpdates: () => view({ available }) });
    const io = testIo({ hub });
    expect(await runCli(['update'], io)).toBe(0);
    expect(io.lines).toEqual(['fnloom 1.0.0 (stable)', 'checked 1970-01-01T00:00:00.000Z', 'no update found']);
    io.lines.length = 0;
    expect(await runCli(['update', 'check'], io)).toBe(0);
    expect(io.lines.slice(2)).toEqual(['available: 1.1.0 (Faster)', '  its installer changes your data directly (install with --allow-data)']);
    expect(hub.called).toEqual(['updates', 'checkUpdates']);
    expect(hub.closed).toBe(2);
  });

  it('refuses to install with no update found', async () => {
    const hub = new FakeHub({ updates: () => view() });
    const io = testIo({ hub });
    expect(await runCli(['update', 'install'], io)).toBe(1);
    expect(io.warnings).toEqual(['there is no update to install; run fnloom update check']);
    expect(hub.called).toEqual(['updates']);
    expect(hub.closed).toBe(1);
  });

  it('installs the update found, passing --allow-data and --dry-run on', async () => {
    const asked: unknown[] = [];
    const hub = new FakeHub({
      updates: () => view({ available }),
      installUpdate: (body) => { asked.push(body); return view({ available, current: { ...running, dryRun: body.dryRun ?? false } }); },
    });
    const io = testIo({ hub });
    expect(await runCli(['update', 'install', '--allow-data'], io)).toBe(0);
    expect(io.lines[0]).toBe('installing 1.1.0: follow it in Settings › Updates');
    expect(io.lines).toContain('under way: 1.0.0 → 1.1.0: downloading');
    io.lines.length = 0;
    expect(await runCli(['update', 'install', '--dry-run'], io)).toBe(0);
    expect(io.lines[0]).toBe('dry run started: nothing is changed');
    expect(asked).toEqual([{ version: '1.1.0', allowData: true, dryRun: false }, { version: '1.1.0', allowData: false, dryRun: true }]);
  });

  it('rolls back', async () => {
    const hub = new FakeHub({ updates: () => view(), rollbackUpdate: () => view({ version: '0.9.0' }) });
    const io = testIo({ hub });
    expect(await runCli(['update', 'rollback'], io)).toBe(0);
    expect(io.lines[0]).toBe('fnloom 0.9.0 (stable)');
    expect(hub.called).toEqual(['updates', 'rollbackUpdate']);
  });

  it('puts back the copy made before an update, saying what made since is kept aside', async () => {
    const restore = { backup: 'b', version: '0.9.0', madeAt: 0, lost: { chats: 2, files: 1 } };
    const hub = new FakeHub({ updates: () => view({ restore }), restoreUpdateBackup: () => view({ version: '0.9.0' }) });
    const io = testIo({ hub });
    expect(await runCli(['update', 'restore'], io)).toBe(0);
    expect(io.lines[0]).toBe('putting back the copy from 1970-01-01T00:00:00.000Z (made since, kept aside: 2 chats, 1 files)');
    expect(io.lines[1]).toBe('fnloom 0.9.0 (stable)');
    expect(hub.called).toEqual(['updates', 'restoreUpdateBackup']);

    const plain = new FakeHub({ updates: () => view({ restore: { ...restore, lost: {} } }), restoreUpdateBackup: () => view() });
    const plainIo = testIo({ hub: plain });
    expect(await runCli(['update', 'restore'], plainIo)).toBe(0);
    expect(plainIo.lines[0]).toBe('putting back the copy from 1970-01-01T00:00:00.000Z');
    // the status names the copy while there is one
    plainIo.lines.length = 0;
    expect(await runCli(['update'], plainIo)).toBe(0);
    expect(plainIo.lines.at(-1)).toBe('fnloom update restore puts back the copy from 1970-01-01T00:00:00.000Z and goes back to 0.9.0');
  });

  it('refuses to restore with no copy, and shows an automatic install waiting', async () => {
    const hub = new FakeHub({ updates: () => view({ auto: { waiting: 'after quiet hours' } }) });
    const io = testIo({ hub });
    expect(await runCli(['update', 'restore'], io)).toBe(1);
    expect(io.warnings).toEqual(['there is no copy to put back here']);
    expect(await runCli(['update'], io)).toBe(0);
    expect(io.lines.at(-1)).toBe('installing automatically: after quiet hours');
  });

  it('rejects an unknown action', async () => {
    const io = testIo({ hub: new FakeHub({}) });
    expect(await runCli(['update', 'sideways'], io)).not.toBe(0);
  });
});
