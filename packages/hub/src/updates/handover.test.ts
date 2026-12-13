/**
 * The handover's systems: a system the old hub released is started here once, and one whose start fails keeps the old
 * hub's word and is tried again (never lost between the two hubs).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { InstanceName, mintId, SystemName, type RunId } from '@fnloom/core';
import type { HubPubSub } from '../store/index.ts';
import { memoryLog } from '../testing.ts';
import { HANDOVER_KIND, Handover } from './handover.ts';

const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

/** A handover beside another hub, with a key/value store and a supervisor whose first start of `shop` fails. */
function rig(failures: number, slow = 0) {
  const kv = new Map<string, string>();
  const started: string[] = [];
  let left = failures;
  const others: string[] = ['boot_old'];
  const handover = new Handover({
    boot: 'boot_new', log: memoryLog().log, pubsub: undefined, execution: undefined, every: 20,
    kv: { get: (key) => Promise.resolve(kv.get(key)), set: (key, value) => { kv.set(key, value); return Promise.resolve(); }, delete: (key) => { kv.delete(key); return Promise.resolve(); } },
    supervisor: {
      list: () => Promise.resolve([{ name: SystemName.parse('shop'), instance: InstanceName.parse('default'), autoStart: true, status: 'stopped' }]),
      start: (name) => {
        if (left > 0) { left -= 1; return Promise.reject(new Error('port in use')); }
        started.push(name);
        return new Promise<void>((resolve) => { setTimeout(resolve, slow); });
      },
      stop: () => Promise.resolve(),
    },
    others: () => Promise.resolve(others),
  });
  stops.push(() => { handover.stop(); });
  return { handover, kv, started, others };
}

const settle = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

describe('the systems in a handover', () => {
  it('starts a released system once, and takes the released word off only after it started', async () => {
    const { handover, kv, started } = rig(0);
    await handover.release('shop', 'default');
    await handover.startSystems();
    await settle(100);
    expect(started).toEqual(['shop']);
    expect(kv.size).toBe(0);
  });

  it('keeps the released word when a start fails, and tries again until it starts', async () => {
    const { handover, kv, started } = rig(2);
    await handover.release('shop', 'default');
    await handover.startSystems();
    await settle(30);
    // the first try failed: the word is still there and nothing is marked started
    expect(started).toEqual([]);
    expect(kv.size).toBe(1);
    await settle(200);
    expect(started).toEqual(['shop']);
    expect(kv.size).toBe(0);
  });

  it('alone, a start that fails is tried again too (not given up on)', async () => {
    const { handover, started, others } = rig(1);
    others.splice(0);
    await handover.startSystems();
    await settle(200);
    expect(started).toEqual(['shop']);
  });

  it('never starts a system twice while its start is still under way', async () => {
    const { handover, started } = rig(0, 150);
    await handover.startSystems();
    // released once the rounds are going: a start takes longer than a round
    await handover.release('shop', 'default');
    await settle(400);
    expect(started).toEqual(['shop']);
  });

  it('leaves a system that keeps failing stopped after a few tries', async () => {
    const { handover, started, others } = rig(100);
    others.splice(0);
    await handover.startSystems();
    await settle(400);
    expect(started).toEqual([]);
  });
});

/** A handover on a stand-in pub/sub channel with a stand-in execution, so the word between hubs can be followed. */
function wired(options: { adopt?: (run: RunId) => Promise<boolean>; takeOver?: () => Promise<void>; status?: string } = {}) {
  const listeners: Array<(message: unknown) => void> = [];
  const published: string[] = [];
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the handover only subscribes and publishes
  const pubsub = {
    subscribe: (listener: (message: unknown) => void) => { listeners.push(listener); return () => { listeners.splice(listeners.indexOf(listener), 1); }; },
    publish: (message: string) => { published.push(message); for (const listener of listeners) listener(message); },
  } as unknown as HubPubSub;
  const adopted: string[] = [];
  let takeOvers = 0;
  const stopped: string[] = [];
  const { log, records } = memoryLog();
  const handover = new Handover({
    boot: 'boot_new', log, pubsub, every: 20,
    execution: {
      awaitingHere: () => [], handOver: () => Promise.resolve(false),
      adopt: options.adopt ?? ((run) => { adopted.push(run); return Promise.resolve(true); }),
      takeOver: options.takeOver ?? (() => { takeOvers += 1; return Promise.resolve(); }),
    },
    kv: { get: () => Promise.resolve(undefined), set: () => Promise.resolve(), delete: () => Promise.resolve() },
    supervisor: {
      list: () => Promise.resolve([{ name: SystemName.parse('shop'), instance: InstanceName.parse('default'), autoStart: true, status: options.status ?? 'running' }]),
      start: () => Promise.resolve(),
      stop: (name, why, instance) => { stopped.push(`${name}@${instance ?? ''}:${why}`); return Promise.resolve(); },
    },
    others: () => Promise.resolve([]),
  });
  stops.push(() => { handover.stop(); });
  return { handover, listeners, published, adopted, records, stopped, takeOvers: () => takeOvers };
}

describe('the word between hubs', () => {
  const run = mintId('run');

  it('adopts a run handed to this hub, and ignores words for other hubs and anything that is no handover', async () => {
    const { handover, listeners, adopted, records } = wired();
    handover.start();
    handover.start();
    expect(listeners).toHaveLength(1);
    const listener = listeners[0];
    listener?.({ not: 'a string' });
    listener?.('some other event');
    listener?.('{ "kind": "fnloom.handover", broken');
    listener?.(JSON.stringify({ kind: HANDOVER_KIND, from: 'boot_old' }));
    listener?.(JSON.stringify({ kind: HANDOVER_KIND, from: 'boot_old', run, to: 'boot_elsewhere' }));
    listener?.(JSON.stringify({ kind: HANDOVER_KIND, from: 'boot_old', run, to: 'boot_new' }));
    await settle(10);
    expect(adopted).toEqual([run]);
    expect(records.some((r) => r.msg === 'run.handed-here')).toBe(true);
    handover.stop();
    expect(listeners).toHaveLength(0);
  });

  it('announces a run it hands on, on the channel the other hub listens to', async () => {
    const { handover, published } = wired();
    await handover.announce(run, 'boot_next');
    expect(JSON.parse(published[0] ?? '{}')).toEqual({ kind: HANDOVER_KIND, from: 'boot_new', run, to: 'boot_next' });
  });

  it('logs a run it could not adopt, and says nothing of one it did not need to', async () => {
    const failing = wired({ adopt: () => Promise.reject(new Error('lost')) });
    failing.handover.start();
    await failing.handover.announce(run, 'boot_new');
    await settle(10);
    expect(failing.records.some((r) => r.msg === 'run.adopt.failed')).toBe(true);
    const quiet = wired({ adopt: () => Promise.resolve(false) });
    quiet.handover.start();
    await quiet.handover.announce(run, 'boot_new');
    await settle(10);
    expect(quiet.records.some((r) => r.msg === 'run.handed-here')).toBe(false);
  });

  it('knows which systems it runs as processes, and stops its copy for the upgrade', async () => {
    const { handover, stopped } = wired();
    expect(await handover.supervises('shop', 'default')).toBe(true);
    expect(await handover.supervises('shop', 'other')).toBe(false);
    expect(await handover.supervises('crm', 'default')).toBe(false);
    await handover.stopSystem('shop', 'default');
    expect(stopped).toEqual(['shop@default:upgrade']);
    expect(await wired({ status: 'disabled' }).handover.supervises('shop', 'default')).toBe(false);
  });

  it('takes over at once only when a hub went, and logs a take-over that failed', async () => {
    const { handover, takeOvers } = wired();
    handover.peers(['a', 'b']);
    handover.peers(['a', 'b', 'c']);
    expect(takeOvers()).toBe(0);
    handover.peers(['a']);
    expect(takeOvers()).toBe(1);
    const failing = wired({ takeOver: () => Promise.reject(new Error('busy')) });
    failing.handover.peers(['a']);
    failing.handover.peers([]);
    await settle(10);
    expect(failing.records.some((r) => r.msg === 'run.take-over.failed')).toBe(true);
  });
});
