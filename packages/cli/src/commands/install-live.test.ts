/**
 * `system install` once the system is installed: a premade system (and what comes along with it) is put live when it
 * connects and sends its contract, a `--store` given to one that keeps no store is said to have done nothing, and a hub
 * that can't say where a system is counts as not connected.
 */
import { join, resolve, sep } from 'node:path';
import { InstanceName, Manifest, SystemName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { runCli } from '../cli.ts';
import { BUNDLED_SYSTEMS_DIR } from '../local.ts';
import { FakeHub, putFolder, testIo, type FakeEndpoints } from '../testing.ts';

const WORK = resolve(sep, 'work');
const systemJson = (name: string) => JSON.stringify({ format: 1, name, version: '0.1.0', description: '', protocol: 1, server: { entry: 'server/main.ts', external: {} } });
/** The hub's view of a connected system; `manifestHash` '' before its contract arrives. */
const view = (name: string, manifestHash = 'h') => ({
  name: SystemName.parse(name), description: '', status: 'connected' as const, enabled: { functions: true, renderers: true }, version: '0.1.0', manifestHash,
  actor: `act_${name}`, keyFingerprint: 'fp', counts: { fns: 1, context: 0, types: 0, parts: 0, instances: 1, pending: 0, refusals: 0 }, instanceMode: 'one' as const, needsConfig: false, instances: [],
});
const manifest = (name: string) => Manifest.parse({
  name, version: '0.1.0', description: '', hash: `hash-${name}`, types: [], settings: [], attachments: [], kinds: [], fns: [], context: [], hooks: [],
  mentions: [], sectioners: [], actions: [], events: [], resources: false, config: { name: 'object', props: {} }, requires: [],
});
const missing = () => { throw Object.assign(new Error('no such system'), { status: 404 }); };

/** A hub where installing a system connects it; `paired` systems have sent their contract (others 404 on review). */
function premadeHub(paired: readonly string[]) {
  const installed = new Set<string>();
  const live: string[] = [];
  const endpoints: FakeEndpoints = {
    installSystem: (body) => {
      const name = 'path' in body.source ? body.source.path.split(sep).at(-1) ?? '' : '';
      installed.add(name);
      return { name: SystemName.parse(name) };
    },
    system: (body) => (installed.has(body.system) ? view(body.system) : missing()),
    systemReview: (body) => (paired.includes(body.system) ? { system: SystemName.parse(body.system), stage: live.includes(body.system) ? 'live' as const : 'installed' as const, manifest: manifest(body.system), facts: [], declined: [], off: [], refusals: { total: 0, last: [] } } : missing()),
    goLive: (body) => { live.push(body.system); return { stage: 'live', hash: body.hash }; },
  };
  return { hub: new FakeHub(endpoints), live };
}

describe('system install: going live', () => {
  it('puts a premade system and what comes along with it live once they connect', async () => {
    const { hub, live } = premadeHub(['database', 'widgets']);
    const io = testIo({ hub, cwd: WORK });
    putFolder(io.memory, join(BUNDLED_SYSTEMS_DIR, 'database'), { 'system.json': systemJson('database') });
    putFolder(io.memory, join(BUNDLED_SYSTEMS_DIR, 'widgets'), { 'system.json': systemJson('widgets') });
    expect(await runCli(['system', 'install', 'database', '--wait', '0'], io)).toBe(0);
    expect(live).toEqual(['database', 'widgets']);
    expect(io.lines).toEqual(['installed database', 'installed widgets', 'database is connected', 'database is live', 'widgets is connected', 'widgets is live']);
    expect(hub.closed).toBe(1);
  });

  it('says a premade system that has not sent its contract is not live yet, and exits 1', async () => {
    const { hub, live } = premadeHub([]);
    // the hub answers 404 for a review before the system pairs (the fake hub's failures are all 422)
    const call = hub.api.call.bind(hub.api);
    const notPaired = (name: string, ...rest: unknown[]): unknown => {
      if (name === 'systemReview') { return Promise.reject(Object.assign(new Error('not paired'), { status: 404 })); }
      const answer: unknown = Reflect.apply(call, hub.api, [name, ...rest]);
      return answer;
    };
    Object.defineProperty(hub, 'api', {
      value: new Proxy(hub.api, {
        get: (target, key, receiver): unknown => {
          if (key === 'call') { return notPaired; }
          const value: unknown = Reflect.get(target, key, receiver);
          return value;
        },
      }),
    });
    const io = testIo({ hub, cwd: WORK });
    putFolder(io.memory, join(BUNDLED_SYSTEMS_DIR, 'schedule'), { 'system.json': systemJson('schedule') });
    expect(await runCli(['system', 'install', 'schedule', '--wait', '0'], io)).toBe(1);
    expect(live).toEqual([]);
    expect(io.warnings).toEqual(['schedule has not sent its contract yet, so it is not live: put it live under Admin > Systems once it does']);
  });

  it('says --store did nothing for a premade system whose contract keeps no store', async () => {
    const { hub } = premadeHub(['database', 'widgets']);
    const io = testIo({ hub, cwd: WORK });
    putFolder(io.memory, join(BUNDLED_SYSTEMS_DIR, 'database'), { 'system.json': systemJson('database') });
    expect(await runCli(['system', 'install', 'database', '--store', 'hub', '--wait', '0'], io)).toBe(0);
    expect(io.warnings).toContain('database keeps no store of its own; --store was ignored');
  });

  it('warns about --store on another system once its contract arrives', async () => {
    let polls = 0;
    const hub = new FakeHub({
      installSystem: () => ({ name: SystemName.parse('notes') }),
      // its contract arrives on the third look
      system: () => { polls += 1; return view('notes', polls < 3 ? '' : 'h'); },
    });
    const io = testIo({ hub, cwd: WORK });
    putFolder(io.memory, join(WORK, 'notes'), { 'system.json': systemJson('notes') });
    expect(await runCli(['system', 'install', 'notes', '--store', 'hub', '--wait', '60000'], io)).toBe(0);
    expect(io.warnings).toEqual(['notes keeps no store of its own; --store was ignored']);
    expect(polls).toBe(3);

    // its contract hasn't arrived by the deadline: nothing said
    polls = -100;
    expect(await runCli(['system', 'install', 'notes', '--store', 'hub', '--wait', '0'], io)).toBe(0);
    expect(io.warnings).toHaveLength(1);
  });

  it('counts a system the hub can’t say anything about as not connected', async () => {
    const hub = new FakeHub({
      installSystem: () => ({ name: SystemName.parse('notes') }),
      installPackage: () => ({ system: SystemName.parse('notes'), instance: InstanceName.parse('laptop') }),
      system: missing,
      instances: missing,
    });
    const io = testIo({ hub, cwd: WORK });
    putFolder(io.memory, join(WORK, 'notes'), { 'system.json': systemJson('notes') });
    io.memory.put(join(WORK, 'notes.zip'), 'zip');
    expect(await runCli(['system', 'install', 'notes', '--wait', '0'], io)).toBe(1);
    expect(io.warnings.at(-1)).toBe("notes has not connected yet (unknown); see its output on the hub's system page");
    expect(await runCli(['system', 'install', 'notes.zip', '--instance', 'laptop', '--wait', '0'], io)).toBe(1);
    expect(io.warnings.at(-1)).toContain('has not connected yet (unknown)');
  });
});
