/**
 * The hubs behind the front door, on fakes: a standby beside the active hub, the switch (the old one drains), going
 * back (also when the new one has died, which is why one goes back), and never stopping the active hub while another runs.
 */
import { describe, expect, it } from 'vitest';
import { LauncherHubs, resumeHandover, type HubProcess } from './instances.ts';

function rig() {
  const door = { target: 0, held: false, switch(port: number) { const before = this.target; this.target = port; return before; }, hold() { this.held = true; }, release() { this.held = false; } };
  const processes = new Map<number, { alive: boolean }>();
  let port = 5000;
  const hubs = new LauncherHubs({
    ownVersion: '1.0.0', door, log: () => undefined, controlAddress: () => `pipe-${String(port)}`,
    freePort: () => Promise.resolve(++port),
    fetch: () => Promise.resolve(new Response('{}', { status: 200 })),
    spawn: ({ port: at }): HubProcess => {
      const state = { alive: true };
      processes.set(at, state);
      return { pid: at, running: () => state.alive, stop: () => { state.alive = false; return Promise.resolve(); } };
    },
  });
  return { hubs, door, processes };
}

describe('the hubs behind the front door', () => {
  it('starts one beside the active hub, switches to it, and stops the old one after', async () => {
    const { hubs, door } = rig();
    await hubs.start(undefined, '1.0.0');
    const first = hubs.list()[0];
    const started = await hubs.standby(undefined, '2.0.0', 1_000);
    if (!started.ok) throw new Error(started.reason);
    expect(hubs.list().map((one) => `${one.version} ${one.role}`)).toEqual(['1.0.0 active', '2.0.0 standby']);
    expect(door.target).toBe(first?.port);
    hubs.switch(started.instance.id);
    expect(door.target).toBe(started.instance.port);
    expect(hubs.list().map((one) => `${one.version} ${one.role}`)).toEqual(['2.0.0 active', '1.0.0 draining']);
    await expect(hubs.stopOne(started.instance.id)).rejects.toThrow('switch first');
    await hubs.stopOne(first?.id ?? '');
    expect(hubs.list().map((one) => one.version)).toEqual(['2.0.0']);
    expect(hubs.current.version).toBe('2.0.0');
  });

  it('goes back to the old hub, also when the new one has died', async () => {
    const { hubs, door, processes } = rig();
    await hubs.start(undefined, '1.0.0');
    const old = hubs.list()[0];
    const started = await hubs.standby(undefined, '2.0.0', 1_000);
    if (!started.ok) throw new Error(started.reason);
    hubs.switch(started.instance.id);
    const dead = processes.get(started.instance.port);
    if (dead !== undefined) dead.alive = false;
    expect(hubs.back()).toEqual({ to: old?.id, from: started.instance.id });
    expect(door.target).toBe(old?.port);
    expect(hubs.list().map((one) => `${one.version} ${one.role}`)).toEqual(['1.0.0 active']);
    expect(hubs.back()).toBeUndefined();
  });

  it('holds connections through a short stop and lets them through once the new hub is ready', async () => {
    const { hubs, door } = rig();
    await hubs.start(undefined, '1.0.0');
    await hubs.stop();
    expect(door.held).toBe(true);
    await hubs.start(undefined, '1.0.0');
    expect(await hubs.ready(1_000)).toBe(true);
    expect(door.held).toBe(false);
  });
});

describe('a handover a launcher that stopped was in the middle of', () => {
  const left = { from: { version: '1.0.0', port: 6001, control: 'a', pid: 11 }, to: { version: '2.0.0', port: 6002, control: 'b', pid: 22 } };

  async function resume(step: 'standby' | 'switched', alive: Set<number>) {
    const { hubs, door } = rig();
    const killed: number[] = [];
    const taken = await resumeHandover(hubs, { step, processes: left }, {
      launch: undefined, log: () => undefined, alive: (pid) => alive.has(pid), kill: (pid) => { killed.push(pid); alive.delete(pid); return Promise.resolve(); },
    });
    return { taken, killed, hubs, door };
  }

  it('is finished after the switch: the old hub stops, the new one is the active hub', async () => {
    const { taken, killed, hubs, door } = await resume('switched', new Set([11, 22]));
    expect(taken).toBe(true);
    expect(killed).toEqual([11]);
    expect(hubs.list().map((one) => `${one.version} ${one.role}`)).toEqual(['2.0.0 active']);
    expect(door.target).toBe(6002);
  });

  it('is undone before the switch: the new hub stops, the old one is the active hub again', async () => {
    const { taken, killed, hubs, door } = await resume('standby', new Set([11, 22]));
    expect(taken).toBe(true);
    expect(killed).toEqual([22]);
    expect(hubs.current.version).toBe('1.0.0');
    expect(door.target).toBe(6001);
  });

  it('starts a hub as usual when the one to keep has gone too', async () => {
    const { taken, killed } = await resume('switched', new Set([11]));
    expect(taken).toBe(false);
    expect(killed).toEqual([11]);
  });
});
