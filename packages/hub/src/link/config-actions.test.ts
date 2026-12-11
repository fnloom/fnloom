/**
 * A config component's actions: only those its contract names, input and result checked with the action's types,
 * sent at once to the connected instance (the one named, else the default), and refused readably when it is offline.
 */
import { ActorId, InstanceName, SystemName, type GinTypeDef, type Json, type Manifest } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { testManifest } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { configAction, type ConfigActionHub } from './config-actions.ts';
import type { SystemConnection } from './index.ts';

const FS = SystemName.parse('fs');
const ADA = ActorId.parse('act_ada');
const TEXT: GinTypeDef = { name: 'text' };
const MANIFEST: Manifest = testManifest(FS, {
  configComponent: { component: 'FsConfig', mode: 'replace', actions: ['check_folder'] },
  actions: [
    { name: 'check_folder', description: 'Check a folder.', input: TEXT, returns: TEXT },
    { name: 'rename', description: 'Not for the config page.', input: TEXT, returns: TEXT },
  ],
});

/** A connected instance that answers `configAction` with `answer`, recording what it was sent. */
function connected(instance: string, answer: (body: Record<string, unknown>) => Json) {
  const sent: Record<string, unknown>[] = [];
  const connection = {
    instance: InstanceName.parse(instance), signal: new AbortController().signal,
    peer: { call: (name: string, body: Record<string, unknown>) => { sent.push({ name, ...body }); return Promise.resolve({ result: answer(body) }); } },
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only `instance`, `signal` and `peer.call` are used by the code under test
  return { connection: connection as unknown as SystemConnection, sent };
}

/** A hub whose catalog has `MANIFEST` and refuses a value that is not text, with these instances connected. */
function hub(instances: Record<string, SystemConnection>): ConfigActionHub & { asked: (string | undefined)[] } {
  const asked: (string | undefined)[] = [];
  return {
    asked,
    catalog: {
      manifest: (system) => Promise.resolve(system === FS ? MANIFEST : undefined),
      check: (_system, _type, value) => Promise.resolve(typeof value === 'string' ? [] : ['expected text']),
    },
    link: { connections: { connection: (_system: SystemName, instance?: InstanceName) => { asked.push(instance); return instances[instance ?? 'main']; } } },
    log: memoryLog().log,
  };
}

describe('config actions', () => {
  it('sends a named action to the instance at once and answers its result', async () => {
    const main = connected('main', (body) => `checked ${String(body['input'])}`);
    const laptop = connected('laptop', () => 'from the laptop');
    const h = hub({ main: main.connection, laptop: laptop.connection });
    await expect(configAction(h, { system: FS, action: 'check_folder', input: '/home/ada' }, ADA)).resolves.toEqual({ result: 'checked /home/ada' });
    expect(main.sent).toEqual([{ name: 'configAction', action: 'check_folder', input: '/home/ada', actor: ADA }]);
    await expect(configAction(h, { system: FS, action: 'check_folder', input: '/x', instance: InstanceName.parse('laptop') }, ADA)).resolves.toEqual({ result: 'from the laptop' });
    expect(h.asked).toEqual([undefined, 'laptop']);
  });

  it('refuses an action the config page may not send, bad input, a result that doesn’t fit, and an offline system', async () => {
    const main = connected('main', () => 3);
    await expect(configAction(hub({ main: main.connection }), { system: FS, action: 'rename', input: 'x' }, ADA)).rejects.toMatchObject({ status: 403 });
    await expect(configAction(hub({ main: main.connection }), { system: FS, action: 'check_folder', input: 4 }, ADA)).rejects.toMatchObject({ status: 400 });
    await expect(configAction(hub({ main: main.connection }), { system: FS, action: 'check_folder', input: '/x' }, ADA)).rejects.toMatchObject({ status: 502 });
    await expect(configAction(hub({}), { system: FS, action: 'check_folder', input: '/x' }, ADA)).rejects.toMatchObject({ status: 409 });
    await expect(configAction(hub({}), { system: FS, action: 'check_folder', input: '/x' }, ADA)).rejects.toThrow(/isn't connected/u);
    await expect(configAction(hub({}), { system: SystemName.parse('nope'), action: 'check_folder', input: '/x' }, ADA)).rejects.toMatchObject({ status: 404 });
    expect(main.sent).toHaveLength(1);
  });
});
