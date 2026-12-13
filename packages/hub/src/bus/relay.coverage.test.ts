/**
 * The bus relay's edges: the merged bus publishes on this hub's own bus only; with no channel the relay is off and
 * starting it does nothing; a channel that fails to publish (at once or later) is logged, never thrown.
 */
import { describe, expect, it } from 'vitest';
import { RecordingBus, memoryLog, settle } from '../testing.ts';
import { BusRelay } from './relay.ts';
import { crossHubEvents } from '../api/events.ts';

describe('the bus relay’s edges', () => {
  it('publishes on the merged bus to this hub’s own bus, and is off with no channel', () => {
    const bus = new RecordingBus();
    const relay = new BusRelay({ bus, pubsub: undefined, boot: 'hub_a', events: crossHubEvents(), log: memoryLog().log });
    expect(relay.on).toBe(false);
    const heard: string[] = [];
    relay.remote.subscribe('capabilities.changed', () => { heard.push('remote'); });
    relay.merged.publish('capabilities.changed', {});
    expect(bus.of('capabilities.changed')).toHaveLength(1);
    expect(heard).toEqual([]);
    const stop = relay.start();
    // nothing was subscribed
    expect(bus.listenerCount('capabilities.changed')).toBe(0);
    stop();
  });

  it('logs a channel that fails to publish, at once or later', async () => {
    for (const fails of ['now', 'later'] as const) {
      const { log, records } = memoryLog();
      const bus = new RecordingBus();
      const pubsub = {
        publish: (): Promise<void> => { if (fails === 'now') throw new Error('channel down'); return Promise.reject(new Error('channel down later')); },
        subscribe: () => () => undefined,
      };
      const relay = new BusRelay({ bus, pubsub, boot: 'hub_a', events: crossHubEvents(), log, flushEvery: 1 });
      const stop = relay.start();
      bus.publish('capabilities.changed', {});
      await settle(20);
      stop();
      await settle();
      expect(records.filter((record) => record.msg === 'bus.relay.publish.failed'), fails).toHaveLength(1);
    }
  });

  it('gathers nothing while no other hub shares the data', async () => {
    const published: string[] = [];
    const bus = new RecordingBus();
    const relay = new BusRelay({
      bus, pubsub: { publish: (message: string) => { published.push(message); return Promise.resolve(); }, subscribe: () => () => undefined },
      boot: 'hub_a', events: crossHubEvents(), log: memoryLog().log, flushEvery: 1, active: () => false,
    });
    const stop = relay.start();
    bus.publish('capabilities.changed', {});
    await settle(10);
    stop();
    expect(published).toEqual([]);
  });
});
