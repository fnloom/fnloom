/**
 * The words-only search rigs other tests build on: with no embedder connected nothing embeds, the list sources' search
 * stand-in refuses, and an fn and a context item indexed through the real indexer are found by their words, an fn
 * shared with everyone.
 */
import { IDS, SystemName } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { openScope } from '../access/index.ts';
import { FixtureCatalog } from '../chat/testing.ts';
import { testStore } from '../testing.ts';
import { contextItem, NO_EMBEDDERS, NO_FN_SEARCH, TEST_DOCUMENT, wordsFnSearch, wordsIndex } from './testing.ts';

const ME = IDS.actor.parse('act_me');
const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

describe('the words-only search rigs', () => {
  it('connect no embedder, and refuse a search where none is expected', async () => {
    expect(NO_EMBEDDERS.get(TEST_DOCUMENT)).toBeUndefined();
    expect(NO_EMBEDDERS.active()).toBeUndefined();
    expect(NO_EMBEDDERS.images()).toBeUndefined();
    let heard = false;
    const off = NO_EMBEDDERS.onChange(() => { heard = true; });
    off();
    expect(heard).toBe(false);
    await expect(NO_FN_SEARCH.search.search({ text: 'x' }, { actor: ME, access: openScope(ME) })).rejects.toThrow('this test has no search');
  });

  it('find an fn and a context item by their words, through the real indexer', async () => {
    const store = await testStore();
    const catalog = new FixtureCatalog();
    const fn = catalog.addFn('shop', { name: 'get_product', description: 'Get a product by its barcode' });
    const guide = catalog.addContext('shop', { name: 'returns', description: 'How refunds of a barcode scan work' });
    await store.table('context').put(guide);
    await wordsIndex(store, [{ kind: 'fn', key: fn.name, text: 'Get a product by its barcode', system: SystemName.parse('shop') }, contextItem(guide)]);
    const words = wordsFnSearch(store, catalog);
    stops.push(words.stop);
    const asker = { actor: ME, access: openScope(ME) };
    const fns = await words.search.search({ text: 'barcode', items: ['fn'] }, asker);
    expect(fns.items.map((hit) => hit.name)).toEqual(['shop/get_product']);
    const contexts = await words.search.search({ text: 'refunds', items: ['context'] }, asker);
    expect(contexts.items.map((hit) => hit.name)).toEqual(['shop/returns']);
    expect((await words.search.search({ text: 'nothingmatches', items: ['fn', 'context'] }, asker)).items).toEqual([]);
    await store.close();
  });
});
