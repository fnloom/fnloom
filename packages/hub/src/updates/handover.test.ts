/**
 * The handover's systems: a system the old hub released is started here once, and one whose start fails keeps the old
 * hub's word and is tried again (never lost between the two hubs).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { InstanceName, SystemName } from '@fnloom/core';
import { memoryLog } from '../testing.ts';
import { Handover } from './handover.ts';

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
