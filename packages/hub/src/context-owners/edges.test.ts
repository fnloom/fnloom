/**
 * Context owners at their edges (`service.ts`): what is refused and skipped, and why. Edits of an item that takes its
 * words elsewhere, of words that would leave it unfit, or of only options by someone who may only propose; moves and
 * hand-overs of items that are missing, already there or not theirs to give; hiding at once or as a proposal; groups
 * that are missing, well known or moved under themselves; reverting to a version that isn't kept; and proposals that
 * are missing, decided already or edited several at a time.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ActorId, ContextChangeId, ContextProposalId, personGroupId, QualifiedName, ResourceUri, SystemName, type ContextRecord, type UserActor } from '@fnloom/core';
import { contextRecord } from '../contextor/testing.ts';
import { ALICE, BOB, HUB_ACTOR, resourcesRig } from '../resources/testing.ts';
import type { Asking } from '../resources/index.ts';

type Rig = Awaited<ReturnType<typeof resourcesRig>>;

const ADMIN = ActorId.parse('act_admin');
const FAMILY = ActorId.parse('act_family');
const alice: Asking = { actor: ALICE };
const bob: Asking = { actor: BOB };
const admin: Asking = { actor: ADMIN };
const q = (name: string): QualifiedName => QualifiedName.parse(name);

function person(id: ActorId, name: string, role: UserActor['role'] = 'member'): UserActor {
  return { id, kind: 'user', name, email: `${name.toLowerCase()}@example.test`, role, about: '', createdAt: 0, disabled: false };
}

let r: Rig;
beforeEach(async () => {
  r = await resourcesRig({ owners: true });
  await r.store.table('actors').put(person(ALICE, 'Alice'));
  await r.store.table('actors').put(person(BOB, 'Bob'));
  await r.store.table('actors').put(person(ADMIN, 'Ada', 'admin'));
  await r.store.table('actors').put({ id: HUB_ACTOR, kind: 'system', system: SystemName.parse('hub'), name: 'hub', about: '', createdAt: 0, disabled: false });
  await r.store.table('actors').put({ id: FAMILY, kind: 'group', name: 'Family', about: '', createdAt: 0, disabled: false });
});

async function get(name: QualifiedName): Promise<ContextRecord> {
  const record = await r.store.table('context').get(name);
  if (record === undefined) throw new Error(`no ${name}`);
  return record;
}

/** Text holding these words, where a matcher sits inside an expected object. */
const containing = (text: string): unknown => expect.stringContaining(text);

const WORDS = 'Bins go out on Thursday night before nine.';

describe('edits', () => {
  it('refuse an item that is not there, one that takes its words from its system or resource, and words that leave it unfit', async () => {
    await expect(r.owners.edit({ name: q('memory/none'), text: WORDS }, alice)).rejects.toMatchObject({ status: 404 });
    await r.store.table('context').put(contextRecord(q('fs/guide')));
    await expect(r.owners.edit({ name: q('fs/guide'), text: WORDS }, admin)).rejects.toMatchObject({ status: 403, message: containing('its system (fs)') });
    await r.store.table('context').put(contextRecord(q('hub/doc'), { origin: { type: 'resource', uri: ResourceUri.parse('file://main/a.md'), version: 'v1', copy: 'live' } }));
    await expect(r.owners.edit({ name: q('hub/doc'), text: WORDS }, admin)).rejects.toMatchObject({ status: 403, message: containing('its resource') });
    const shared = await r.context.remember({ text: WORDS, scope: 'everyone' }, alice);
    await expect(r.owners.edit({ name: shared.name, text: 'x' }, alice)).rejects.toMatchObject({ status: 422, code: 'CONTEXT_UNFIT' });
  });

  it('take words through the caller’s own write when it gives one, and refuse options alone from someone who may only propose', async () => {
    const shared = await r.context.remember({ text: WORDS, scope: 'everyone' }, alice);
    const applied: string[] = [];
    expect(await r.owners.edit({ name: shared.name, text: `${WORDS} Always.` }, alice, (record) => { applied.push(record.name); return Promise.resolve(); })).toEqual({ name: shared.name, applied: true });
    expect(applied).toEqual([shared.name]);
    // the caller's write ran instead: the words are as they were
    expect((await get(shared.name)).decl.content).toBe(WORDS);
    expect((await r.owners.edit({ name: shared.name, tags: ['home'] }, bob)).applied).toBe(false);
    await expect(r.owners.edit({ name: shared.name }, bob)).rejects.toMatchObject({ status: 403, code: 'NO_EDIT' });
    // someone who can't see it: as if it weren't there
    const own = await r.context.remember({ text: WORDS, scope: 'user' }, alice);
    await expect(r.owners.edit({ name: own.name, text: `${WORDS} Mine.` }, bob)).rejects.toMatchObject({ status: 404 });
    await expect(r.owners.historyPage({ name: own.name }, bob)).rejects.toMatchObject({ status: 404 });
  });

  it('hide an item at once for its owner, and propose hiding it for anyone else who may add', async () => {
    const shared = await r.context.remember({ text: WORDS, scope: 'everyone' }, alice);
    const proposed = await r.owners.hideOrPropose(await get(shared.name), bob, 'Out of date.');
    expect(proposed.proposal).toBeDefined();
    expect((await get(shared.name)).status).toBe('active');
    expect(await r.owners.hideOrPropose(await get(shared.name), alice, 'Out of date.')).toEqual({});
    expect((await get(shared.name)).status).toBe('hidden');
    expect(await r.owners.sees(await get(shared.name), alice)).toBe(true);
  });
});

describe('moves and owners', () => {
  it('skip items that are missing, already in the group, or for a group the person can’t add to; propose what isn’t theirs', async () => {
    await expect(r.owners.move({ names: [q('memory/x')], group: 'grp_none' }, alice)).rejects.toMatchObject({ status: 404 });
    const mine = await r.context.remember({ text: WORDS, scope: 'everyone' }, alice);
    const own = await r.context.remember({ text: `${WORDS} Mine.`, scope: 'user' }, bob);
    const moved = await r.owners.move({ names: [q('memory/none'), mine.name, mine.name], group: 'shared' }, alice);
    expect(moved.skipped.map((one) => one.reason)).toEqual(['there is no such context item', 'it is in that group already']);
    // into a group Bob can't add to
    const cant = await r.owners.move({ names: [mine.name], group: personGroupId(ALICE) }, bob);
    expect(cant.skipped).toEqual([{ name: mine.name, reason: containing("you can't add context to") }]);
    const intoOwn = await r.owners.move({ names: [mine.name], group: personGroupId(BOB) }, bob);
    expect(intoOwn.proposed.map((one) => one.name)).toEqual([mine.name]);
    expect((await r.owners.move({ names: [own.name], group: 'shared' }, bob)).changed).toEqual([own.name]);
    expect((await get(own.name)).group).toBe('shared');
  });

  it('hand items over only to a person or group, skipping what is missing and what they own already, and propose what isn’t theirs', async () => {
    const mine = await r.context.remember({ text: WORDS, scope: 'everyone' }, alice);
    await expect(r.owners.setOwner({ names: [mine.name], owner: ActorId.parse('act_nobody') }, alice)).rejects.toMatchObject({ status: 404 });
    await expect(r.owners.setOwner({ names: [mine.name], owner: HUB_ACTOR }, alice)).rejects.toMatchObject({ status: 404 });
    const same = await r.owners.setOwner({ names: [mine.name, q('memory/none')], owner: ALICE }, alice);
    expect(same.skipped.map((one) => one.reason)).toEqual(['they own it already', 'there is no such context item']);
    // to a group: no level of its own to check
    expect((await r.owners.setOwner({ names: [mine.name], owner: FAMILY }, alice)).changed).toEqual([mine.name]);
    expect((await get(mine.name)).owner).toBe(FAMILY);
    const other = await r.context.remember({ text: `${WORDS} Again.`, scope: 'everyone' }, alice);
    const proposed = await r.owners.setOwner({ names: [other.name], owner: BOB }, bob);
    expect(proposed.proposed.map((one) => one.name)).toEqual([other.name]);
  });
});

describe('groups', () => {
  it('refuse a parent that is missing or not theirs, a well-known group renamed or moved, and a missing group', async () => {
    await expect(r.owners.addGroup({ name: 'Mine', parent: 'grp_none' }, alice)).rejects.toMatchObject({ status: 404 });
    await expect(r.owners.updateGroup({ id: 'grp_none', name: 'X' }, admin)).rejects.toMatchObject({ status: 404 });
    await expect(r.owners.updateGroup({ id: 'shared', name: 'Everyone' }, admin)).rejects.toMatchObject({ status: 422, code: 'WELL_KNOWN' });
    await expect(r.owners.updateGroup({ id: 'shared', about: 'What we all keep.' }, alice)).rejects.toMatchObject({ status: 403 });
    expect(await r.owners.updateGroup({ id: 'shared', about: 'What we all keep.' }, admin)).toMatchObject({ id: 'shared' });
    const top = await r.owners.addGroup({ name: 'Clubs' }, admin);
    const chess = await r.owners.addGroup({ name: 'Chess', parent: top.id }, admin);
    await expect(r.owners.updateGroup({ id: top.id, parent: 'grp_none' }, admin)).rejects.toMatchObject({ status: 404 });
    await expect(r.owners.updateGroup({ id: top.id, parent: chess.id }, admin)).rejects.toMatchObject({ status: 422, code: 'GROUP_CYCLE' });
    // a group's sweep and new-item status: set, kept, and cleared
    expect(await r.owners.updateGroup({ id: chess.id, sweep: { every: 7 }, newStatus: 'pending_approval' }, admin)).toMatchObject({ sweep: { every: 7 } });
    const kept = await r.owners.updateGroup({ id: chess.id, sweep: { options: {} } }, admin);
    expect(kept.sweep).toMatchObject({ every: 7 });
    const noEvery = await r.owners.updateGroup({ id: chess.id, sweep: { every: null } }, admin);
    expect(noEvery.sweep?.every).toBeUndefined();
    const cleared = await r.owners.updateGroup({ id: chess.id, sweep: null, newStatus: null }, admin);
    expect(cleared.sweep).toBeUndefined();
  });

  it('remove a group, moving its items and sub-groups to another, never into itself or a missing one', async () => {
    const top = await r.owners.addGroup({ name: 'Clubs' }, admin);
    const chess = await r.owners.addGroup({ name: 'Chess', parent: top.id }, admin);
    await expect(r.owners.removeGroup({ id: 'grp_none' }, admin)).rejects.toMatchObject({ status: 404 });
    await expect(r.owners.removeGroup({ id: top.id, moveTo: top.id }, admin)).rejects.toMatchObject({ status: 404 });
    await expect(r.owners.removeGroup({ id: top.id, moveTo: 'grp_none' }, admin)).rejects.toMatchObject({ status: 404 });
    expect(await r.owners.removeGroup({ id: top.id, moveTo: 'shared' }, admin)).toEqual({ removed: true, moved: 0 });
    expect((await r.store.table('contextGroups').get(chess.id))?.parent).toBe('shared');
  });
});

describe('history and proposals', () => {
  it('refuse a version that is not kept for the item, and a revert by someone who neither owns nor manages it', async () => {
    const shared = await r.context.remember({ text: WORDS, scope: 'everyone' }, alice);
    await expect(r.owners.revert({ name: shared.name, change: ContextChangeId.parse('cch_none') }, alice)).rejects.toMatchObject({ status: 404 });
    await r.owners.edit({ name: shared.name, text: `${WORDS} Later.` }, alice);
    const [latest] = (await r.owners.historyPage({ name: shared.name }, alice)).items;
    await expect(r.owners.revert({ name: shared.name, change: latest?.id ?? ContextChangeId.parse('cch_x') }, bob)).rejects.toMatchObject({ status: 403 });
  });

  it('skip proposals that are missing, not theirs to decide or decided already, and edit only one at a time', async () => {
    const shared = await r.context.remember({ text: WORDS, scope: 'everyone' }, alice);
    const proposed = await r.owners.edit({ name: shared.name, text: `${WORDS} Bob says.` }, bob);
    const id = proposed.proposal ?? ContextProposalId.parse('cpr_x');
    await expect(r.owners.decide({ ids: [id, ContextProposalId.parse('cpr_none')], decision: 'accept', edits: [] }, alice)).rejects.toMatchObject({ status: 422 });
    const notMine = await r.owners.decide({ ids: [id, ContextProposalId.parse('cpr_none')], decision: 'accept' }, bob);
    expect(notMine.skipped.map((one) => one.reason)).toEqual(['only its owner or a manager of its group can decide it', 'there is no such proposal']);
    // accepting only another item's fields leaves this one's out
    const partial = await r.owners.decide({ ids: [id], decision: 'accept', only: [{ name: q('memory/other'), fields: ['text'] }] }, alice);
    expect(partial.decided[0]).toMatchObject({ status: 'partial', applied: [] });
    const again = await r.owners.decide({ ids: [id], decision: 'reject', note: 'No.' }, alice);
    expect(again.skipped[0]?.reason).toBe('it is partial already');
  });
});
