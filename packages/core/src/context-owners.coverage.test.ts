/**
 * Context group levels at their edges: a group whose parent row is gone (it stands on its own rules, managed by no
 * one above it) and groups whose parents loop (the walk gives up, letting no one in through the loop).
 */
import { describe, expect, it } from 'vitest';
import { contextLevels, type ContextGroupRecord } from './context-owners.ts';
import { ActorId } from './primitives.ts';

const HUB = ActorId.parse('act_hub');
const OWNER = ActorId.parse('act_owner');
const ME = ActorId.parse('act_me');

const group = (id: string, fields: Partial<ContextGroupRecord> = {}): ContextGroupRecord => ({
  id, name: id, owner: OWNER, view: { visibility: 'public', with: [] }, add: { visibility: 'private', with: [] }, manage: { visibility: 'private', with: [] },
  createdBy: OWNER, createdAt: 1, updatedAt: 1, ...fields,
});

describe('contextLevels at its edges', () => {
  it('lets a person view a group whose parent row is gone, by its own rules, without anyone above managing it', () => {
    const rows = new Map([['notes', group('notes', { parent: 'gone' })]]);
    const level = contextLevels(rows, { actor: ME, admin: false, groups: new Set() }, HUB);
    expect(level('notes')).toBe('view');
    expect(contextLevels(rows, { actor: OWNER, admin: false, groups: new Set() }, HUB)('notes')).toBe('manage');
    expect(level('unknown')).toBeUndefined();
  });

  it('gives up on parents that loop, letting no one but managers in', () => {
    const rows = new Map([['a', group('a', { parent: 'b' })], ['b', group('b', { parent: 'a' })]]);
    const level = contextLevels(rows, { actor: ME, admin: false, groups: new Set() }, HUB);
    expect(level('a')).toBeUndefined();
    // asked again: the answer is remembered
    expect(level('a')).toBeUndefined();
    expect(contextLevels(rows, { actor: OWNER, admin: false, groups: new Set() }, HUB)('b')).toBe('manage');
    expect(contextLevels(rows, { actor: ME, admin: true, groups: new Set() }, HUB)('b')).toBe('manage');
  });
});
