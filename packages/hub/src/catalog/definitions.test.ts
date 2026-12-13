/** Named types with everything they need (`definitions.ts`): dependencies first, unknown and unseen names as missing. */
import { QualifiedName, SystemName, type TypeRecord } from '@fnloom/core';
import type { Catalog } from './index.ts';
import { describe, expect, it } from 'vitest';
import { typeDefinitions } from './definitions.ts';

const record = (name: string): TypeRecord => ({
  name: QualifiedName.parse(name), system: SystemName.parse(name.split('/')[0] ?? 'shop'), description: name, def: { name: 'obj', props: {} }, display: { label: name }, references: [], updatedAt: 0,
});
const known = new Map([['shop/Price', record('shop/Price')], ['shop/Product', record('shop/Product')], ['vault/Secret', record('vault/Secret')]]);
const catalog: Pick<Catalog, 'typeClosure' | 'type'> = {
  // Product needs Price, so Price comes first
  typeClosure: (names) => Promise.resolve({
    order: [...new Set(names.flatMap((name): QualifiedName[] => (name === 'shop/Product' ? [QualifiedName.parse('shop/Price'), name] : known.has(name) ? [name] : [])))],
    missing: names.filter((name) => !known.has(name)),
  }),
  type: (name) => Promise.resolve(known.get(name)),
};

describe('type definitions', () => {
  it('gives every definition, dependencies first, with the names it doesn’t know', async () => {
    const found = await typeDefinitions(catalog, [QualifiedName.parse('shop/Product'), QualifiedName.parse('shop/Gone')]);
    expect(found.types.map((type) => type.name)).toEqual(['shop/Price', 'shop/Product']);
    expect(found.missing).toEqual(['shop/Gone']);
  });

  it('reads a type the asker may not see as missing', async () => {
    const found = await typeDefinitions(catalog, [QualifiedName.parse('shop/Product'), QualifiedName.parse('vault/Secret')], (type) => type.system !== 'vault');
    expect(found.types.map((type) => type.name)).toEqual(['shop/Price', 'shop/Product']);
    expect(found.missing).toEqual(['vault/Secret']);
  });
});
