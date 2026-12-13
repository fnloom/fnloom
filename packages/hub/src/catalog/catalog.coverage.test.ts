/**
 * The catalog, the paths its main test leaves out: a fn's vault needs merged with its kind's, a part waiting in a
 * pending review is held while a removal is not, a switched-off part, a signature of a fn there is none of, and the
 * one-time indexing of fns stored before their index rows were kept.
 */
import { QualifiedName, SystemName, VaultNeed, type ContractChange } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { mergeNeeds, StoreCatalog } from './catalog.ts';
import { ADMIN, manifestFor, shop, systemRow } from './fixtures.ts';
import { RecordingBus, memoryLog, testStore } from '../testing.ts';

const q = (name: string) => QualifiedName.parse(name);
const SHOP = SystemName.parse('shop');

async function setup() {
  const store = await testStore();
  const { log, records } = memoryLog();
  const catalog = new StoreCatalog({ store, bus: new RecordingBus(), log, clock: () => 1_000, describer: { describe: () => Promise.resolve({ problems: ['no kinds here'] }) } });
  await catalog.importManifest(await manifestFor(shop));
  await store.table('systems').put(systemRow('shop', 'connected'));
  return { store, catalog, records };
}

describe('vault needs', () => {
  it('keep a fn\'s own over its kind\'s of the same name, and add the kind\'s others', () => {
    const own = VaultNeed.array().parse([{ name: 'token', secret: true }]);
    const found = VaultNeed.array().parse([{ name: 'token', secret: false }, { name: 'host', secret: false }]);
    expect(mergeNeeds(own, found)).toEqual([{ name: 'token', secret: true }, { name: 'host', secret: false }]);
  });
});

describe('availability of a part', () => {
  it('holds a part that waits in a pending review, never for one being removed, and follows its switch', async () => {
    const { store, catalog } = await setup();
    const hook = q('shop/products');
    expect(await catalog.availability(hook)).toBe(true);
    const review = (change: ContractChange['change']) => {
      const item: ContractChange = { section: 'mentions', name: hook, change, origin: 'contract' };
      return store.table('systemReviews').put({ system: SHOP, pending: { version: '1.0.1', hash: 'h', by: 'contract', changes: [item], since: 1 }, updatedAt: 1 });
    };
    await review('changed');
    expect(await catalog.availability(hook)).toEqual({ unavailable: 'held', detail: 'shop/products changed and waits for an admin to approve it' });
    await review('removed');
    expect(await catalog.availability(hook)).toBe(true);
    await store.table('itemSwitches').put({ system: SHOP, section: 'mentions', name: hook, by: ADMIN, at: 1 });
    expect(await catalog.availability(hook)).toEqual({ unavailable: 'disabled', detail: 'shop/products is switched off' });
  });
});

describe('signatures and indexes', () => {
  it('has no signature for a fn there is none of', async () => {
    const { catalog } = await setup();
    await expect(catalog.signature(q('shop/nope'))).rejects.toThrow('no fn shop/nope');
  });

  it('indexes fns stored before their index rows were kept, once', async () => {
    const { store, catalog, records } = await setup();
    const links = (await store.table('fnLinks').find({ limit: 500 })).items;
    const types = (await store.table('fnSignatureTypes').find({ limit: 500 })).items;
    expect(links.length + types.length).toBeGreaterThan(0);
    for (const row of links) await store.table('fnLinks').remove({ fn: row.fn, to: row.to, link: row.link });
    for (const row of types) await store.table('fnSignatureTypes').remove({ fn: row.fn, type: row.type });
    const fns = (await store.table('fns').find({ limit: 500 })).items.length;
    expect(await catalog.indexStoredFns()).toBe(fns);
    expect(records.find((r) => r.msg === 'catalog.fns.indexed')).toMatchObject({ fns });
    const again = [...(await store.table('fnLinks').find({ limit: 500 })).items, ...(await store.table('fnSignatureTypes').find({ limit: 500 })).items];
    expect(again.length).toBe(links.length + types.length);
    // the rows are there now: nothing to do
    expect(await catalog.indexStoredFns()).toBe(0);
  });
});
