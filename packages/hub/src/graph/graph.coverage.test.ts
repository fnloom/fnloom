/**
 * More of the system graph (`graph.ts`) over two paired systems: a part an admin switched off or held for review shows
 * so on its node, types draw the types they refer to, a focus starts from a type, a kind, a system or an instance (and
 * from a node that is gone, nothing), and past the cap a system is its own node only.
 */
import { ActorId, QualifiedName, SystemName, type ContractChange, type GraphPage } from '@fnloom/core';
import { fn, g, kind, system, type } from '@fnloom/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openScope } from '../access/index.ts';
import { manifestFor } from '../catalog/fixtures.ts';
import { FakeSystem, linkRig, pairDirectly, type LinkRig } from '../link/rig.ts';
import { HubGraph } from './graph.ts';

const q = (name: string): QualifiedName => QualifiedName.parse(name);
const ADMIN = ActorId.parse('act_admin');

const Tag = type({ description: 'A tag.', shape: g.obj({ id: g.text() }), display: { label: 'Tag', title: 'id' } });
const notes = system('notes', { description: 'Notes.' }).with({ types: { Tag } }).with(({ types }) => ({
  types: { Note: type({ description: 'A note.', shape: g.obj({ id: g.text(), tag: types.Tag }), display: { label: 'Note', title: 'id' } }) },
  kinds: { saved: kind({ description: 'A saved note search.', applicability: 'When a search is kept.', payload: g.obj({ text: g.text() }) }) },
  fns: {
    read: fn({ description: 'Read a note.', args: g.obj({ id: g.text() }), returns: g.text(), effects: { mode: 'read' } }),
    wipe: fn({ description: 'Wipe every note.', args: g.obj({}), returns: g.bool(), effects: { mode: 'write' } }),
  },
}));
const tasks = system('tasks', { description: 'Tasks.' }).with({
  fns: { add: fn({ description: 'Add a task.', args: g.obj({ title: g.text() }), returns: g.bool(), effects: { mode: 'write' } }) },
});

let rig: LinkRig;
let graph: HubGraph;
const access = openScope(ADMIN);

beforeEach(async () => {
  rig = await linkRig();
  for (const contract of [notes, tasks]) {
    const fake = new FakeSystem(rig.app, contract.name, await manifestFor(contract));
    await pairDirectly(rig, fake);
    await fake.start();
  }
  await rig.store.table('fnTypes').put({ fn: q('notes/read'), type: q('notes/Note'), use: 'read' });
  graph = new HubGraph({ store: rig.store, catalog: rig.catalog, limit: 200 });
});
afterEach(() => rig.stop());

/** The note type refers to the tag type, as the catalog keeps a type that names another. */
const referToTag = async (): Promise<void> => { await rig.store.table('types').update(q('notes/Note'), { references: [q('notes/Tag')] }); };
const ids = (page: GraphPage): string[] => page.nodes.map((n) => n.id).sort();
const edges = (page: GraphPage): string[] => page.edges.map((e) => e.label).sort();
const node = (page: GraphPage, id: string) => page.nodes.find((n) => n.id === id);

describe('a system\'s parts as the admin left them', () => {
  it('marks a switched-off kind off and a part waiting for review pending (a removal is no node\'s)', async () => {
    await rig.store.table('itemSwitches').put({ system: SystemName.parse('notes'), section: 'kinds', name: 'notes/saved', by: ADMIN, at: 1 });
    const change: ContractChange = { section: 'types', name: 'notes/Note', change: 'changed', origin: 'contract' };
    const removed: ContractChange = { section: 'types', name: 'notes/Tag', change: 'removed', origin: 'contract' };
    await rig.store.table('systemReviews').put({ system: SystemName.parse('notes'), pending: { version: '2', hash: 'h', by: 'contract', changes: [change, removed], since: 1 }, updatedAt: 1 });
    const page = await graph.query({ systems: [SystemName.parse('notes')] }, access);
    expect(node(page, 'kind:notes/saved')?.facts).toMatchObject({ on: false, pending: false });
    expect(node(page, 'type:notes/Note')?.facts).toMatchObject({ on: true, pending: true });
    expect(node(page, 'type:notes/Tag')?.facts.pending).toBeUndefined();
  });

  it('draws the types a type refers to', async () => {
    await referToTag();
    const page = await graph.query({ systems: [SystemName.parse('notes')] }, access);
    expect(edges(page)).toContain('notes/Note refers to notes/Tag');
  });
});

describe('a focus', () => {
  it('starts from a type: its system, what it refers to and the fns that use it', async () => {
    await referToTag();
    const page = await graph.query({ focus: { node: 'type:notes/Note', hops: 1 } }, access);
    expect(ids(page)).toEqual(expect.arrayContaining(['type:notes/Note', 'system:notes']));
    expect(edges(page)).toEqual(expect.arrayContaining(['notes/Note refers to notes/Tag', 'notes/read reads notes/Note', 'notes/Note belongs to notes']));
  });

  it('starts from a kind: the fns made of it', async () => {
    await rig.store.table('fnFacts').put({ fn: q('notes/read'), system: SystemName.parse('notes'), kind: q('notes/saved'), mode: 'read', reads: [], writes: [], uses: [], free: true, registry: [], updatedAt: 1 });
    const page = await graph.query({ focus: { node: 'kind:notes/saved', hops: 2 } }, access);
    expect(ids(page)).toEqual(expect.arrayContaining(['kind:notes/saved', 'system:notes']));
    expect(page.edges.map((e) => [e.from, e.to])).toContainEqual(['fn:notes/read', 'kind:notes/saved']);
  });

  it('starts from a system or one of its instances: the system\'s part', async () => {
    const fromSystem = await graph.query({ focus: { node: 'system:tasks', hops: 1 } }, access);
    expect(ids(fromSystem)).toEqual(expect.arrayContaining(['system:tasks', 'fn:tasks/add']));
    const fromInstance = await graph.query({ focus: { node: 'instance:tasks/main', hops: 2 } }, access);
    expect(ids(fromInstance)).toEqual(expect.arrayContaining(['system:tasks', 'fn:tasks/add']));
  });

  it('finds nothing around a node that is gone, or one the asker may not see', async () => {
    expect((await graph.query({ focus: { node: 'fn:notes/none', hops: 1 } }, access)).nodes).toEqual([]);
    expect((await graph.query({ focus: { node: 'type:notes/None', hops: 1 } }, access)).nodes).toEqual([]);
    expect((await graph.query({ focus: { node: 'kind:notes/none', hops: 1 } }, access)).nodes).toEqual([]);
    expect((await graph.query({ focus: { node: 'context:notes/none', hops: 1 } }, access)).nodes).toEqual([]);
    const blind = { ...access, seesSystem: () => false, seesType: () => false, seesFn: () => false };
    expect((await graph.query({ focus: { node: 'system:tasks', hops: 1 } }, blind)).nodes).toEqual([]);
    expect((await graph.query({ focus: { node: 'type:notes/Note', hops: 1 } }, blind)).nodes).toEqual([]);
  });
});

describe('the cap', () => {
  it('keeps a system past the cap as its own node only', async () => {
    const page = await graph.query({ systems: [SystemName.parse('notes'), SystemName.parse('tasks')], limit: 2 }, access);
    expect(page.nodes.length).toBeLessThanOrEqual(2);
    expect(page.total.nodes).toBeGreaterThan(2);
  });
});
