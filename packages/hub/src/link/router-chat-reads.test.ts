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
