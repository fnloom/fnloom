import { ActorId, QualifiedName, ResourceUri, SessionId, type AccessRecord, type Actor, type ContextGroupRecord, type ContextRecord, type ShareRule } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { FixtureCatalog } from '../chat/testing.ts';
import { contextRecord } from '../contextor/testing.ts';
import { StoreAccessService } from '../access/service.ts';
import { seesContextAs } from '../access/scope.ts';
import { CONTEXT_COLUMNS } from '../query/columns.ts';
import { ReadCountingStore, RecordingBus, testStore } from '../testing.ts';
import { ACCESS_GENERATION, rebuildGroupTree } from './context-tree.ts';
import { fillContextScope } from './derived.ts';
import type { HubStore } from './index.ts';
import { allRows } from './rows.ts';
import { contextVisible } from './visibility.ts';

const HUB = ActorId.parse('act_hub');
const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const CAL = ActorId.parse('act_cal');
const DOT = ActorId.parse('act_dot');
const TEAM = ActorId.parse('act_team');
const CREW = ActorId.parse('act_crew');
const PEOPLE = [ADA, BEN, CAL, DOT];

const person = (id: ActorId, role: 'admin' | 'member'): Actor => ({ id, kind: 'user', name: id, email: `${id}@x`, role, about: '', createdAt: 0, disabled: false });
const rule = (visibility: ShareRule['visibility'], ...with_: ActorId[]): ShareRule => ({ visibility, with: visibility === 'shared' ? with_ : [] });
const group = (id: string, fields: Partial<ContextGroupRecord> = {}): ContextGroupRecord => ({
  id, name: id, owner: HUB, view: rule('public'), add: rule('public'), manage: rule('private'), createdBy: HUB, createdAt: 0, updatedAt: 0, ...fields,
});

async function world(store: HubStore) {
  for (const actor of [person(ADA, 'admin'), person(BEN, 'member'), person(CAL, 'member'), person(DOT, 'member')]) await store.table('actors').insert(actor);
  await store.table('memberships').putAll([
    { group: TEAM, user: CAL, addedBy: ADA, addedAt: 0 }, { group: TEAM, user: DOT, addedBy: ADA, addedAt: 0 }, { group: CREW, user: BEN, addedBy: ADA, addedAt: 0 },
  ]);
  const access = new StoreAccessService({
    store, bus: new RecordingBus(), clock: () => 5, catalog: new FixtureCatalog(), hubActor: HUB, gate: () => Promise.resolve({ fn: () => undefined }),
    systemOf: () => undefined,
  });
  return access;
}

/** A tree with every kind of rule: public, private, shared with people and groups, owned by groups, nested, and well-known groups changed. */
const GROUPS: ContextGroupRecord[] = [
  group('shared'), group('documents', { view: rule('shared', TEAM) }),
  group('grp_open', { parent: 'shared' }),
  group('grp_team', { parent: 'shared', owner: TEAM, view: rule('private'), manage: rule('private') }),
  group('grp_team_sub', { parent: 'grp_team', view: rule('shared', DOT) }),
  group('grp_ben', { parent: 'shared', owner: BEN, view: rule('shared', CAL), manage: rule('private') }),
  group('grp_ben_sub', { parent: 'grp_ben', view: rule('public') }),
  group('grp_crew_manage', { parent: 'grp_team', view: rule('private'), manage: rule('shared', CREW) }),
  group('grp_orphan_child', { parent: 'grp_gone' }),
  group(`people/${CAL}`, { parent: 'people', owner: CAL, view: rule('shared', BEN), manage: rule('private') }),
  group('people', { manage: rule('shared', DOT) }),
  group('grp_under_ben_person', { parent: `people/${BEN}`, view: rule('public') }),
];

const HOMES = [...GROUPS.map((g) => g.id), 'plans', 'systems', 'systems/fs', `people/${ADA}`, `people/${BEN}`, `people/${DOT}`, 'grp_gone'];

/** Items in every home, owned by each person, a group or nobody, as memories of each scope, from resources, and a system's own. */
function items(): ContextRecord[] {
  const out: ContextRecord[] = [];
  let n = 0;
  const name = () => QualifiedName.parse(`hub/item_${n++}`);
  for (const home of HOMES) {
    for (const owner of [undefined, ADA, BEN, CAL, TEAM, CREW]) {
      out.push({ ...contextRecord(name()), group: home, ...(owner === undefined ? {} : { owner }) });
    }
    for (const author of [BEN, CAL]) {
      for (const scope of [{ to: 'everyone' as const }, { to: 'user' as const, user: DOT }, { to: 'session' as const, session: SessionId.parse('ses_one') }]) {
        out.push({ ...contextRecord(name(), { origin: { type: 'memory', scope, author } }), group: home });
      }
    }
    out.push({ ...contextRecord(name()), group: home, createdBy: CAL });
  }
  return out;
}

describe('who sees which context item, in SQL', () => {
  it('lists exactly what the scope checks one item at a time would keep, for every person and in a chat', async () => {
    const store = await testStore();
    const access = await world(store);
    await store.table('contextGroups').putAll([...GROUPS, group('grp_gone', { parent: 'shared' })]);
    // a group removed while items still name it: nobody but their owners sees them, in SQL and item by item
    await store.table('contextGroups').remove('grp_gone');
    // a resource root kept from everyone but Ada, named with an emoji (SQL counts its length in code points), and an
    // item's own access row from before groups decided who sees it
    const row = (target: AccessRecord['target'], key: string, sharing: AccessRecord['sharing']): AccessRecord => ({ key, target, sharing, scoped: true, setBy: ADA, updatedAt: 0 });
    await store.table('access').putAll([
      row({ kind: 'root', uri: 'fs://📁' }, 'root:fs://📁', { owner: ADA, visibility: 'private', with: [] }),
      row({ kind: 'root', uri: 'fs://📁/team' }, 'root:fs://📁/team', { owner: ADA, visibility: 'shared', with: [TEAM] }),
      row({ kind: 'context', context: QualifiedName.parse('hub/legacy') }, 'context:hub/legacy', { owner: ADA, visibility: 'shared', with: [CREW] }),
    ]);
    const made = (name: string, uri: string): ContextRecord => ({
      ...contextRecord(QualifiedName.parse(name), { origin: { type: 'resource', uri: ResourceUri.parse(uri), version: '1', copy: 'live' } }), group: 'shared',
    });
    await store.table('context').putAll([
      ...items(), made('hub/res_root', 'fs://📁'), made('hub/res_in', 'fs://📁/a.txt'), made('hub/res_team', 'fs://📁/team/b.txt'), made('hub/res_next', 'fs://📁x/c.txt'),
      { ...contextRecord(QualifiedName.parse('hub/legacy')), group: 'shared' },
    ]);
    const all = await allRows(store.table('context'));
    /** Every person's items by the SQL condition, against the per-item check. */
    const check = async (columns: boolean): Promise<void> => {
      for (const actor of PEOPLE) {
        for (const session of [undefined, SessionId.parse('ses_one')]) {
          const scope = await access.scope(actor);
          const viewer = scope.viewer;
          if (viewer === undefined) throw new Error('the scope has no viewer');
          const expected = all.filter((record) => seesContextAs(scope, record, session)).map((r) => r.name).sort();
          const found = await store.lists.find({
            table: 'context', fields: CONTEXT_COLUMNS, filters: [], sort: [], offset: 0, limit: 10_000, count: false,
            conditions: [{ sql: (dialect) => contextVisible(dialect, { ...viewer, session }) }],
          });
          expect({ actor, session, columns, names: found.items.map((r) => r.name).sort() }).toEqual({ actor, session, columns, names: expected });
        }
      }
    };
    // read from the scope columns (every row written now has them), then from the JSON of rows written before them
    await check(true);
    await store.table('context').updateWhere({}, { originType: undefined, memoryAuthor: undefined, memoryTo: undefined, memoryFor: undefined });
    expect(await store.table('context').count({ originType: { exists: true } })).toBe(0);
    await check(false);
    // the data step fills them again, and the rows read back as they were written
    expect(await fillContextScope(store)).toBe(all.length);
    expect(await store.table('context').count({ originType: { exists: true } })).toBe(all.length);
    expect(await allRows(store.table('context'))).toEqual(all);
  });

  it('keeps the tree up to date as groups are written, moved and removed, the same as making it again', async () => {
    const store = await testStore();
    await store.table('contextGroups').putAll(GROUPS);
    await store.table('contextGroups').update('grp_team', { parent: 'documents' });
    await store.table('contextGroups').update('grp_ben', { view: rule('private') });
    await store.table('contextGroups').remove('grp_open');
    await store.tx(async (tx) => { await tx.table('contextGroups').put(group('grp_new', { parent: 'grp_ben_sub' })); });
    const kept = { tree: await allRows(store.table('contextGroupTree')), grants: await allRows(store.table('contextGroupGrants')) };
    await rebuildGroupTree(store);
    const made = { tree: await allRows(store.table('contextGroupTree')), grants: await allRows(store.table('contextGroupGrants')) };
    expect(kept).toEqual(made);
    // a moved group's sub-groups walk through its new parent
    expect(made.tree.filter((l) => l.group === 'grp_team_sub').sort((a, b) => a.depth - b.depth).map((l) => l.ancestor)).toEqual(['grp_team_sub', 'grp_team', 'documents']);
    // a removed group keeps only its tombstone: one closed step, no grants
    expect(made.tree.filter((l) => l.group === 'grp_open' || l.ancestor === 'grp_open')).toEqual([{ group: 'grp_open', ancestor: 'grp_open', depth: 0, open: false }]);
    expect(made.grants.some((g) => g.group === 'grp_open')).toBe(false);
  });

  it('changes the access generation only when who sees or manages a group may have changed', async () => {
    const store = await testStore();
    await store.table('contextGroups').putAll(GROUPS);
    const generation = () => store.meta.get(ACCESS_GENERATION);
    const before = await generation();
    await store.table('contextGroups').update('grp_ben', { name: 'Ben\'s notes', about: 'Renamed.' });
    expect(await generation()).toBe(before);
    await store.table('contextGroups').update('grp_ben', { view: rule('private') });
    const viewed = await generation();
    expect(viewed).not.toBe(before);
    await store.table('contextGroups').update('grp_team_sub', { parent: 'grp_open' });
    expect(await generation()).not.toBe(viewed);
  });

  it('reads a person\'s scope without the tree, the groups or every rule', async () => {
    const base = await testStore();
    const access = await world(base);
    // 2,000 groups, each private to someone else, under a public parent: none is the person's
    await base.table('contextGroups').putAll(Array.from({ length: 2_000 }, (_, i) => group(`grp_${i}`, { parent: 'shared', owner: ADA, view: rule('private') })));
    const counting = new ReadCountingStore(base);
    const counted = new StoreAccessService({
      store: counting, bus: new RecordingBus(), clock: () => 5, catalog: new FixtureCatalog(), hubActor: HUB, gate: () => Promise.resolve({ fn: () => undefined }), systemOf: () => undefined,
    });
    const scope = await counted.scope(BEN);
    expect(scope.seesContext({ ...contextRecord(QualifiedName.parse('hub/x')), group: 'grp_7' })).toBe(false);
    expect(scope.seesContext({ ...contextRecord(QualifiedName.parse('hub/y')), group: 'shared' })).toBe(true);
    expect(counting.read('contextGroups')).toBe(0);
    // the groups kept from them are read as ids (one row of the tree each), not as groups with their rules
    expect(counting.read('contextGroupTree')).toBe(2_000);
    expect(access).toBeDefined();
    // kept while nothing that decides it changes: the next request reads none of it again
    counting.reset();
    await counted.scope(BEN);
    expect(counting.read('contextGroupTree') + counting.read('access')).toBe(0);
    // a group written (here, by another process on the same database) is seen at once
    await base.table('contextGroups').put(group('grp_7', { parent: 'shared', owner: ADA, view: rule('public') }));
    expect((await counted.scope(BEN)).seesContext({ ...contextRecord(QualifiedName.parse('hub/x')), group: 'grp_7' })).toBe(true);
    // and so is a membership
    await base.table('contextGroups').put(group('grp_8', { parent: 'shared', owner: TEAM, view: rule('private') }));
    expect((await counted.scope(BEN)).seesContext({ ...contextRecord(QualifiedName.parse('hub/x')), group: 'grp_8' })).toBe(false);
    await base.table('memberships').insert({ group: TEAM, user: BEN, addedBy: ADA, addedAt: 0 });
    expect((await counted.scope(BEN)).seesContext({ ...contextRecord(QualifiedName.parse('hub/x')), group: 'grp_8' })).toBe(true);
  });

  it('hides the items of a removed group from everyone but their owners, kept as one closed step', async () => {
    const store = await testStore();
    const access = await world(store);
    await store.table('contextGroups').putAll([group('grp_a', { parent: 'shared' }), group('grp_b', { parent: 'grp_a' })]);
    await store.table('contextGroups').remove('grp_a');
    expect((await allRows(store.table('contextGroupTree'))).filter((l) => l.group === 'grp_a')).toEqual([{ group: 'grp_a', ancestor: 'grp_a', depth: 0, open: false }]);
    const scope = await access.scope(BEN);
    expect(scope.seesContext({ ...contextRecord(QualifiedName.parse('hub/x')), group: 'grp_a' })).toBe(false);
    expect(scope.seesContext({ ...contextRecord(QualifiedName.parse('hub/x')), group: 'grp_a', owner: BEN })).toBe(true);
    // its sub-group stands on its own rules, as the levels read a missing parent
    expect(scope.seesContext({ ...contextRecord(QualifiedName.parse('hub/x')), group: 'grp_b' })).toBe(true);
    // made again from the groups and the items that name it, the same
    await store.table('context').put({ ...contextRecord(QualifiedName.parse('hub/y')), group: 'grp_a' });
    // (a well-known group stays in the tree once named, as an ancestor or not: it reads the same as its default)
    const made = async () => (await allRows(store.table('contextGroupTree'))).filter((l) => l.group.startsWith('grp_'));
    const kept = await made();
    await rebuildGroupTree(store);
    expect(await made()).toEqual(kept);
  });
});
