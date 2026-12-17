/**
 * Which models pickers and searches offer: never a deprecated one (it may stop working) unless asked for, or kept
 * because it is the one chosen now.
 */
import { describe, expect, it } from 'vitest';
import { isDeprecatedModel, wantsDeprecated, withoutDeprecated } from './model-list.ts';

/** A model as the filter sees it: an id, and whether it is deprecated. */
type Model = { readonly id: string; readonly deprecated?: boolean };
const FRESH: Model = { id: 'fresh' };
const STALE: Model = { id: 'stale', deprecated: true };
const NOT: Model = { id: 'not', deprecated: false };

describe('deprecated models', () => {
  it('are told apart', () => {
    expect([FRESH, STALE, NOT].map(isDeprecatedModel)).toEqual([false, true, false]);
  });

  it('are left out by default, listed when asked, and kept when chosen', () => {
    expect(withoutDeprecated([FRESH, STALE, NOT])).toEqual([FRESH, NOT]);
    expect(withoutDeprecated([FRESH, STALE, NOT], { includeDeprecated: false })).toEqual([FRESH, NOT]);
    expect(withoutDeprecated([FRESH, STALE, NOT], { includeDeprecated: true })).toEqual([FRESH, STALE, NOT]);
    expect(withoutDeprecated([FRESH, STALE, NOT], { keep: (m) => m.id === 'stale' })).toEqual([FRESH, STALE, NOT]);
    expect(withoutDeprecated([FRESH, STALE, NOT], { keep: (m) => m.id === 'other' })).toEqual([FRESH, NOT]);
  });

  it('are wanted by a models query that asks for them or filters on them', () => {
    expect(wantsDeprecated({})).toBe(false);
    expect(wantsDeprecated({ includeDeprecated: false })).toBe(false);
    expect(wantsDeprecated({ includeDeprecated: true })).toBe(true);
    expect(wantsDeprecated({ filters: [{ field: 'provider', op: 'is', value: 'openai' }] })).toBe(false);
    expect(wantsDeprecated({ filters: [{ field: 'deprecated', op: 'is', value: true }] })).toBe(true);
  });
});
