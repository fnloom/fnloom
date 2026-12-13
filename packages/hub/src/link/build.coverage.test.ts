/**
 * The system side as `buildSystems` wires it (`build.ts`): pairing checks values with the catalog, package zips are
 * read from the content store, store moves refuse while the hub has no run service, a supervised system's network
 * reaches the self-hosted servers of its connected connections, the image and embedder settings read the embedders
 * and indexer built beside them, the link gate keys sockets by client address, an instance's resource roots are kept
 * (a failure logged), and starting announces a gone embedder system once (a failure logged).
 */
import { ActorId, ConnectionId, InstanceName, MAIN_INSTANCE, SystemName } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmbedderSettings } from '../index/embedder-setting.ts';
import type { ImageEmbeddingSettings } from '../index/image-setting.ts';
import type { StoreMoves } from '../stores/moves.ts';
import type { LinkGate } from './gate.ts';
import type { StorePairingService } from './pairing.ts';
import type { NodeInstaller } from './process.ts';
import { linkRig, type LinkRig } from './rig.ts';
import type * as RealPairing from './pairing.ts';
import type * as RealProcess from './process.ts';
import type * as RealMoves from '../stores/moves.ts';
import type * as RealImageSetting from '../index/image-setting.ts';
import type * as RealEmbedderSetting from '../index/embedder-setting.ts';
import type * as RealGate from './gate.ts';
import type * as RealSupervisor from './supervisor.ts';

/** The deps each part was built with (and the servers lister the network got), caught as `buildSystems` builds them. */
const built = vi.hoisted(() => ({
  pairing: new Array<unknown>(), installer: new Array<unknown>(), moves: new Array<unknown>(), images: new Array<unknown>(), choices: new Array<unknown>(), gate: new Array<unknown>(), servers: new Array<unknown>(),
}));

vi.mock('./pairing.ts', async (original) => {
  const real = await original<typeof RealPairing>();
  return { ...real, StorePairingService: class extends real.StorePairingService { constructor(deps: ConstructorParameters<typeof real.StorePairingService>[0]) { super(deps); built.pairing.push(deps); } } };
});
vi.mock('./process.ts', async (original) => {
  const real = await original<typeof RealProcess>();
  return { ...real, NodeInstaller: class extends real.NodeInstaller { constructor(deps: ConstructorParameters<typeof real.NodeInstaller>[0]) { super(deps); built.installer.push(deps); } } };
});
vi.mock('../stores/moves.ts', async (original) => {
  const real = await original<typeof RealMoves>();
  return { ...real, StoreMoves: class extends real.StoreMoves { constructor(deps: ConstructorParameters<typeof real.StoreMoves>[0]) { super(deps); built.moves.push(deps); } } };
});
vi.mock('../index/image-setting.ts', async (original) => {
  const real = await original<typeof RealImageSetting>();
  return { ...real, ImageEmbeddingSettings: class extends real.ImageEmbeddingSettings { constructor(deps: ConstructorParameters<typeof real.ImageEmbeddingSettings>[0]) { super(deps); built.images.push(deps); } } };
});
vi.mock('../index/embedder-setting.ts', async (original) => {
  const real = await original<typeof RealEmbedderSetting>();
  return { ...real, EmbedderSettings: class extends real.EmbedderSettings { constructor(deps: ConstructorParameters<typeof real.EmbedderSettings>[0]) { super(deps); built.choices.push(deps); } } };
});
vi.mock('./gate.ts', async (original) => {
  const real = await original<typeof RealGate>();
  return { ...real, LinkGate: class extends real.LinkGate { constructor(deps: ConstructorParameters<typeof real.LinkGate>[0]) { super(deps); built.gate.push(deps); } } };
});
vi.mock('./supervisor.ts', async (original) => {
  const real = await original<typeof RealSupervisor>();
  return {
    ...real,
    grantedNetwork: (...args: Parameters<typeof real.grantedNetwork>) => { built.servers.push(args[2]); return real.grantedNetwork(...args); },
  };
});

/** The deps a part was last built with, read as its type. */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each list only ever holds that part's deps
const last = <T>(list: unknown[]): T => list.at(-1) as T;

type Deps<C extends abstract new (...args: never) => unknown> = ConstructorParameters<C>[0];

const SHOP = SystemName.parse('shop');
const ADA = ActorId.parse('act_ada');

let rig: LinkRig;
beforeEach(async () => { rig = await linkRig(); });
afterEach(() => rig.stop());

describe('the parts buildSystems wires together', () => {
  it('checks a pairing’s values with the catalog', async () => {
    const check = vi.spyOn(rig.catalog, 'check').mockResolvedValue(['bad value']);
    const deps = last<Deps<typeof StorePairingService>>(built.pairing);
    const type = { name: 'text' } as const;
    await expect(deps.check(SHOP, type, { id: 1 })).resolves.toEqual(['bad value']);
    expect(check).toHaveBeenCalledWith(SHOP, type, { id: 1 });
  });

  it('reads a package zip’s bytes from the content store, refusing one it doesn’t have', async () => {
    const deps = last<Deps<typeof NodeInstaller>>(built.installer);
    const bytes = new TextEncoder().encode('zip bytes');
    const ref = await rig.content.put(bytes, 'application/zip');
    await expect(deps.zips?.bytes(ref.hash)).resolves.toEqual(bytes);
    await expect(deps.zips?.bytes('0'.repeat(64))).rejects.toThrow('no content');
    // the packages read the same store
    await expect(rig.packages.zips.bytes(ref.hash)).resolves.toEqual(bytes);
  });

  it('refuses a store move’s runs while the hub has no run service', () => {
    const deps = last<Deps<typeof StoreMoves>>(built.moves);
    expect(() => deps.runs()).toThrow('the hub has no run service yet');
  });

  it('gives a supervised system the servers of its connected connections only', async () => {
    const servers = last<(system: SystemName) => Promise<readonly string[]>>(built.servers);
    const row = (id: string, status: 'connected' | 'expired', server?: string) => ({
      id: ConnectionId.parse(id), system: SHOP, provider: 'google' as const, owner: ADA, status, via: 'connect' as const, account: { label: 'ada' },
      scopes: [], settings: {}, fns: {}, share: { visibility: 'private' as const, with: [] }, createdAt: 1, updatedAt: 1, ...(server === undefined ? {} : { server }),
    });
    await rig.store.table('connections').insert(row('cnx_a', 'connected', 'git.example.com'));
    await rig.store.table('connections').insert(row('cnx_b', 'expired', 'old.example.com'));
    await rig.store.table('connections').insert(row('cnx_c', 'connected'));
    await expect(servers(SHOP)).resolves.toEqual(['git.example.com']);
    await expect(servers(SystemName.parse('mail'))).resolves.toEqual([]);
  });

  it('lets the image and embedder settings read the embedders and indexer built beside them', () => {
    const images = last<Deps<typeof ImageEmbeddingSettings>>(built.images);
    const choices = last<Deps<typeof EmbedderSettings>>(built.choices);
    expect(images.embedders()).toBe(rig.index.embedders);
    expect(typeof images.document === 'function' ? images.document() : images.document).toEqual(rig.index.embedders.serving().document);
    expect(choices.embedders()).toBe(rig.index.embedders);
    expect(choices.indexer()).toBe(rig.index.indexer);
  });

  it('keys a link socket by the client address it came from', async () => {
    const deps = last<Deps<typeof LinkGate>>(built.gate);
    const address = await deps.address(new Request('http://hub/link', { headers: { 'x-forwarded-for': '203.0.113.9' } }));
    expect(typeof address).toBe('string');
    // without a trusted proxy the forwarded header is not believed
    expect(address).not.toBe('203.0.113.9');
  });
});

describe('the bus and start-up', () => {
  it('keeps an instance’s resource roots, ignores roots without an instance, and logs a keep that fails', async () => {
    const remember = vi.spyOn(rig.instances, 'rememberRoots').mockRejectedValueOnce(new Error('row gone')).mockResolvedValue();
    const roots = [{ uri: 'shop://products' as const, name: 'Products', description: '', index: 'none' as const, ignore: [], watch: false }];
    rig.bus.publish('resources.roots', { system: SHOP, roots });
    const instance = InstanceName.parse('laptop');
    rig.bus.publish('resources.roots', { system: SHOP, instance, roots });
    await vi.waitFor(() => { expect(remember).toHaveBeenCalledWith({ system: SHOP, instance }, roots); });
    // the roots without an instance were never kept
    expect(remember).toHaveBeenCalledOnce();
    await vi.waitFor(() => { expect(rig.records.some((record) => record.msg === 'link.roots.keep.failed')).toBe(true); });
    rig.bus.publish('resources.roots', { system: SHOP, instance: MAIN_INSTANCE, roots });
    await vi.waitFor(() => { expect(remember).toHaveBeenCalledTimes(2); });
  });

  it('announces a gone embedder system once as it starts, logging an announcement that fails', async () => {
    const announce = vi.spyOn(rig.index.choices, 'announceGone').mockRejectedValue(new Error('no admins'));
    vi.spyOn(rig.index.embedders, 'refresh').mockResolvedValue();
    rig.start();
    rig.start();
    expect(announce).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(rig.records.find((record) => record.msg === 'index.embedders.gone.failed')).toMatchObject({ error: { message: 'no admins' } });
    });
  });
});
