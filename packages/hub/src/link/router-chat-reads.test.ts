import { ActorId, InstanceName, QualifiedName, ResourceUri, SessionId, SystemName, type Json } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { testStore } from '../testing.ts';
import type { LinkService, RoutedRoot } from './index.ts';
import { FleetRouter } from './router.ts';

/** A matcher for text containing `text`. */
const containing = (text: string): unknown => expect.stringContaining(text);

const FS = SystemName.parse('fs');
const LAPTOP = InstanceName.parse('laptop');
const SANDBOX = InstanceName.parse('sandbox');
const CHAT = SessionId.parse('ses_chat');

/** A router over `fs` laptop and sandbox, both connected, each serving `file://<instance>/`. */
async function router() {
  const store = await testStore();
  await store.table('sessions').insert({
    id: CHAT, title: 'Chat', owner: ActorId.parse('act_alice'), agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [],
    createdAt: 0, updatedAt: 0, archived: false, instances: { [FS]: [SANDBOX] },
  });
  const connections = [LAPTOP, SANDBOX].map((instance) => ({ system: FS, instance }));
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the router reads only the connections
  const links = { connections: (system: SystemName) => connections.filter((c) => c.system === system) } as unknown as LinkService;
  const roots: RoutedRoot[] = connections.map(({ instance }) => ({ system: FS, instance, root: { uri: ResourceUri.parse(`file://${instance}/`), name: 'work', description: '', index: 'none' as const, ignore: [], watch: false } }));
  const resources = { roots: () => roots, route: (uri: string) => roots.find((root) => uri.startsWith(root.root.uri)) };
  return new FleetRouter({ links, resources, store, instances: { defaultOf: () => Promise.resolve(undefined) } });
}

const ask = (args: Json) => ({ system: FS, args, session: CHAT });

describe('a call in a chat naming a resource of an instance the chat turned off', () => {
  it('is refused naming the instance, while one on the instance the chat uses runs there', async () => {
    const r = await router();
    const refused = await r.route(ask({ path: 'file://laptop/notes.md' }));
    expect(refused).toMatchObject({ invalid: { problems: [{ message: containing('fs laptop is turned off in this chat') }] } });
    expect(await r.route(ask({ path: 'file://sandbox/notes.md' }))).toEqual({ instance: { system: FS, instance: SANDBOX } });
    // one URI of an off instance among others is enough
    expect(await r.route(ask({ from: 'file://sandbox/a.md', to: 'file://laptop/b.md' }))).toHaveProperty('invalid');
    // a chat that hasn't chosen places the call on the URI's instance, as before
    expect(await r.route({ system: FS, args: { path: 'file://laptop/notes.md' } })).toEqual({ instance: { system: FS, instance: LAPTOP } });
  });
});

const GITHUB = InstanceName.parse('github');
const MAIN = InstanceName.parse('main');
const NESTED = SessionId.parse('ses_nested');

/** `fs` github serving `E:/GitHub` and main serving `E:/GitHub/app` (nested), with a chat using `instances`. */
async function nested(instances: readonly InstanceName[]) {
  const store = await testStore();
  await store.table('sessions').insert({
    id: NESTED, title: 'Chat', owner: ActorId.parse('act_alice'), agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [],
    createdAt: 0, updatedAt: 0, archived: false, instances: { [FS]: [...instances] },
  });
  const connections = [GITHUB, MAIN].map((instance) => ({ system: FS, instance }));
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the router reads only the connections
  const links = { connections: (system: SystemName) => connections.filter((c) => c.system === system) } as unknown as LinkService;
  const at = (instance: InstanceName, uri: string): RoutedRoot => ({ system: FS, instance, root: { uri: ResourceUri.parse(uri), name: instance, description: '', index: 'none' as const, ignore: [], watch: false } });
  const roots = [at(GITHUB, 'file:///E:/GitHub'), at(MAIN, 'file:///E:/GitHub/app')];
  const resources = { roots: () => roots, route: () => undefined };
  return new FleetRouter({ links, resources, store, instances: { defaultOf: () => Promise.resolve(undefined) } });
}

const inApp = { path: 'file:///E:/GitHub/app/scripts/run.ts' };

describe('a call in a chat naming a resource under nested roots of two instances', () => {
  it('runs on the inner instance the chat uses though the wider one holding it is off', async () => {
    expect(await (await nested([MAIN])).route({ system: FS, args: inApp, session: NESTED })).toEqual({ instance: { system: FS, instance: MAIN } });
  });

  it('runs on the wider instance the chat uses though the inner one is off', async () => {
    expect(await (await nested([GITHUB])).route({ system: FS, args: inApp, session: NESTED })).toEqual({ instance: { system: FS, instance: GITHUB } });
  });

  it('goes to the deepest when the chat uses both, and to the wider one for a URI only it holds', async () => {
    const r = await nested([GITHUB, MAIN]);
    expect(await r.route({ system: FS, args: inApp, session: NESTED })).toEqual({ instance: { system: FS, instance: MAIN } });
    expect(await r.route({ system: FS, args: { path: 'file:///E:/GitHub/other/a.ts' }, session: NESTED })).toEqual({ instance: { system: FS, instance: GITHUB } });
    // a drive letter in another case is the same folder
    expect(await r.route({ system: FS, args: { path: 'file:///e:/GitHub/app/a.ts' }, session: NESTED })).toEqual({ instance: { system: FS, instance: MAIN } });
  });

  it('is refused naming the deepest instance when the chat uses neither', async () => {
    const refused = await (await nested([InstanceName.parse('laptop')])).route({ system: FS, args: inApp, session: NESTED });
    expect(refused).toMatchObject({ invalid: { problems: [{ message: containing('fs main is turned off in this chat') }] } });
  });
});
