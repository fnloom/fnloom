/**
 * Turning a context group off and removing one with everything in it: an off group's items (and its sub-groups', and
 * items added later) carry `groupOff`, so nothing offers, injects or searches them, until it is turned back on; a
 * removal counts first (the confirmation), is an admin's alone, takes items, sub-groups, history and index entries, and
 * is open for the hub's own groups only for a system that is no longer installed. Both are audited.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ActorId, QualifiedName, SystemName, contextOff, modelSeesContext, type ContextRecord, type UserActor } from '@fnloom/core';
import { ALICE, HUB_ACTOR, resourcesRig } from '../resources/testing.ts';
import type { Asking } from '../resources/index.ts';
import { AbsoluteRemoval } from '../sources/removal.ts';
import { GroupDeletion } from './delete.ts';
import { GROUPS_OFF } from '../store/group-off.ts';

type Rig = Awaited<ReturnType<typeof resourcesRig>>;

const ADMIN = ActorId.parse('act_admin');
const admin: Asking = { actor: ADMIN, admin: true };
const alice: Asking = { actor: ALICE };

function person(id: ActorId, name: string, role: UserActor['role'] = 'member'): UserActor {
  return { id, kind: 'user', name, email: `${name.toLowerCase()}@example.test`, role, about: '', createdAt: 0, disabled: false };
}

async function get(r: Rig, name: QualifiedName): Promise<ContextRecord> {
  const record = await r.store.table('context').get(name);
  if (record === undefined) throw new Error(`no ${name}`);
  return record;
}

let r: Rig;
let deletion: GroupDeletion;
const removedSources: string[] = [];
beforeEach(async () => {
  r = await resourcesRig({ owners: true });
  await r.store.table('actors').put(person(ALICE, 'Alice'));
  await r.store.table('actors').put(person(ADMIN, 'Ada', 'admin'));
  await r.store.table('actors').put({ id: HUB_ACTOR, kind: 'system', system: SystemName.parse('hub'), name: 'hub', about: '', createdAt: 0, disabled: false });
  removedSources.length = 0;
  const removal = new AbsoluteRemoval({ store: r.store, graph: () => r.graph, indexer: () => r.indexer, content: r.content, clock: r.clock, log: r.log });
  deletion = new GroupDeletion({
    store: r.store, log: r.log, owners: () => r.owners, removal: () => removal,
    sources: () => ({ remove: (id) => { removedSources.push(id); return Promise.resolve(); } }),
  });
});

describe('a group turned off', () => {
  it('keeps its items, and its sub-groups\', out of everything until it is turned on, new ones too', async () => {
    const team = await r.owners.addGroup({ name: 'Old project', parent: 'shared' }, admin);
    const kept = await r.context.remember({ text: 'The old build ran on Fridays.', scope: 'everyone', group: team.id }, admin);
    const elsewhere = await r.context.remember({ text: 'The office closes at six.', scope: 'everyone', group: 'shared' }, admin);

    const view = await r.owners.switchGroup({ id: team.id, on: false }, admin);
    expect(view).toMatchObject({ id: team.id, off: true });
    expect(await r.store.meta.get(GROUPS_OFF)).toBe(JSON.stringify([team.id]));
    const off = await get(r, kept.name);
    expect(off.groupOff).toBe(true);
    expect(contextOff(off)).toBe(true);
    expect(modelSeesContext(off)).toBe(false);
    // its own status is untouched, and other groups' items are not off
    expect(off.status).toBe('active');
    expect((await get(r, elsewhere.name)).groupOff).toBeUndefined();

    // what is added later, in it or in a sub-group made under it, is off at once
    const later = await r.context.remember({ text: 'The old deploy key lives in the vault.', scope: 'everyone', group: team.id }, admin);
    expect((await get(r, later.name)).groupOff).toBe(true);
    const sub = await r.owners.addGroup({ name: 'Notes', parent: team.id }, admin);
    const deep = await r.context.remember({ text: 'Notes of the old project.', scope: 'everyone', group: sub.id }, admin);
    expect((await get(r, deep.name)).groupOff).toBe(true);
    const tree = await r.owners.tree(admin);
    expect(tree.groups.find((one) => one.id === sub.id)).toMatchObject({ offAbove: 'Old project' });
    expect(tree.groups.find((one) => one.id === team.id)).toMatchObject({ off: true });

    // an item moved out is on again; renaming the group keeps it off
    await r.owners.move({ names: [later.name], group: 'shared' }, admin);
    expect((await get(r, later.name)).groupOff).toBeUndefined();
    await r.owners.updateGroup({ id: team.id, name: 'Older project' }, admin);
    expect((await get(r, kept.name)).groupOff).toBe(true);

    // on again: every item is back as its status says
    await r.owners.switchGroup({ id: team.id, on: true }, admin);
    expect((await get(r, kept.name)).groupOff).toBeUndefined();
    expect((await get(r, deep.name)).groupOff).toBeUndefined();
    expect(contextOff(await get(r, kept.name))).toBe(false);
    expect(await r.store.meta.get(GROUPS_OFF)).toBe('[]');
    // audited
    expect(r.bus.of('permission.changed').map((one) => one.change)).toEqual(expect.arrayContaining([
      { kind: 'context-group', group: team.id, action: 'switched-off' }, { kind: 'context-group', group: team.id, action: 'switched-on' },
    ]));
  });

  it('is only for its managers', async () => {
    const team = await r.owners.addGroup({ name: 'Admins only', parent: 'shared' }, admin);
    await expect(r.owners.switchGroup({ id: team.id, on: false }, alice)).rejects.toMatchObject({ status: 403 });
  });
});

describe('removing a group with everything in it', () => {
  it('says what goes first, then removes the group, its sub-groups and their items for good', async () => {
    const team = await r.owners.addGroup({ name: 'Gone project', parent: 'shared' }, admin);
    const sub = await r.owners.addGroup({ name: 'Gone notes', parent: team.id }, admin);
    const a = await r.context.remember({ text: 'Gone project fact one.', scope: 'everyone', group: team.id }, admin);
    const b = await r.context.remember({ text: 'Gone project fact two.', scope: 'everyone', group: sub.id }, admin);
    const stays = await r.context.remember({ text: 'Shared fact that stays.', scope: 'everyone', group: 'shared' }, admin);

    await expect(deletion.delete({ id: team.id, dryRun: true }, alice)).rejects.toMatchObject({ status: 403 });
    expect(await deletion.delete({ id: team.id, dryRun: true }, admin)).toEqual({ removed: false, groups: 2, items: 2, sources: 0, resources: 0 });
    // a dry run changes nothing
    expect(await r.store.table('context').get(a.name)).toBeDefined();

    expect(await deletion.delete({ id: team.id }, admin)).toMatchObject({ removed: true, groups: 2, items: 2 });
    expect(await r.store.table('context').get(a.name)).toBeUndefined();
    expect(await r.store.table('context').get(b.name)).toBeUndefined();
    expect(await r.store.table('contextChanges').count({ name: a.name })).toBe(0);
    expect(await r.store.table('contextGroups').get(team.id)).toBeUndefined();
    expect(await r.store.table('contextGroups').get(sub.id)).toBeUndefined();
    expect(await r.store.table('context').get(stays.name)).toBeDefined();
    // their index entries went with them
    expect(r.indexer.items.has(`context:${a.name}`) || r.indexer.items.has(`context:${b.name}`)).toBe(false);
    expect(r.bus.of('permission.changed').map((one) => one.change)).toContainEqual({ kind: 'context-group', group: team.id, action: 'deleted' });
  });

  it('refuses the hub\'s own groups, but cleans up a removed system\'s', async () => {
    await expect(deletion.delete({ id: 'shared', dryRun: true }, admin)).rejects.toMatchObject({ status: 422 });
    const gone = SystemName.parse('oldcal');
    const made = await r.context.remember({ text: 'How the old calendar worked.', scope: 'everyone', group: 'shared' }, admin);
    const item: ContextRecord = { ...await get(r, made.name), name: QualifiedName.parse('oldcal/guide'), system: gone, group: 'systems/oldcal' };
    await r.store.table('context').put(item);
    // its system is installed: its group stays
    await r.store.table('systems').put({ name: gone, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: '', actor: HUB_ACTOR } as never); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fields the check reads
    await expect(deletion.delete({ id: 'systems/oldcal', dryRun: true }, admin)).rejects.toMatchObject({ status: 422 });
    // removed: the tree offers it for clean-up, and it goes
    await r.store.table('systems').update(gone, { status: 'removed' });
    expect((await r.owners.tree(admin)).groups.find((one) => one.id === 'systems/oldcal')).toMatchObject({ orphaned: true, items: 1 });
    expect(await deletion.delete({ id: 'systems/oldcal' }, admin)).toMatchObject({ removed: true, items: 1 });
    expect(await r.store.table('context').get(item.name)).toBeUndefined();
    expect((await r.owners.tree(admin)).groups.find((one) => one.id === 'systems/oldcal')).toBeUndefined();
  });
});
