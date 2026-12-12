import { peers } from '@ayepi/core';
import { describe, expect, it } from 'vitest';
import { ActorId, systemLinkSpec } from '@fnloom/core';
import { fake, fakeModules, rig } from '../api/testing/rig.ts';
import type { HubModules } from './index.ts';
import { apiServices, assemble } from './services.ts';
import { mintId, PushId, type Notification } from '@fnloom/core';
import { MemoryFiles, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog, testStore } from '../testing.ts';
import { MemoryEventBus } from '../bus/memory.ts';
import type { IdentityContext } from '../api/identity-providers.ts';
import { JwtSystemTokens } from '../link/tokens.ts';

const extras = { peers: peers(systemLinkSpec), hubActor: ActorId.parse('act_hub'), systemTokens: new JwtSystemTokens({ secret: 'x'.repeat(32), ttl: 60_000 }) };

describe('assemble', () => {
  it('builds each module once, on first use', async () => {
    const r = await rig();
    const built: string[] = [];
    const base = fakeModules();
    const modules: HubModules = {
      ...base,
      catalog: (ctx) => { built.push('catalog'); return base.catalog(ctx); },
      chat: (ctx) => { built.push('chat'); return base.chat(ctx); },
    };
    const { hub, builds } = assemble(r.hub, r.api, modules, extras);
    expect(built).toEqual([]);
    expect(hub.catalog).toBe(hub.catalog);
    expect(built).toEqual(['catalog']);
    builds();
    builds();
    expect(built).toEqual(['catalog', 'chat']);
  });

  it('gives factories the hub, its peers and its actor, and lets one read another while being built', async () => {
    const r = await rig();
    const base = fakeModules();
    let seenActor: string | undefined;
    const modules: HubModules = {
      ...base,
      chat: (ctx) => {
        seenActor = ctx.hubActor;
        expect(ctx.peers).toBe(extras.peers);
        expect(ctx.hub.catalog).toBeDefined();
        return base.chat(ctx);
      },
    };
    const { builds } = assemble(r.hub, r.api, modules, extras);
    expect(builds()).toHaveLength(16);
    expect(seenActor).toBe('act_hub');
  });

  it('refuses modules that need each other while being built', async () => {
    const r = await rig();
    const base = fakeModules();
    const modules: HubModules = {
      ...base,
      link: (ctx) => { expect(ctx.hub.execution).toBeDefined(); return base.link(ctx); },
      execution: (ctx) => { expect(ctx.hub.link).toBeDefined(); return { services: fake('execution') }; },
    };
    const { builds } = assemble(r.hub, r.api, modules, extras);
    expect(() => builds()).toThrow(/link -> execution -> link/);
  });
});

describe('apiServices', () => {
  async function api(identityProviders: Parameters<typeof apiServices>[1]['identityProviders']) {
    const { log, records } = memoryLog();
    const store = await testStore({ log });
    const bus = new MemoryEventBus(() => undefined);
    const services = apiServices({ settings: testSettings(), log, clock: () => 1, bus, store }, {
      keys: TEST_KEYS, files: new MemoryFiles(), presign: { presignUpload: (key) => Promise.resolve(`/up/${key}`), presignDownload: (key) => Promise.resolve(`/down/${key}`) },
      pushSender: { send: () => Promise.reject(new Error('push service down')) }, ...(identityProviders === undefined ? {} : { identityProviders }),
    });
    return { services, store, records };
  }

  it('adds the identity providers extensions bring, each made with its extension\'s settings', async () => {
    const seen: IdentityContext[] = [];
    const { services } = await api([{
      settings: { sso: { issuer: 'https://id.example' } },
      make: (context) => { seen.push(context); return { name: 'oidc', options: () => [{ id: 'oidc', label: 'Company sign-in', href: '/sign-in/oidc' }] }; },
    }]);
    expect(services.signIns.list().map((provider) => provider.name)).toEqual(['password', 'oidc']);
    expect(services.signIns.options()).toEqual([{ id: 'oidc', label: 'Company sign-in', href: '/sign-in/oidc' }]);
    expect(seen[0]?.extensionSettings).toEqual({ sso: { issuer: 'https://id.example' } });
    expect(seen[0]?.auth).toBe(services.auth);
  });

  it('logs a push a browser\'s push service refused, and goes on', async () => {
    const { services, store, records } = await api(undefined);
    const user = ActorId.parse('act_ada');
    await store.table('pushSubscriptions').insert({ id: PushId.parse('psh_1'), user, endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' }, device: 'd', createdAt: 1 });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the push reads only the notice's words
    const notification = { id: mintId('notification'), user, reason: 'turn-done', title: 'Done', body: 'It is done.', createdAt: 1, read: false } as unknown as Notification;
    expect(await services.push.send(user, notification)).toEqual({ sent: 0, gone: 0 });
    expect(records.some((record) => record.msg === 'push.failed' && JSON.stringify(record).includes('psh_1'))).toBe(true);
  });
});
