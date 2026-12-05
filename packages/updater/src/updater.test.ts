import { combinePath, type CheckFacts, type ReleaseManifest } from '@fnloom/core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkSystem, evaluate, probes, runtimeArtifact } from './checker.ts';
import { UpdaterContext, memoryJournal, type ControlChannel, type UpdaterPlan } from './context.ts';
import { defaultUpdater } from './index.ts';
import { fileJournal, ipcChannel } from './runner.ts';
import { defaultWorkflow } from './workflow.ts';

/** A manifest for a version. */
export function manifest(version: string, update: Partial<ReleaseManifest['update']> = {}): ReleaseManifest {
  return {
    format: 1, product: 'fnloom', version, channel: 'stable', date: '2026-12-04T00:00:00Z', keyId: 'test',
    notes: { title: `fnloom ${version}`, summary: '', items: [] },
    update: {
      fromAtLeast: '0.9.0', rolling: true, rollingWhy: null, frontendRefresh: 'soft', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 2, readsFrom: 1, minReader: 1 },
      destructive: [], actions: [], systems: { protocol: { min: 1, max: 2 }, sdk: '*', removedHubFns: [], renamedHubFns: {}, removedCapabilities: [], restarts: [] },
      frontDoor: { protocol: 1 }, updater: { kind: 'default', artifact: 'updater', controlProtocol: { min: 1 }, capabilities: [], steps: [], why: null },
      runtime: { nodeRange: '>=22' }, migrations: [], settings: { renamed: {}, removed: [] }, ...update,
    },
    artifacts: [{ id: 'runtime-linux-x64', name: 'r.tar.gz', mirrors: [], size: 1000 }],
  };
}

const FACTS: CheckFacts = {
  hub: { version: '0.9.0', epoch: 1, steps: [], driver: 'sqlite', node: '24.0.0', platform: 'linux', arch: 'x64', launcher: true, deployment: 'machine' },
  data: { tables: ['runs'], dbBytes: 100, freeBytes: 1e9 },
  systems: [], extensions: [], settings: [], activity: { runs: 0, systems: 0 },
};

function target(update: Partial<ReleaseManifest['update']> = {}) {
  const m = manifest('0.10.0', update);
  return { combined: combinePath({ from: '0.9.0', to: '0.10.0', manifests: [m] }), artifacts: m.artifacts, checker: '0.10.0' };
}

describe('the checker', () => {
  it('passes a plain update and says it needs a short stop', () => {
    const report = evaluate(FACTS, [], target());
    expect(report.verdict).toBe('info');
    expect(report.items.map((i) => i.id)).toContain('frontdoor.stop');
    expect(report.estimate.downloadBytes).toBe(1000);
  });

  it('asks for the probes data changes name and shows their counts', () => {
    const t = target({ destructive: [{ id: 'notes-go', what: 'Old notes are removed', probe: 'notes.count', backupRequired: true }] });
    expect(probes(FACTS, t).map((p) => p.id)).toEqual(['tables.meta', 'notes.count']);
    const report = evaluate(FACTS, [{ id: 'notes.count', ok: true, value: 12 }, { id: 'tables.meta', ok: false, error: 'busy' }], t);
    expect(report.items.find((i) => i.id === 'destructive.notes-go')?.counts).toEqual({ 'notes.count': 12 });
    expect(report.items.find((i) => i.id === 'schema.meta')?.level).toBe('warn');
    expect(evaluate(FACTS, [{ id: 'notes.count', ok: true, value: 0 }], t).items.find((i) => i.id === 'destructive.notes-go')?.level).toBe('pass');
  });

  it('blocks old data, no runtime, no launcher, a small disk and an old app', () => {
    const facts: CheckFacts = { ...FACTS, hub: { ...FACTS.hub, epoch: 0, launcher: false, platform: 'aix', desktopShell: '0.1.0' }, data: { tables: [], dbBytes: 1e9, freeBytes: 10 } };
    const report = evaluate(facts, [], target({ schema: { epoch: 3, readsFrom: 2, minReader: 1 }, desktopShell: { min: '0.10.0' } }));
    expect(report.verdict).toBe('block');
    expect(report.items.filter((i) => i.level === 'block').map((i) => i.id).sort()).toEqual(['desktop.shell', 'disk.free', 'runtime.bundle', 'runtime.launcher', 'schema.reads-from']);
  });

  it('checks systems, extensions and settings', () => {
    const facts: CheckFacts = {
      ...FACTS,
      systems: [
        { name: 'mine', source: 'custom-path', protocol: 3, connected: true, calls: ['hub/gone', 'hub/old'], capabilities: ['x'], hub: '<0.10' },
        { name: 'fine', source: 'marketplace', protocols: { min: 1, max: 2 }, connected: true, calls: [], capabilities: [] },
        { name: 'far', source: 'paired-remote', protocol: 9, connected: false, calls: [], capabilities: [] },
      ],
      extensions: [{ name: 'ext', version: '1.0.0', hub: '<0.10' }, { name: 'ok', version: '1.0.0', hub: 'nonsense range' }],
      settings: ['FNLOOM_OLD', 'FNLOOM_GONE'],
    };
    const t = target({
      systems: { protocol: { min: 1, max: 2 }, sdk: '*', removedHubFns: ['hub/gone'], renamedHubFns: { 'hub/old': 'hub/new' }, removedCapabilities: ['x'], restarts: [] },
      settings: { renamed: { FNLOOM_OLD: 'FNLOOM_NEW' }, removed: ['FNLOOM_GONE'] },
    });
    const report = evaluate(facts, [], t);
    const level = (id: string): string | undefined => report.items.find((i) => i.id === id)?.level;
    expect(level('system.mine.protocol')).toBe('block');
    expect(level('system.far.protocol')).toBe('warn');
    expect(level('system.mine.removed-fns')).toBe('block');
    expect(level('system.mine.renamed-fns')).toBe('warn');
    expect(level('system.mine.capabilities')).toBe('block');
    expect(level('system.mine.hub')).toBe('warn');
    expect(level('system.fine')).toBe('pass');
    expect(level('extension.ext')).toBe('block');
    expect(level('extension.ok')).toBe('block');
    expect(level('settings.FNLOOM_OLD')).toBe('warn');
    expect(report.items.filter((i) => i.id === 'settings.FNLOOM_GONE')[0]?.level).toBe('block');
    const fine = facts.systems.find((system) => system.name === 'fine');
    expect(fine === undefined ? undefined : checkSystem(fine, t).verdict).toBe('pass');
  });

  it('blocks a path that needs a stepping stone and lists warnings', () => {
    const a = manifest('0.10.0', { fromAtLeast: '0.9.0' });
    const b = manifest('0.11.0', { fromAtLeast: '0.10.0', rolling: false, rollingWhy: 'The connection handler changes.' });
    const combined = combinePath({ from: '0.9.0', to: '0.11.0', manifests: [a, b] });
    const report = evaluate({ ...FACTS, activity: { runs: 2, systems: 0 } }, [], { combined, artifacts: b.artifacts, checker: '0.11.0' });
    expect(report.items.find((i) => i.id === 'path.stones')?.title).toBe('Update to 0.10.0 first');
    expect(report.items.find((i) => i.id === 'frontdoor.stop')?.detail).toBe('The connection handler changes.');
    expect(report.items.find((i) => i.id === 'activity.runs')).toBeDefined();
    expect(runtimeArtifact(b.artifacts, 'linux', 'x64')?.name).toBe('r.tar.gz');
  });
});

/** A fake hub and launcher on a channel, recording every command. */
function fakeChannel(answers: Record<string, (args: Record<string, unknown>) => unknown> = {}, plan: Partial<UpdaterPlan> = {}): ControlChannel & { calls: Array<{ to: string; command: string; key?: string | undefined; dryRun?: boolean | undefined }> } {
  const t = target();
  const full: UpdaterPlan = { update: 'upd_1', from: '0.9.0', to: '0.10.0', combined: t.combined, artifacts: t.artifacts, dryRun: false, timeouts: { drainSoft: 3_600_000, drainHard: 7_200_000, start: 1000, ready: 1000, probation: 1000 }, rolling: false, confirmed: false, blockOnWarn: false, ...plan };
  const calls: Array<{ to: string; command: string; key?: string | undefined; dryRun?: boolean | undefined }> = [];
  const defaults: Record<string, (args: Record<string, unknown>) => unknown> = {
    'plan.read': () => full,
    'facts.read': () => FACTS,
    'db.probe': (args) => ({ id: String(args['id']), ok: true, value: 0 }),
    'runtime.stage': () => ({ path: '/runtimes/0.10.0' }),
    'drain.status': () => ({ settled: true, left: 0 }),
    'instance.start': () => ({ ok: true }),
    'person.ask': () => ({ id: 'ask_1' }),
    'person.answer': () => ({ status: 'answered', answer: 'install' }),
  };
  return {
    calls,
    call: (to, command, args, options) => {
      calls.push({ to, command, key: options.key, dryRun: options.dryRun });
      const answer = answers[command] ?? defaults[command];
      try {
        return Promise.resolve(answer === undefined ? null : answer(Object.fromEntries(Object.entries(args))));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
}

async function run(channel: ControlChannel, journal = memoryJournal()) {
  const u = new UpdaterContext({ channel, journal, sleep: () => Promise.resolve() });
  await u.load();
  return { outcome: await defaultWorkflow(u, { every: 1 }), journal, u };
}

describe('the default workflow (brief stop)', () => {
  it('checks, stages, backs up, holds, drains, switches and finishes, each command keyed', async () => {
    const channel = fakeChannel();
    const { outcome } = await run(channel);
    expect(outcome.state).toBe('done');
    const commands = channel.calls.map((c) => c.command).filter((c) => !['progress.report', 'db.probe'].includes(c));
    expect(commands).toEqual(['plan.read', 'facts.read', 'runtime.stage', 'backup.make', 'intake.hold', 'drain.start', 'drain.status', 'instance.start', 'runtime.current', 'update.finish']);
    expect(channel.calls.find((c) => c.command === 'backup.make')?.key).toBe('upd_1:backup:1');
  });

  it('asks before an update that changes data, and stops when the person says not now', async () => {
    const t = target({ destructive: [{ id: 'x', what: 'Old notes go', backupRequired: true }] });
    const channel = fakeChannel({ 'person.answer': () => ({ status: 'answered', answer: 'cancel' }) }, { combined: t.combined });
    const { outcome } = await run(channel);
    expect(outcome.state).toBe('cancelled');
    expect(channel.calls.some((c) => c.command === 'backup.make')).toBe(false);
  });

  it('waits for an answer and treats a cancelled question as cancelled', async () => {
    const t = target({ destructive: [{ id: 'x', what: 'Old notes go', backupRequired: true }] });
    let polls = 0;
    const waiting = fakeChannel({ 'person.answer': () => (++polls < 3 ? { status: 'open' } : { status: 'answered', answer: 'install' }) }, { combined: t.combined });
    expect((await run(waiting)).outcome.state).toBe('done');
    expect(polls).toBe(3);
    const cancelled = fakeChannel({ 'person.answer': () => ({ status: 'cancelled' }) }, { combined: t.combined });
    expect((await run(cancelled)).outcome.state).toBe('cancelled');
  });

  it('asks nobody when the install was agreed to before it started', async () => {
    const t = target({ destructive: [{ id: 'x', what: 'Old notes go', backupRequired: true }] });
    const channel = fakeChannel({}, { combined: t.combined, confirmed: true });
    expect((await run(channel)).outcome.state).toBe('done');
    expect(channel.calls.some((c) => c.command === 'person.ask')).toBe(false);
  });

  it("treats a warning as a block when the organization's policy says so", async () => {
    const far = { ...FACTS, systems: [{ name: 'far', source: 'paired-remote' as const, protocol: 9, connected: false, calls: [], capabilities: [] }] };
    const warned = fakeChannel({ 'facts.read': () => far });
    expect((await run(warned)).outcome.state).toBe('done');
    const strict = fakeChannel({ 'facts.read': () => far }, { blockOnWarn: true });
    const { outcome } = await run(strict);
    expect(outcome.state).toBe('failed');
    expect(strict.calls.some((c) => c.command === 'runtime.stage')).toBe(false);
  });

  it('runs each hook at its point and leaves the later steps to the new version', async () => {
    const seen: string[] = [];
    const hook = (name: string) => (u: UpdaterContext): Promise<void> => { seen.push(`${name}:${String(u.done.length)}`); return Promise.resolve(); };
    const channel = fakeChannel();
    const u = new UpdaterContext({ channel, journal: memoryJournal(), sleep: () => Promise.resolve() });
    await u.load();
    const outcome = await defaultWorkflow(u, {
      every: 1,
      hooks: { beforeBackup: hook('beforeBackup'), beforeMigrate: hook('beforeMigrate'), afterDrain: hook('afterDrain'), beforeSwitch: hook('beforeSwitch'), afterMigrate: hook('afterMigrate'), afterSwitch: hook('afterSwitch'), later: ['notes.drop'] },
    });
    expect(outcome.state).toBe('done');
    // plan, stage | backup | hold, drain | switch, current
    expect(seen).toEqual(['beforeBackup:2', 'beforeMigrate:3', 'afterDrain:5', 'beforeSwitch:5', 'afterMigrate:7', 'afterSwitch:7']);
    const later = channel.calls.findIndex((c) => c.command === 'later.schedule');
    expect(later).toBeGreaterThan(channel.calls.findIndex((c) => c.command === 'runtime.current'));
    expect(later).toBeLessThan(channel.calls.findIndex((c) => c.command === 'update.finish'));
  });

  it("waits for an admin's yes when the organization backs up the database itself", async () => {
    const yes = fakeChannel({ 'backup.make': () => ({ made: false, confirm: 'ask_backup_1' }), 'person.answer': () => ({ status: 'answered', answer: true }) });
    expect((await run(yes)).outcome.state).toBe('done');
    const no = fakeChannel({ 'backup.make': () => ({ made: false, confirm: 'ask_backup_1' }), 'person.answer': () => ({ status: 'answered', answer: false }) });
    const { outcome } = await run(no);
    expect(outcome.state).toBe('cancelled');
    expect(no.calls.some((c) => c.command === 'intake.hold')).toBe(false);
  });

  it('waits for a container platform to start the new version instead of a launcher', async () => {
    let lists = 0;
    const channel = fakeChannel({
      'instance.start': () => ({ status: 'platform', request: { image: { tag: '0.10.0' } } }),
      'instances.list': () => (++lists < 3 ? [{ version: '0.9.0' }] : [{ version: '0.9.0' }, { version: '0.10.0' }]),
    });
    expect((await run(channel)).outcome.state).toBe('done');
    expect(lists).toBe(3);
  });

  it('ends a blocked update before anything changes', async () => {
    const channel = fakeChannel({ 'facts.read': () => ({ ...FACTS, hub: { ...FACTS.hub, launcher: false } }) });
    const { outcome } = await run(channel);
    expect(outcome.state).toBe('failed');
    expect(outcome.outcome).toContain('fnloom start');
    expect(channel.calls.some((c) => c.command === 'runtime.stage')).toBe(false);
  });

  it('resumes the old hub when something fails after the hold, and says so when the new one does not start', async () => {
    const drain = fakeChannel({ 'drain.status': () => { throw new Error('gone'); } });
    expect((await run(drain)).outcome.state).toBe('failed');
    expect(drain.calls.some((c) => c.command === 'intake.resume')).toBe(true);
    const start = fakeChannel({ 'instance.start': () => ({ ok: false, reason: 'it exited' }) });
    const result = await run(start);
    expect(result.outcome.outcome).toContain('back on 0.9.0: it exited');
  });

  it('says so when neither the new version nor the old one started', async () => {
    const channel = fakeChannel({ 'instance.start': () => ({ ok: false, reason: 'it exited', restored: false }) });
    const { outcome } = await run(channel);
    expect(outcome.state).toBe('failed');
    expect(outcome.outcome).toContain("0.9.0 didn't start again by itself either");
    expect(outcome.outcome).not.toContain('back on');
  });

  it('makes the new version current first after the switch, and a later failure is done with problems, not failed', async () => {
    const channel = fakeChannel();
    const u = new UpdaterContext({ channel, journal: memoryJournal(), sleep: () => Promise.resolve() });
    await u.load();
    const outcome = await defaultWorkflow(u, { every: 1, hooks: { afterSwitch: () => Promise.reject(new Error('the hook broke')) } });
    expect(outcome.state).toBe('done-with-problems');
    expect(outcome.outcome).toContain('0.10.0 is running');
    const commands = channel.calls.map((c) => c.command);
    expect(commands.indexOf('runtime.current')).toBeGreaterThan(commands.indexOf('instance.start'));
    expect(commands).not.toContain('intake.resume');
    expect(channel.calls.filter((c) => c.command === 'update.finish')).toHaveLength(1);
    // the hub is told the same
    const finish = fakeChannel({ 'update.finish': (args) => { if (args['state'] === 'done') throw new Error('the new hub is busy'); return null; } });
    expect((await run(finish)).outcome.state).toBe('done-with-problems');
    // making it current failed: it tries once more, then says what that means
    let current = 0;
    const stuck = fakeChannel({ 'runtime.current': () => { current += 1; throw new Error('disk full'); } });
    const ended = await run(stuck);
    expect(ended.outcome.state).toBe('done-with-problems');
    expect(ended.outcome.outcome).toContain("couldn't be made the version that starts next time");
    expect(current).toBe(2);
  });

  it('stops instead of guessing when an answer is not what a step needs', async () => {
    const staged = fakeChannel({ 'runtime.stage': () => ({}) });
    const result = await run(staged);
    expect(result.outcome.state).toBe('failed');
    expect(staged.calls.some((c) => c.command === 'instance.start')).toBe(false);
    const drain = fakeChannel({ 'drain.status': () => 'odd' });
    expect((await run(drain)).outcome.state).toBe('failed');
    expect(drain.calls.some((c) => c.command === 'instance.start')).toBe(false);
    const start = fakeChannel({ 'instance.start': () => ({ started: 'maybe' }) });
    expect((await run(start)).outcome.state).toBe('failed');
    expect(start.calls.some((c) => c.command === 'runtime.current')).toBe(false);
  });

  it('waits for the drain until it settles', async () => {
    let n = 0;
    const channel = fakeChannel({ 'drain.status': () => ({ settled: ++n > 2, left: 1 }) });
    expect((await run(channel)).outcome.state).toBe('done');
    expect(n).toBe(3);
  });

  it('skips steps a stopped updater already did, sending the same keys again for one it started', async () => {
    const journal = memoryJournal();
    const first = fakeChannel({ 'instance.start': () => { throw new Error('killed'); } });
    await run(first, journal);
    const second = fakeChannel();
    await run(second, journal);
    // done before: plan, stage, backup, hold, drain; switch only started
    expect(second.calls.map((c) => c.command)).not.toContain('backup.make');
    expect(second.calls.find((c) => c.command === 'instance.start')?.key).toBe('upd_1:switch:1');
  });

  it('runs a dry run with every change flagged and no question asked', async () => {
    const t = target({ destructive: [{ id: 'x', what: 'Old notes go', backupRequired: true }] });
    const channel = fakeChannel({}, { dryRun: true, combined: t.combined });
    const { outcome } = await run(channel);
    expect(outcome.outcome).toContain('dry run');
    expect(channel.calls.some((c) => c.command === 'person.ask')).toBe(false);
    expect(channel.calls.find((c) => c.command === 'backup.make')?.dryRun).toBe(true);
  });

  it('is what the default updater runs', async () => {
    const updater = defaultUpdater('0.10.0');
    const u = new UpdaterContext({ channel: fakeChannel(), journal: memoryJournal(), sleep: () => Promise.resolve() });
    await u.load();
    expect((await updater.run(u)).state).toBe('done');
    expect(() => new UpdaterContext({ channel: fakeChannel(), journal: memoryJournal() }).plan).toThrow('plan');
  });
});

describe('the runner', () => {
  it('keeps the journal in a file and tolerates a torn line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-journal-'));
    const journal = fileJournal(dir);
    expect((await journal.read()).size).toBe(0);
    await journal.write({ step: 'plan', state: 'done', result: { a: 1 }, at: 1 });
    const { appendFileSync } = await import('node:fs');
    appendFileSync(join(dir, 'journal.jsonl'), '{"step":"x"');
    expect((await journal.read()).get('plan')?.result).toEqual({ a: 1 });
  });

  it('sends commands over IPC with the token and matches the answers', async () => {
    const listeners: Array<(m: unknown) => void> = [];
    const sent: unknown[] = [];
    const proc = { send: (m: unknown) => { sent.push(m); return true; }, on: (_e: 'message', l: (m: unknown) => void) => { listeners.push(l); }, exit: (code: number): never => { throw new Error(String(code)); } };
    const channel = ipcChannel(proc, 'tok');
    const ok = channel.call('hub', 'facts.read', {}, { key: 'k' });
    const bad = channel.call('launcher', 'instance.stop', {}, {});
    expect(sent[0]).toMatchObject({ type: 'fnloom.control', id: 'c1', to: 'hub', token: 'tok', key: 'k' });
    for (const l of listeners) { l(null); l({ type: 'other' }); l({ type: 'fnloom.control.result', id: 'zz', ok: true }); }
    for (const l of listeners) { l({ type: 'fnloom.control.result', id: 'c1', ok: true, result: 5 }); l({ type: 'fnloom.control.result', id: 'c2', ok: false, error: { code: 'X', message: 'no' } }); }
    await expect(ok).resolves.toBe(5);
    await expect(bad).rejects.toThrow('no');
  });
});
