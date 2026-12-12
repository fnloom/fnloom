/**
 * The connections module as the hub builds it (`create.ts`): the service reaches the catalog, the system link, the api
 * module's https links and identity, and the admins' own sign-in apps when it runs; the work hook fills sign-in ways and
 * links sources' sign-ins, logging (never throwing) when either fails; and its link slice takes a system's connection
 * update for the system and instance it came from.
 */
import { peers } from '@ayepi/core';
import { ActorId, InstanceName, MAIN_INSTANCE, QualifiedName, SystemName, systemLinkSpec, type LinkSession } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { rig } from '../api/testing/rig.ts';
import { JwtSystemTokens } from '../link/tokens.ts';
import { connectionsModule } from './create.ts';
import { StoreConnectionService, type ConnectionDeps } from './service.ts';
import type * as RealService from './service.ts';
import type * as RealProviders from './providers.ts';

/** The deps the service was built with, and the options its provider sign-ins got, caught as the module builds them. */
const built = vi.hoisted(() => ({ service: new Array<unknown>(), signIns: new Array<unknown>() }));

vi.mock('./service.ts', async (original) => {
  const real = await original<typeof RealService>();
  return { ...real, StoreConnectionService: class extends real.StoreConnectionService { constructor(deps: ConnectionDeps) { super(deps); built.service.push(deps); } } };
});
vi.mock('./providers.ts', async (original) => {
  const real = await original<typeof RealProviders>();
  return {
    ...real,
    ProviderSignIns: class extends real.ProviderSignIns {
      constructor(...args: ConstructorParameters<typeof real.ProviderSignIns>) { super(...args); built.signIns.push(args[1]); }
    },
  };
});

/** The last deps the service was built with. */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the list only ever holds the service's deps
const serviceDeps = (): ConnectionDeps => built.service.at(-1) as ConnectionDeps;
/** The options the last provider sign-ins were made with. */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the list only ever holds the sign-ins' options
const signInOptions = (): { readonly ownApps?: () => Promise<unknown>; readonly timeout?: number } => built.signIns.at(-1) as { readonly ownApps?: () => Promise<unknown> };

/** A link plugin's handlers by endpoint, as the hub's link server mounts them (the plugin's own implementation). */
function handlersOf(linkPlugin: unknown): Record<string, (payload: unknown) => Promise<unknown>> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin's runtime, as `@ayepi/plugin`'s host reads it
  const runtime = linkPlugin as { __implement(ctx: unknown): { __bag: { handlers: Map<string, (payload: unknown) => Promise<unknown>> } } };
  return Object.fromEntries(runtime.__implement({}).__bag.handlers);
}

const SHOP = SystemName.parse('shop');
const ORDER = QualifiedName.parse('shop/order');

/** The module's service as the store-backed class it is (the start steps are its own). */
function serviceOf(service: unknown): StoreConnectionService {
  if (!(service instanceof StoreConnectionService)) throw new Error('not the store-backed service');
  return service;
}

async function world() {
  const calls: Array<readonly [string, readonly unknown[]]> = [];
  const r = await rig({
    catalog: {
      manifest: (...args) => { calls.push(['manifest', args]); return Promise.resolve(undefined); },
      check: (...args) => { calls.push(['check', args]); return Promise.resolve([]); },
      fn: (...args) => { calls.push(['fn', args]); return Promise.resolve(undefined); },
    },
    link: { connections: { connection: (...args) => { calls.push(['connection', args]); return undefined; } } },
  });
  const module = connectionsModule({ hub: r.hub, peers: peers(systemLinkSpec), hubActor: ActorId.parse('act_hub'), systemTokens: new JwtSystemTokens({ secret: 'x'.repeat(32), ttl: 60_000 }) });
  return { r, module, calls, handlers: handlersOf(module.linkPlugins?.[0]) };
}

describe('the connections module’s wiring', () => {
  it('reads the catalog and the system link when the service asks, with the same arguments', async () => {
    const { calls } = await world();
    const deps = serviceDeps();
    await deps.catalog.manifest(SHOP);
    await deps.catalog.check(SHOP, { name: 'text' }, { id: 1 });
    await deps.catalog.fn(ORDER);
    const instance = InstanceName.parse('home');
    expect(deps.link.connection(SHOP, instance)).toBeUndefined();
    expect(calls).toEqual([['manifest', [SHOP]], ['check', [SHOP, { name: 'text' }, { id: 1 }]], ['fn', [ORDER]], ['connection', [SHOP, instance]]]);
  });

  it('runs on the hub’s clock, names the hub from its identity, and offers https links only while https is on', async () => {
    const { r } = await world();
    const deps = serviceDeps();
    expect(deps.clock()).toBe(r.hub.clock());
    const identity = await r.hub.api.identity.identity();
    await expect(deps.hubName?.()).resolves.toBe(identity.name);
    const enabled = vi.spyOn(r.hub.api.https, 'enabled').mockReturnValue(false);
    expect(deps.httpsLinks?.()).toEqual([]);
    enabled.mockReturnValue(true);
    vi.spyOn(r.hub.api.https, 'view').mockReturnValue({ on: true, source: 'own', host: 'hub.local', links: ['https://hub.local:4443'] });
    expect(deps.httpsLinks?.()).toEqual(['https://hub.local:4443']);
  });

  it('signs in through the admins’ own apps, none until one is set', async () => {
    const { r } = await world();
    const options = signInOptions();
    expect(options.timeout).toBe(r.hub.settings.connectionsEnv.FNLOOM_CONNECT_TIMEOUT);
    await expect(options.ownApps?.()).resolves.toEqual({});
  });

  it('fills sign-in ways and links sources as work starts, logging each that fails without stopping the other', async () => {
    const { r, module } = await world();
    const fill = vi.spyOn(serviceOf(module.services), 'fillSignInWays').mockRejectedValue(new Error('store busy'));
    const link = vi.spyOn(serviceOf(module.services), 'linkSourceSignIns').mockRejectedValue('not an error');
    await module.hooks?.work?.up?.();
    expect(fill).toHaveBeenCalledOnce();
    expect(link).toHaveBeenCalledOnce();
    const warned = r.records.filter((record) => record.msg.startsWith('connection.'));
    expect(warned).toMatchObject([
      { msg: 'connection.ways-fill-failed', error: { message: 'store busy' } },
      { msg: 'connection.source-link-failed', error: { message: 'not an error' } },
    ]);
  });

  it('runs both start steps quietly when they succeed', async () => {
    const { r, module } = await world();
    vi.spyOn(serviceOf(module.services), 'fillSignInWays').mockResolvedValue(0);
    vi.spyOn(serviceOf(module.services), 'linkSourceSignIns').mockResolvedValue(0);
    await module.hooks?.work?.up?.();
    expect(r.records.filter((record) => record.msg.startsWith('connection.'))).toEqual([]);
  });
});

describe('the connections module on the system link', () => {
  it('takes a connection update for the system and instance it came from', async () => {
    const { module, handlers } = await world();
    const refreshed = vi.spyOn(module.services, 'refreshed').mockResolvedValue();
    const link: LinkSession = { system: SHOP, instance: MAIN_INSTANCE, boot: 'b1' };
    const update = { connection: 'cnx_1', update: { credentials: { token: 't2' } } };
    await expect(handlers['connectionUpdate']?.({ data: update, link })).resolves.toBeUndefined();
    expect(refreshed).toHaveBeenCalledWith(SHOP, update, MAIN_INSTANCE);
  });
});
