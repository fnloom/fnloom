/**
 * The fns module as the hub builds it (`create.ts`) over a rig's services: a kind's system is asked what a fn of the
 * kind would cost (and a system that is gone or fails leaves it to the estimators after), the work hooks gate runs,
 * follow the catalog and catch up on fns stored before, and the link slice answers a system's searches, example pages
 * and example patches as the person of its own run, or as the system itself.
 */
import { peers } from '@ayepi/core';
import {
  ActorId, KindDecl, MAIN_INSTANCE, noFnStats, QualifiedName, RunId, SystemName, systemLinkSpec, type LinkSession, type FnDecl, type FnRecord, type KindRecord,
} from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { rig, type Fakes } from '../api/testing/rig.ts';
import { makeRun } from '../chat/testing.ts';
import { systemRow } from '../catalog/fixtures.ts';
import { JwtSystemTokens } from '../link/tokens.ts';
import { settle } from '../testing.ts';
import type { SystemConnection } from '../link/index.ts';
import { fnsModule } from './create.ts';

const SHOP = SystemName.parse('shop');
const OTHER = SystemName.parse('other');
const ADA = ActorId.parse('act_ada');
const q = (name: string) => QualifiedName.parse(name);
const link: LinkSession = { system: SHOP, instance: MAIN_INSTANCE, boot: 'b1' };

/** A fn record as the catalog keeps it. */
function fnRecord(name: string, kind: string, part: Partial<FnDecl> = {}): FnRecord {
  const qualified = q(name);
  const [system = '', local = ''] = name.split('/');
  return {
    name: qualified, system: SystemName.parse(system), version: 'h1', origin: 'runtime', available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 1,
    decl: {
      name: local, description: 'A fn.', kind: kind === 'native' ? 'native' : q(kind), args: { name: 'any' }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
      operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: [], ...part,
    },
  };
}

const QUOTE_KIND: KindRecord = {
  name: q('shop/quote'), system: SHOP,
  decl: KindDecl.parse({ name: 'quote', description: 'Quotes.', applicability: 'q', payload: { name: 'any' }, approveChanges: false, estimates: true }),
};

/** A link plugin's handlers by endpoint, as the hub's link server mounts them (the plugin's own implementation). */
function handlersOf(linkPlugin: unknown): Record<string, (payload: unknown) => Promise<unknown>> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin's runtime, as `@ayepi/plugin`'s host reads it
  const runtime = linkPlugin as { __implement(ctx: unknown): { __bag: { handlers: Map<string, (payload: unknown) => Promise<unknown>> } } };
  return Object.fromEntries(runtime.__implement({}).__bag.handlers);
}

/** A connected system whose link answers every call with `call` (the kind estimator only calls `estimate`). */
function connected(call: (endpoint: string, request: unknown) => Promise<unknown>): SystemConnection {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a connection whose peer answers the one call the estimator makes
  return { system: SHOP, instance: MAIN_INSTANCE, boot: 'b1', connectedAt: 1, signal: new AbortController().signal, peer: { call } } as unknown as SystemConnection;
}

const payload = <D>(data: D, from: LinkSession = link) => ({ data, link: from });

async function world(fakes: Fakes = {}) {
  const fns = new Map<string, FnRecord>();
  const r = await rig({
    catalog: {
      fn: (name) => Promise.resolve(fns.get(name)), kind: (name) => Promise.resolve(name === QUOTE_KIND.name ? QUOTE_KIND : undefined), type: () => Promise.resolve(undefined),
      ...fakes.catalog,
    },
    metrics: { fns: { days: () => Promise.resolve([]) } },
    index: { indexer: { upsert: () => Promise.resolve(), remove: () => Promise.resolve() } },
    ...fakes,
  });
  const built = fnsModule({ hub: r.hub, peers: peers(systemLinkSpec), hubActor: ActorId.parse('act_hub'), systemTokens: new JwtSystemTokens({ secret: 'x'.repeat(32), ttl: 60_000 }) });
  return { r, built, fns, handlers: handlersOf(built.linkPlugins?.[0]) };
}

describe('the fns module asking a kind for a cost', () => {
  it('asks the kind\'s connected system, with the fn\'s payload and args', async () => {
    const asked: unknown[] = [];
    const { built, fns } = await world({
      link: { connections: { connection: () => connected((endpoint, request) => { asked.push({ endpoint, request }); return Promise.resolve({ estimate: { min: 1, typical: 2, max: 3, basis: 'payload', runs: 0 } }); }) } },
    });
    const quote = { ...fnRecord('shop/quote_a', 'shop/quote', { payload: { query: 'SELECT 1' } }), stats: { ...noFnStats(), averageCost: 0.1 } };
    fns.set(quote.name, quote);
    const facts = await built.services.facts.facts(quote.name, { id: 7 });
    expect(facts.cost).toEqual({ min: 1, typical: 2, max: 3, basis: 'payload', runs: 0 });
    expect(asked).toEqual([{ endpoint: 'estimate', request: { kind: 'shop/quote', payload: { query: 'SELECT 1' }, args: { id: 7 } } }]);
  });

  it('leaves it to the estimators after when the kind\'s system is not connected', async () => {
    const { built, fns } = await world({ link: { connections: { connection: () => undefined } } });
    const quote = { ...fnRecord('shop/quote_b', 'shop/quote', { limits: { cost: 0.5 } }), stats: { ...noFnStats(), averageCost: 0.1 } };
    fns.set(quote.name, quote);
    expect((await built.services.facts.facts(quote.name)).cost).toEqual({ min: 0.5, typical: 0.5, max: 0.5, basis: 'payload', runs: 0 });
  });

  it('logs a system that fails to answer and falls back', async () => {
    const { r, built, fns } = await world({
      link: { connections: { connection: () => connected(() => Promise.reject(new Error('gone away'))) } },
    });
    const quote = { ...fnRecord('shop/quote_c', 'shop/quote'), stats: { ...noFnStats(), averageCost: 0.1 } };
    fns.set(quote.name, quote);
    expect((await built.services.facts.facts(quote.name)).cost.basis).toBe('unknown');
    expect(r.records.find((record) => record.msg === 'fns.estimate.failed')).toMatchObject({ system: 'shop', kind: 'shop/quote' });
  });
});

describe('the fns module\'s work hooks', () => {
  it('gates runs, catches up on fns stored before and follows catalog changes until stopped', async () => {
    const gated: unknown[] = [];
    const { r, built, fns } = await world({ execution: { runs: { gateWith: (gate) => { gated.push(gate); } } } });
    const before = fnRecord('shop/old', 'native');
    fns.set(before.name, before);
    await r.store.table('fns').put(before);
    await built.hooks?.work?.up?.();
    expect(gated).toEqual([built.services.gate]);
    for (let i = 0; i < 50 && (await r.store.table('fnFacts').get(before.name)) === undefined; i++) await settle(5);
    expect((await r.store.table('fnFacts').get(before.name))?.mode).toBeDefined();
    for (let i = 0; i < 50 && !r.records.some((record) => record.msg === 'fns.catch-up'); i++) await settle(5);
    expect(r.records.find((record) => record.msg === 'fns.catch-up')).toMatchObject({ fns: 1 });

    const added = fnRecord('shop/new', 'native');
    fns.set(added.name, added);
    r.bus.publish('catalog.changed', { fns: [added], removed: [before.name], added: [added.name] });
    for (let i = 0; i < 50 && (await r.store.table('fnFacts').get(added.name)) === undefined; i++) await settle(5);
    expect(await r.store.table('fnFacts').get(added.name)).toBeDefined();
    for (let i = 0; i < 50 && (await r.store.table('fnFacts').get(before.name)) !== undefined; i++) await settle(5);
    expect(await r.store.table('fnFacts').get(before.name)).toBeUndefined();

    await built.hooks?.work?.pre?.();
    const later = fnRecord('shop/later', 'native');
    fns.set(later.name, later);
    r.bus.publish('catalog.changed', { fns: [later], removed: [], added: [later.name] });
    await settle(20);
    expect(await r.store.table('fnFacts').get(later.name)).toBeUndefined();
  });

  it('logs a catch-up that fails', async () => {
    const { r, built } = await world({ execution: { runs: { gateWith: () => undefined } }, catalog: { fn: () => Promise.reject(new Error('catalog down')) } });
    await r.store.table('fns').put(fnRecord('shop/broken', 'native', { deps: [q('shop/dep')] }));
    await built.hooks?.work?.up?.();
    for (let i = 0; i < 50 && !r.records.some((record) => record.msg === 'fns.catch-up.failed'); i++) await settle(5);
    expect(r.records.find((record) => record.msg === 'fns.catch-up.failed')).toMatchObject({ level: 'warn' });
    r.bus.publish('catalog.changed', { fns: [fnRecord('shop/x', 'native', { deps: [q('shop/dep')] })], removed: [], added: [] });
    for (let i = 0; i < 50 && !r.records.some((record) => record.msg === 'fns.follow.failed'); i++) await settle(5);
    expect(r.records.some((record) => record.msg === 'fns.follow.failed')).toBe(true);
    await built.hooks?.work?.pre?.();
  });
});

describe('the fns module on the system link', () => {
  it('searches as the person of the system\'s own run, as the system without one, and refuses a system with no actor', async () => {
    const { r, handlers } = await world();
    await r.store.table('systems').put(systemRow('shop', 'connected'));
    await r.store.table('runs').insert(makeRun({ id: RunId.parse('run_own'), fn: q('shop/find'), turn: 'trn_1', actor: ADA }));
    await r.store.table('runs').insert(makeRun({ id: RunId.parse('run_theirs'), fn: q('other/find'), turn: 'trn_2', actor: ADA }));
    const query = { systems: [SHOP], items: ['fn'] as const };
    await expect(handlers['searchFns']?.(payload({ ...query, run: RunId.parse('run_own') }))).resolves.toEqual({ items: [] });
    await expect(handlers['searchFns']?.(payload({ ...query, run: RunId.parse('run_theirs') }))).resolves.toEqual({ items: [] });
    await expect(handlers['searchFns']?.(payload(query))).resolves.toEqual({ items: [] });
    await expect(handlers['searchFns']?.(payload(query, { system: OTHER, instance: MAIN_INSTANCE, boot: 'b2' }))).rejects.toMatchObject({ status: 404 });
  });

  it('pages a fn\'s examples, and patches the system\'s own fn\'s runtime examples', async () => {
    const { r, handlers, fns } = await world();
    await r.store.table('systems').put(systemRow('shop', 'connected'));
    const find = fnRecord('shop/find', 'native');
    fns.set(find.name, find);
    await expect(handlers['examples']?.(payload({ fn: 'find', upsert: [{ key: 'a', args: { q: 'tea' } }], remove: [] }))).resolves.toEqual({ added: 1, removed: 0 });
    await expect(handlers['fnExamples']?.(payload({ fn: find.name }))).resolves.toMatchObject({ fn: find.name, total: 1, items: [{ args: { q: 'tea' } }] });
    await expect(handlers['examples']?.(payload({ fn: 'find', upsert: [], remove: ['a'] }))).resolves.toEqual({ added: 0, removed: 1 });
    await expect(handlers['fnExamples']?.(payload({ fn: q('shop/none') }))).rejects.toMatchObject({ status: 404 });
  });
});

describe('the fns module\'s search', () => {
  it('keeps the fns whose registry effects meet the query\'s, by name', async () => {
    const { r, built, fns } = await world({ contextor: { views: { view: () => Promise.resolve(undefined) } } });
    const facts = { system: SHOP, kind: 'native' as const, mode: 'write' as const, reads: [], writes: [], uses: [], free: true, updatedAt: 1 };
    await r.store.table('fnFacts').put({ ...facts, fn: q('shop/make'), registry: [{ thing: 'fns', action: 'create', kind: q('shop/quote') }] });
    await r.store.table('fnFacts').put({ ...facts, fn: q('shop/plain'), registry: [] });
    for (const name of ['shop/make', 'shop/plain']) fns.set(name, fnRecord(name, 'native'));
    const asker = { actor: ADA, access: await r.hub.access.scope(ADA), decide: false };
    const names = async (effects: Array<{ thing: 'fns'; action?: 'create' | 'remove'; kind?: QualifiedName }>) => (await built.services.search.search({ systems: [SHOP], items: ['fn'], effects }, asker)).items.map((hit) => hit.name);
    expect(await names([{ thing: 'fns' }])).toEqual(['shop/make']);
    // its hit says what it changes in the hub
    const hit = (await built.services.search.search({ systems: [SHOP], items: ['fn'], effects: [{ thing: 'fns' }] }, asker)).items[0];
    expect(hit?.mode).toBe('write');
    expect(hit?.effects).toMatch(/fns/i);
    expect(await names([{ thing: 'fns', action: 'create', kind: q('shop/quote') }])).toEqual(['shop/make']);
    expect(await names([{ thing: 'fns', action: 'remove' }])).toEqual([]);
    expect(await names([{ thing: 'fns', kind: q('shop/other') }])).toEqual([]);
  });
});
