/**
 * Which context budgets a call counts against (`scope.ts`): the groups above some groups read by key, a group's
 * subtree (open when it holds a well-known parent whose children need no row), what a call's attribution and shares
 * reach, whether a budget covers it, and whether a share's group is under a target.
 */
import { describe, expect, it } from 'vitest';
import { ActorId, LimitScope, type AttributionShare, type ContextAttribution } from '@fnloom/core';
import { ReadCountingStore, testStore } from '../testing.ts';
import { contextReach, coversContext, groupReader, subtreeGroups, underGroup } from './scope.ts';

const ADA = ActorId.parse('act_ada');
const rule = { visibility: 'public' as const, with: [] };

async function tree() {
  const store = await testStore();
  const group = (id: string, parent?: string) => store.table('contextGroups').put({ id, name: id, ...(parent === undefined ? {} : { parent }), owner: ADA, view: rule, add: rule, manage: rule, createdBy: ADA, createdAt: 0, updatedAt: 0 });
  await group('grp_team', 'shared');
  await group('grp_pay', 'grp_team');
  await group('grp_other', 'documents');
  return store;
}

describe('context budget scopes', () => {
  it('read the groups above some groups by key, the well-known ones from their defaults', async () => {
    const counting = new ReadCountingStore(await tree());
    const groupOf = await groupReader(counting, ['grp_pay', '', 'grp_pay']);
    expect(groupOf('grp_pay')?.parent).toBe('grp_team');
    expect(groupOf('grp_team')?.parent).toBe('shared');
    expect(groupOf('shared')).toBeDefined();
    // a group off the lines read answers with its default, or nothing
    expect(groupOf('people/act_ada')?.parent).toBe('people');
    expect(groupOf('grp_unknown')).toBeUndefined();
    expect(counting.read('contextGroups')).toBe(2);
  });

  it('list a group’s subtree, open when it holds a well-known parent', async () => {
    const store = await tree();
    const team = await subtreeGroups(store, 'shared');
    expect([...team.ids].sort()).toEqual(['grp_pay', 'grp_team', 'shared']);
    expect(team.open).toBe(false);
    expect((await subtreeGroups(store, 'people')).open).toBe(true);
    expect((await subtreeGroups(store, 'systems')).open).toBe(true);
  });

  it('reach every group above what a call names and its sources, and a budget covers what it reaches', async () => {
    const groupOf = await groupReader(await tree(), ['grp_pay', 'grp_other']);
    const attribution: ContextAttribution = { op: 'crawl', group: 'grp_pay', source: 'src_a' };
    const shares: AttributionShare[] = [{ weight: 1 }, { group: 'grp_other', source: 'src_b', weight: 1 }, { group: '', source: '', weight: 1 }];
    const reach = contextReach(attribution, shares, groupOf);
    expect([...reach.groups].sort()).toEqual(['documents', 'grp_other', 'grp_pay', 'grp_team', 'shared']);
    expect([...reach.sources].sort()).toEqual(['src_a', 'src_b']);
    expect(contextReach(undefined, undefined, groupOf)).toEqual({ groups: new Set(), sources: new Set() });
    expect(coversContext({ scope: 'contextGroup', group: 'grp_team' }, reach)).toBe(true);
    expect(coversContext({ scope: 'contextGroup', group: 'people' }, reach)).toBe(false);
    expect(coversContext(LimitScope.parse({ scope: 'source', source: 'src_b' }), reach)).toBe(true);
    expect(coversContext({ scope: 'hub' }, reach)).toBe(false);
    expect(coversContext({ scope: 'contextGroup', group: 'grp_team' }, undefined)).toBe(false);
  });

  it('say whether a share’s group is under a target, remembering each answer', async () => {
    const groupOf = await groupReader(await tree(), ['grp_pay', 'grp_other']);
    const memo = new Map<string, boolean>();
    expect(underGroup('grp_pay', 'shared', groupOf, memo)).toBe(true);
    expect(underGroup('grp_other', 'shared', groupOf, memo)).toBe(false);
    expect(underGroup('', 'shared', groupOf, memo)).toBe(false);
    expect([...memo]).toEqual([['grp_pay', true], ['grp_other', false]]);
    // a remembered answer is given again as it was
    memo.set('grp_pay', false);
    expect(underGroup('grp_pay', 'shared', groupOf, memo)).toBe(false);
  });
});
