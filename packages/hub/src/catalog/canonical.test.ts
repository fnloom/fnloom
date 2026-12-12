/** The fast canonical text gives exactly what the zod-checked one gave, and refuses what it refused. */
import { Json } from '@fnloom/core';
import { canonicalJson } from '@fnloom/sdk';
import { describe, expect, it } from 'vitest';
import { canonicalOf, jsonCanonicalOf } from './canonical.ts';

const old = (value: unknown): string => canonicalJson(Json.parse(value));
const oldJson = (value: unknown): string => canonicalJson(Json.parse(JSON.parse(JSON.stringify(value))));

const samples: unknown[] = [
  null, true, false, 0, -0, 1.5, -2e-7, 1e21, '', 'text with "quotes" and \n and ü', [], {},
  { b: 1, a: [1, 'x', null, { z: true, y: [] }], 'key "q"': { c: { d: 'e' } } },
  [{ b: 2, a: 1 }, [[]], 'x'],
  Object.assign(Object.create(null), { b: 1, a: 2 }),
];

describe('canonicalOf', () => {
  it('writes every JSON value exactly as canonicalJson(Json.parse(value)) did', () => {
    for (const value of samples) expect(canonicalOf(value)).toBe(old(value));
  });

  it('refuses what Json refused, the same way', () => {
    for (const value of [{ a: undefined }, [undefined], Number.NaN, Infinity, { a: new Date(0) }, () => 1, { a: 1n }]) {
      expect(() => canonicalOf(value)).toThrow();
      expect(() => old(value)).toThrow();
    }
  });

  it('keeps an object\'s text, and gives it again however it is reached', () => {
    const decl = { name: 'a', args: { name: 'any' } };
    const first = canonicalOf(decl);
    expect(canonicalOf({ list: [decl] })).toBe(old({ list: [decl] }));
    expect(canonicalOf(decl)).toBe(first);
  });
});

describe('jsonCanonicalOf', () => {
  it('writes what JSON would carry: fields set to undefined left out, undefined in a list as null', () => {
    const values: unknown[] = [...samples, { a: undefined, b: [undefined, 1], c: { d: undefined } }, { when: new Date(0), f: () => 1 }];
    for (const value of values) expect(jsonCanonicalOf(value)).toBe(oldJson(value));
  });

  it('matches for an object whose text was kept strictly', () => {
    const decl = { name: 'kept', tags: ['x'] };
    canonicalOf(decl);
    expect(jsonCanonicalOf({ fns: [decl], extra: undefined })).toBe(oldJson({ fns: [decl], extra: undefined }));
  });
});
