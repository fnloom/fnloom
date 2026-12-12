import type { CheckReport, UpdatesView } from '@fnloom/core';
import type { CliOutput } from '../command.ts';
import { describe, expect, it } from 'vitest';
import { printUpdates, reportExit } from './update.ts';

const lines: string[] = [];
const out: CliOutput = { line: (text: string) => { lines.push(text); }, warn: (text: string) => { lines.push(`! ${text}`); } };

describe('fnloom update', () => {
  it('prints the Updates page in words', () => {
    lines.length = 0;
    const view: UpdatesView = {
      version: '1.0.0', settings: { check: true, autoInstall: false, channel: 'stable', when: 'idle', quietHours: { start: '02:00', end: '05:00' }, dataChanges: 'ask' }, lastCheck: { at: 0, ok: false, error: 'offline' },
      available: { version: '1.1.0', versions: ['1.1.0'], steppingStones: [], rolling: false, rollingWhy: [], frontendRefresh: 'none', destructive: [{ id: 'd', what: 'Old notes go.', backupRequired: true }], actions: [], notes: [{ version: '1.1.0', notes: { title: 'Faster', summary: '', items: [] } }], warnings: [], extraCapabilities: [], customUpdater: false, foundAt: 0 },
      current: { id: 'u', from: '1.0.0', to: '1.1.0', path: [], state: 'asking', step: 'Waiting', rolling: false, by: 'me', startedAt: 0, dryRun: false, log: [] },
      install: { ok: false, why: 'Installing needs fnloom start.' },
      asks: [{ id: 'a', update: 'u', to: 'installer', title: 'Go?', why: '', type: { name: 'boolean' }, onTimeout: 'wait', status: 'open', createdAt: 0 }],
      actions: [], activity: [], history: [{ id: 'o', from: '0.9.0', to: '1.0.0', path: [], state: 'done', rolling: false, by: 'me', startedAt: 0, dryRun: false, log: [], outcome: 'Updated.' }],
    };
    printUpdates(view, out);
    expect(lines).toEqual([
      'fnloom 1.0.0 (stable)', "couldn't check: offline", 'available: 1.1.0 (Faster)', '  changes your data: Old notes go.', 'under way: 1.0.0 → 1.1.0: Waiting',
      '  waiting for an answer in Settings › Updates: Go?', '  0.9.0 → 1.0.0: done (Updated.)', 'Installing needs fnloom start.',
    ]);
    lines.length = 0;
    const available = view.available;
    if (available === undefined) throw new Error('no update in the fixture');
    const { current: _running, ...idle } = view;
    printUpdates({ ...idle, available: { ...available, destructive: [], extraCapabilities: ['db.read'], updaterWhy: 'It counts old notes.' }, asks: [], history: [], install: { ok: true }, rollback: { ok: false, version: '0.9.0', why: "Going back to 0.9.0 isn't possible here." } }, out);
    expect(lines.slice(2)).toEqual(['available: 1.1.0 (Faster)', '  its installer reads your data directly: It counts old notes. (install with --allow-data)', "Going back to 0.9.0 isn't possible here."]);
    lines.length = 0;
    const { available: _available, current: _current, ...rest } = view;
    printUpdates({ ...rest, lastCheck: { at: 0, ok: true }, asks: [], history: [], install: { ok: true } }, out);
    expect(lines).toEqual(['fnloom 1.0.0 (stable)', 'checked 1970-01-01T00:00:00.000Z', 'no update found']);
    lines.length = 0;
    printUpdates({ ...rest, lastCheck: { at: 0, ok: true, unavailable: [{ version: '0.9.0', why: 'its signature is missing from fnloom.com' }], held: "0.9.0 isn't available from fnloom.com right now, so this hub can't update past it yet." }, asks: [], history: [], install: { ok: true } }, out);
    expect(lines.slice(2, 4)).toEqual(['skipped 0.9.0: its signature is missing from fnloom.com', "0.9.0 isn't available from fnloom.com right now, so this hub can't update past it yet."]);
  });

  it('exits 1 when a system check blocks, 2 for warnings when strict', () => {
    const report = (verdict: CheckReport['verdict']): CheckReport => ({
      format: 1, checker: '1', from: '0', to: '1', path: [], at: '', took: 0, verdict, rolling: false, frontendRefresh: 'none', estimate: { downloadBytes: 0, migrationSeconds: 0, downtimeSeconds: 0 }, items: [],
    });
    expect(reportExit(report('block'), false)).toBe(1);
    expect(reportExit(report('warn'), false)).toBe(0);
    expect(reportExit(report('warn'), true)).toBe(2);
    expect(reportExit(report('pass'), true)).toBe(0);
  });
});
