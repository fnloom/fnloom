/**
 * The old hub's handover drain, on fakes: it stops taking work and says it isn't ready; windows move once nothing is
 * being written here; a system's link moves only once it runs nothing here (a system this hub runs as a process is
 * stopped and released instead); waiting agent runs are handed to the new hub and announced; calling it off makes the
 * hub ready and taking work again; and Stop everything moves what can move and stops the rest.
 */
import { ActorId, RunId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { HubDrain, MOVING_CODE, type DrainDeps, type DrainLink } from './drain.ts';

/** What each fake saw. */
interface Seen {
  draining: boolean[]; intake: string[]; closedWindows: Array<{ code: number; reason: string }>; closedLinks: string[];
  stopped: string[]; released: string[]; handed: Array<{ run: string; to: string }>; announced: string[]; cancelled: string[];
}

/** A drain on fakes, and what each fake saw. */
function rig(start: { running?: Array<{ id: string; system: string; agent?: boolean }>; writing?: number; windows?: number; links?: string[]; supervised?: string[]; awaiting?: string[] } = {}) {
  const seen: Seen = {
    draining: [], intake: [], closedWindows: [], closedLinks: [], stopped: [], released: [], handed: [], announced: [], cancelled: [],
  };
  const state = {
    running: start.running ?? [], writing: start.writing ?? 0, windows: start.windows ?? 0, links: start.links ?? [], awaiting: new Set(start.awaiting ?? []), now: 1_000,
  };
  const deps: DrainDeps = {
    log: { info: () => undefined, warn: () => undefined },
    clock: () => state.now,
    front: {
      setDraining: (on) => { seen.draining.push(on); },
      closeBrowsers: (code, reason) => { const n = state.windows; seen.closedWindows.push({ code, reason }); state.windows = 0; return n; },
      browserCount: () => state.windows,
    },
    intake: { hold: () => { seen.intake.push('hold'); }, resume: () => { seen.intake.push('resume'); } },
    links: () => state.links.map((system): DrainLink => ({ system, instance: 'main', close: () => { seen.closedLinks.push(system); state.links = state.links.filter((one) => one !== system); } })),
    running: () => Promise.resolve(state.running.map((run) => ({ id: RunId.parse(run.id), system: run.system, fn: `${run.system}/work`, agent: run.agent === true }))),
    modelCalls: () => Promise.resolve(state.writing),
    jobs: () => 0,
    handover: {
      awaitingHere: () => [...state.awaiting].map((run) => RunId.parse(run)),
      handOver: (run, to) => { if (!state.awaiting.delete(run)) return Promise.resolve(false); seen.handed.push({ run, to }); return Promise.resolve(true); },
    },
    announce: (run) => { seen.announced.push(run); return Promise.resolve(); },
    supervised: {
      has: (system) => Promise.resolve((start.supervised ?? []).includes(system)),
      stop: (system) => { seen.stopped.push(system); state.links = state.links.filter((one) => one !== system); return Promise.resolve(); },
      release: (system) => { seen.released.push(system); return Promise.resolve(); },
    },
    cancelRun: (run) => { seen.cancelled.push(run); state.running = state.running.filter((one) => one.id !== run); return Promise.resolve(); },
    every: 60_000, streamWait: 30_000,
  };
  return { drain: new HubDrain(deps), seen, state };
}

const RUN = (n: number): string => `run_${String(n).padStart(26, '0')}`;

describe('the handover drain', () => {
  it('holds work, says it is not ready, hands waiting agent runs over and announces each', async () => {
    const { drain, seen } = rig({ awaiting: [RUN(1), RUN(2)] });
    drain.start({ update: 'upd_1', version: '2.0.0', refresh: 'soft', to: 'hub_new' });
    await drain.tick();
    expect(seen.draining).toEqual([true]);
    expect(seen.intake).toEqual(['hold']);
    expect(seen.handed).toEqual([{ run: RUN(1), to: 'hub_new' }, { run: RUN(2), to: 'hub_new' }]);
    expect(seen.announced).toEqual([RUN(1), RUN(2)]);
    expect((await drain.status()).moved.runs).toBe(2);
    drain.stop();
  });

  it('moves windows once no answer is being written here, with where they go', async () => {
    const { drain, seen, state } = rig({ writing: 1, windows: 3 });
    drain.start({ update: 'upd_1', version: '2.0.0', refresh: 'required' });
    await drain.tick();
    expect(seen.closedWindows).toEqual([]);
    expect((await drain.status()).items.map((item) => item.kind)).toEqual(['model-call', 'socket']);
    state.writing = 0;
    await drain.tick();
    expect(seen.closedWindows).toEqual([{ code: MOVING_CODE, reason: JSON.stringify({ to: '2.0.0', refresh: 'required' }) }]);
    expect((await drain.status()).settled).toBe(true);
    drain.stop();
  });

  it('moves windows anyway after a while, even while an answer is still being written', async () => {
    const { drain, seen, state } = rig({ writing: 1, windows: 1 });
    drain.start({ update: 'upd_1', version: '2.0.0', refresh: 'soft' });
    await drain.tick();
    expect(seen.closedWindows).toEqual([]);
    state.now += 30_000;
    await drain.tick();
    expect(seen.closedWindows).toHaveLength(1);
    drain.stop();
  });

  it('moves a system\'s link only once it runs nothing here, and stops and releases one this hub runs', async () => {
    const { drain, seen, state } = rig({ running: [{ id: RUN(3), system: 'shop' }], links: ['shop', 'notes', 'photos'], supervised: ['photos'] });
    drain.start({ update: 'upd_1', version: '2.0.0', refresh: 'none' });
    await drain.tick();
    expect(seen.closedLinks).toEqual(['notes']);
    expect(seen.stopped).toEqual(['photos']);
    expect(seen.released).toEqual(['photos']);
    const status = await drain.status();
    expect(status.settled).toBe(false);
    expect(status.items.find((item) => item.kind === 'system')).toMatchObject({ id: 'shop@main', movable: false });
    state.running = [];
    await drain.tick();
    expect(seen.closedLinks).toEqual(['notes', 'shop']);
    expect((await drain.status()).settled).toBe(true);
    drain.stop();
  });

  it('is called off: ready and taking work again', async () => {
    const { drain, seen } = rig();
    drain.start({ update: 'upd_1', version: '2.0.0', refresh: 'soft' });
    drain.cancel();
    expect(drain.draining).toBe(false);
    expect(seen.draining).toEqual([true, false]);
    expect(seen.intake).toEqual(['hold', 'resume']);
  });

  it('stops everything: moves what can move and stops the rest', async () => {
    const { drain, seen } = rig({ awaiting: [RUN(4)], running: [{ id: RUN(5), system: 'hub' }] });
    drain.start({ update: 'upd_1', version: '2.0.0', refresh: 'soft', to: 'hub_new' });
    const done = await drain.finish(ActorId.parse('act_person'));
    expect(done.stopped).toBe(1);
    expect(seen.cancelled).toEqual([RUN(5)]);
    expect(seen.handed.map((one) => one.run)).toEqual([RUN(4)]);
    drain.stop();
  });
});
