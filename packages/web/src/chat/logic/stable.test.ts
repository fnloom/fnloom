import { describe, expect, it } from 'vitest';
import { Kept, keepItems, same } from './stable.ts';

describe('same', () => {
  it('looks into arrays and plain objects, never calling different values the same', () => {
    expect(same({ a: 1, b: ['x', { c: true }] }, { a: 1, b: ['x', { c: true }] })).toBe(true);
    expect(same({ a: 1, b: ['x', { c: true }] }, { a: 1, b: ['x', { c: false }] })).toBe(false);
    expect(same({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(same([1, 2], [1, 2, 3])).toBe(false);
    expect(same([1], { 0: 1 })).toBe(false);
    expect(same(Number.NaN, Number.NaN)).toBe(true);
  });

  it('calls only the very same object the same past its depth, and never looks inside a Map or a function', () => {
    const deep = { a: { b: { c: 1 } } };
    expect(same(deep, { a: { b: { c: 1 } } }, 2)).toBe(false);
    expect(same(deep, deep, 0)).toBe(true);
    expect(same(new Map([[1, 1]]), new Map([[1, 1]]))).toBe(false);
    const f = (): number => 1;
    expect(same({ f }, { f })).toBe(true);
    expect(same({ f }, { f: (): number => 1 })).toBe(false);
  });
});

describe('Kept', () => {
  it('keeps the object it had for a key while what it holds is the same', () => {
    const kept = new Kept<{ readonly n: number; readonly tags: readonly string[] }>();
    const first = kept.keep('a', { n: 1, tags: ['x'] });
    expect(kept.keep('a', { n: 1, tags: ['x'] })).toBe(first);
    const changed = kept.keep('a', { n: 2, tags: ['x'] });
    expect(changed).not.toBe(first);
    expect(changed.n).toBe(2);
    kept.retain(new Set());
    expect(kept.keep('a', { n: 2, tags: ['x'] })).not.toBe(changed);
  });
});

describe('keepItems', () => {
  it('keeps an item whose fields are the same values, comparing what it lists by identity', () => {
    const one = { id: 1 };
    const two = { id: 2 };
    const before = [{ key: 'a', messages: [one] }, { key: 'b', messages: [two] }];
    const next = keepItems(before, [{ key: 'a', messages: [one] }, { key: 'b', messages: [{ id: 2 }] }, { key: 'c', messages: [] }]);
    expect(next[0]).toBe(before[0]);
    // a message replaced by a new copy is a change, even with the same content
    expect(next[1]).not.toBe(before[1]);
    expect(next.map((item) => item.key)).toEqual(['a', 'b', 'c']);
  });
});
