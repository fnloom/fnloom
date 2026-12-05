/**
 * The default updater's rolling workflow, on a fake launcher and fake hubs: the order of the handover (standby beside
 * the old hub, the gate, the switch, activate, the old hub's drain, retire, probation, finish on the new hub), and what
 * happens when it goes wrong at each point: a new version that doesn't start or isn't ready (the old one carries on,
 * the new one stopped), a new hub that stops answering during the drain (everyone goes back to the old one), and a
 * resumed installer that doesn't repeat what it already did.
 */
import { combinePath, type CheckFacts, type ReleaseManifest } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { UpdaterContext, memoryJournal, type ControlChannel, type UpdaterPlan } from './context.ts';
import { defaultWorkflow } from './workflow.ts';

const FACTS: CheckFacts = {
  hub: { version: '0.9.0', epoch: 1, steps: [], driver: 'sqlite', node: '24.0.0', platform: 'linux', arch: 'x64', launcher: true, deployment: 'machine', frontDoorProtocol: 1 },
  data: { tables: ['runs'], dbBytes: 100, freeBytes: 1e9 },
  systems: [], extensions: [], settings: [], activity: { runs: 0, systems: 0 },
};

function manifest(version: string): ReleaseManifest {
  return {
    format: 1, product: 'fnloom', version, channel: 'stable', date: '2026-12-05T00:00:00Z', keyId: 'test',
    notes: { title: `fnloom ${version}`, summary: '', items: [] },
    update: {
      fromAtLeast: '0.9.0', rolling: true, rollingWhy: null, frontendRefresh: 'soft', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 2, readsFrom: 1, minReader: 1 },
      destructive: [], actions: [], systems: { protocol: { min: 1, max: 2 }, sdk: '*', removedHubFns: [], renamedHubFns: {}, removedCapabilities: [], restarts: [] },
      frontDoor: { protocol: 1 }, updater: { kind: 'default', artifact: 'updater', controlProtocol: { min: 1 }, capabilities: [], steps: [], why: null },
      runtime: { nodeRange: '>=22' }, migrations: [], settings: { renamed: {}, removed: [] },
    },
    artifacts: [{ id: 'runtime-linux-x64', name: 'r.tar.gz', mirrors: [], size: 1000 }],
  };
}

type Call = { to: string; command: string; args: Record<string, unknown> };

/** A fake launcher with hub i1 running (old) and two fake hubs, recording every command. */
function fakes(answers: Record<string, (args: Record<string, unknown>, to: string) => unknown> = {}, plan: Partial<UpdaterPlan> = {}): ControlChannel & { calls: Call[] } {
  const m = manifest('0.10.0');
  const full: UpdaterPlan = {
    update: 'upd_1', from: '0.9.0', to: '0.10.0', combined: combinePath({ from: '0.9.0', to: '0.10.0', manifests: [m] }), artifacts: m.artifacts, dryRun: false,
    timeouts: { drainSoft: 3_600_000, drainHard: 7_200_000, start: 1000, ready: 1000, probation: 3 }, rolling: true, confirmed: false, blockOnWarn: false, ...plan,
  };
  const calls: Call[] = [];
  const defaults: Record<string, (args: Record<string, unknown>, to: string) => unknown> = {
    'plan.read': () => full,
    'facts.read': () => FACTS,
    'db.probe': (args) => ({ id: String(args['id']), ok: true, value: 0 }),
    'runtime.stage': () => ({ path: '/runtimes/0.10.0' }),
    'launcher.instances': () => [{ id: 'i1', role: 'active', version: '0.9.0' }],
    'instance.start': () => ({ ok: true, id: 'i2', boot: 'hub_new', port: 4999 }),
    'instance.ready': () => ({ ready: true }),
    'instance.health': () => ({ ok: true }),
    'drain.status': () => ({ settled: true, left: 0 }),
  };
  return {
    calls,
    call: (to, command, args) => {
      const plain = Object.fromEntries(Object.entries(args));
      calls.push({ to, command, args: plain });
      const answer = answers[command] ?? defaults[command];
      try {
        return Promise.resolve(answer === undefined ? null : answer(plain, to));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
}

/** The commands that change something, in order, with where they went. */
function changes(calls: readonly Call[]): string[] {
  const reads = new Set(['plan.read', 'facts.read', 'db.probe', 'progress.report', 'instance.health', 'drain.status', 'launcher.instances']);
  return calls.filter((call) => !reads.has(call.command)).map((call) => `${call.to} ${call.command}`);
}

async function run(channel: ControlChannel, journal = memoryJournal()) {
  const u = new UpdaterContext({ channel, journal, sleep: () => Promise.resolve() });
  await u.load();
  return { outcome: await defaultWorkflow(u, { every: 1 }), journal };
}

describe('the rolling workflow', () => {
  it('starts the new version beside the old one, switches, activates, drains the old one and retires it', async () => {
    const channel = fakes();
    const { outcome } = await run(channel);
    expect(outcome.state).toBe('done');
    expect(outcome.outcome).toContain('without stopping');
    expect(changes(channel.calls)).toEqual([
      'hub runtime.stage', 'hub backup.make', 'launcher instance.start', 'launcher instance.ready', 'launcher frontdoor.switch', 'launcher instance.activate',
      'launcher runtime.current', 'instance:i1 drain.start', 'launcher instance.stop', 'hub update.finish',
    ]);
    expect(channel.calls.find((call) => call.command === 'instance.start')?.args).toMatchObject({ mode: 'standby', version: '0.10.0', runtime: '/runtimes/0.10.0' });
    expect(channel.calls.find((call) => call.command === 'frontdoor.switch')?.args).toEqual({ to: 'i2' });
    expect(channel.calls.find((call) => call.command === 'drain.start')?.args).toMatchObject({ mode: 'handover', to: 'hub_new' });
    expect(channel.calls.find((call) => call.command === 'instance.stop')?.args).toEqual({ id: 'i1' });
  });

  it('leaves the old version as it was when the new one does not start', async () => {
    const channel = fakes({ 'instance.start': () => ({ ok: false, reason: 'It exited.' }) });
    const { outcome } = await run(channel);
    expect(outcome.state).toBe('failed');
    expect(outcome.outcome).toContain("you're still on 0.9.0");
    expect(changes(channel.calls)).not.toContain('launcher frontdoor.switch');
    expect(changes(channel.calls).at(-1)).toBe('hub update.finish');
  });

  it('stops the new version and leaves the old one when the gate does not pass', async () => {
    const channel = fakes({ 'instance.ready': () => ({ ready: false, reason: 'web build missing' }) });
    const { outcome } = await run(channel);
    expect(outcome.state).toBe('failed');
    expect(outcome.outcome).toContain('web build missing');
    expect(changes(channel.calls)).toContain('launcher instance.stop');
    expect(channel.calls.find((call) => call.command === 'instance.stop')?.args).toEqual({ id: 'i2' });
    expect(changes(channel.calls)).not.toContain('launcher frontdoor.switch');
  });

  it('sends everyone back to the old version when the new one stops answering during the drain', async () => {
    const channel = fakes({
      'drain.status': () => ({ settled: false, left: 2 }),
      'instance.health': (_args, to) => ({ ok: to !== 'instance:i2' }),
    });
    const { outcome } = await run(channel);
    expect(outcome.state).toBe('failed');
    expect(outcome.outcome).toContain('went back to 0.9.0');
    const done = changes(channel.calls);
    expect(done.slice(-4)).toEqual(['launcher frontdoor.back', 'launcher runtime.current', 'launcher instance.stop', 'instance:i1 update.finish']);
    expect(channel.calls.find((call) => call.command === 'update.finish')?.args).toMatchObject({ state: 'rolled-back' });
  });

  it('stops the old version at drainSoft with work left (it comes back on the new one) and still finishes', async () => {
    let now = 0;
    const channel = fakes({ 'drain.status': () => { now += 1_000_000; return { settled: false, left: 1 }; } });
    const u = new UpdaterContext({ channel, journal: memoryJournal(), sleep: () => Promise.resolve(), clock: () => { now += 1; return now; } });
    await u.load();
    const outcome = await defaultWorkflow(u, { every: 1 });
    expect(outcome.state).toBe('done');
    expect(changes(channel.calls)).toContain('launcher instance.stop');
  });

  it('resumes after the installer was killed mid-way without starting the new version twice', async () => {
    const journal = memoryJournal();
    // killed as it switched: nothing it sends after that arrives
    let dead = false;
    const first = fakes({ 'frontdoor.switch': () => { dead = true; throw new Error('killed'); } });
    const killed: ControlChannel = { call: (to, command, args, options) => (dead ? Promise.reject(new Error('killed')) : first.call(to, command, args, options)) };
    await run(killed, journal);
    const second = fakes();
    const { outcome } = await run(second, journal);
    expect(outcome.state).toBe('done');
    expect(changes(second.calls)).not.toContain('launcher instance.start');
  });

  it('only describes in a dry run', async () => {
    const channel = fakes({}, { dryRun: true });
    const { outcome } = await run(channel);
    expect(outcome.state).toBe('done');
    expect(outcome.outcome).toContain('dry run');
  });
});
