/**
 * Context Review at its edges (`review.ts`): statuses skipped for items that are missing or not the person's to
 * decide; the Review list narrowed by system and group and paged; merges and "not a duplicate" refused for the same
 * item, a missing one or someone who neither owns nor manages them; links that stay where they are on a merge; and one
 * item's metadata view with its flags.
 */
import { QualifiedName, SystemName, type ContextRecord } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ALICE, BOB, resourcesRig } from '../resources/testing.ts';
import { metadataHash } from './metadata.ts';

const q = (name: string) => QualifiedName.parse(name);
const admin = { actor: ALICE, admin: true };

/** A context row the tests put straight in the store. */
function item(name: string, extra: Partial<ContextRecord> = {}): ContextRecord {
  const slash = name.indexOf('/');
  return {
    name: q(name), system: SystemName.parse(name.slice(0, slash)), status: 'active', stale: false, updatedAt: 1, lastModified: 1, mentions: { context: [], fns: [] },
    decl: { name: name.slice(slash + 1), description: `About ${name}`, content: `About ${name}.`, imports: [], fns: [], suggestFns: [], suggest: 'both', visible: 'both', tags: [] }, ...extra,
  };
}

describe('statuses and the Review list', () => {
  it('skip an item that is missing, and one only a manager of its group decides', async () => {
    const r = await resourcesRig({ owners: true });
    await r.store.table('context').put(item('fs/wait', { status: 'pending_approval' }));
    const result = await r.questions.review.setStatus({ names: [q('fs/none'), q('fs/wait')], action: 'approve' }, { actor: BOB });
    expect(result.skipped).toEqual([{ name: q('fs/none'), reason: 'there is no such context item' }, { name: q('fs/wait'), reason: 'only a manager of its group can do that' }]);
    const hide = await r.questions.review.setStatus({ names: [q('fs/wait')], action: 'hide' }, { actor: BOB });
    expect(hide.skipped[0]?.reason).toBe('only its owner or a manager of its group can do that');
    // without owners, someone who isn't an admin is told only an admin may
    const plain = await resourcesRig();
    await plain.store.table('context').put(item('fs/wait', { status: 'pending_approval' }));
    expect((await plain.questions.review.setStatus({ names: [q('fs/wait')], action: 'approve' }, { actor: BOB })).skipped[0]?.reason).toContain('only an admin');
  });

  it('narrows Review to systems and groups, and pages it', async () => {
    const r = await resourcesRig();
    for (let n = 0; n < 5; n++) await r.store.table('context').put(item(`fs/wait${String(n)}`, { status: 'pending_approval', updatedAt: n }));
    await r.store.table('context').put(item('web/wait', { status: 'pending_approval', updatedAt: 9 }));
    const first = await r.questions.review.review({ limit: 4 }, admin);
    expect(first.items.map((entry) => entry.item.name)).toEqual(['web/wait', 'fs/wait4', 'fs/wait3', 'fs/wait2']);
    expect(first.next).toBe('4');
    const next = await r.questions.review.review({ limit: 4, cursor: first.next }, admin);
    expect(next.items.map((entry) => entry.item.name)).toEqual(['fs/wait1', 'fs/wait0']);
    expect(next.next).toBeUndefined();
    expect((await r.questions.review.review({ systems: ['web'] }, admin)).items.map((entry) => entry.item.name)).toEqual(['web/wait']);
    expect((await r.questions.review.review({ groups: ['systems/web'] }, admin)).items.map((entry) => entry.item.name)).toEqual(['web/wait']);
    expect((await r.questions.review.review({ groups: ['nowhere'] }, admin)).counts.pending_approval).toBe(0);
  });

  it('shows a flag only to whoever decides it and may see the other item', async () => {
    const r = await resourcesRig({ owners: true });
    const mine = await r.context.remember({ text: 'Bins go out on Thursday night.', scope: 'user' }, { actor: BOB });
    const theirs = await r.context.remember({ text: 'Bins go out on Thursdays.', scope: 'user' }, { actor: ALICE });
    const record = await r.store.table('context').get(mine.name);
    if (record === undefined) throw new Error('no item');
    // flagged against an item Bob can't see: not his to decide
    await r.store.table('context').put({ ...record, duplicate: { of: theirs.name, reason: 'same', at: 5 } });
    expect((await r.questions.review.review({}, { actor: BOB })).counts.duplicate).toBe(0);
  });
});

describe('merges and duplicate flags', () => {
  it('refuse the same item twice, a missing one, and someone who neither owns nor manages both', async () => {
    const r = await resourcesRig({ owners: true });
    await r.store.table('context').put(item('fs/keep'));
    await r.store.table('context').put(item('fs/drop'));
    await expect(r.questions.review.merge({ keep: q('fs/keep'), drop: q('fs/keep') }, admin)).rejects.toMatchObject({ status: 422, code: 'SAME_ITEM' });
    await expect(r.questions.review.merge({ keep: q('fs/none'), drop: q('fs/drop') }, admin)).rejects.toMatchObject({ status: 404 });
    await expect(r.questions.review.merge({ keep: q('fs/keep'), drop: q('fs/none') }, admin)).rejects.toMatchObject({ status: 404 });
    await expect(r.questions.review.merge({ keep: q('fs/keep'), drop: q('fs/drop') }, { actor: BOB })).rejects.toMatchObject({ status: 403, code: 'NO_MANAGE' });
    const plain = await resourcesRig();
    await expect(plain.questions.review.notDuplicate({ name: q('fs/keep'), of: q('fs/drop') }, { actor: BOB })).rejects.toMatchObject({ status: 403, code: 'ADMIN_ONLY' });
    await expect(plain.questions.review.notDuplicate({ name: q('fs/keep'), of: q('fs/drop') }, admin)).rejects.toMatchObject({ status: 404 });
  });

  it('clear a duplicate flag for its owner or a manager, remembering the pair on both', async () => {
    const r = await resourcesRig({ owners: true });
    await r.store.table('context').put(item('fs/keep', { duplicate: { of: q('fs/drop'), reason: 'same', at: 1 } }));
    await expect(r.questions.review.notDuplicate({ name: q('fs/none'), of: q('fs/keep') }, admin)).rejects.toMatchObject({ status: 404 });
    await expect(r.questions.review.notDuplicate({ name: q('fs/keep'), of: q('fs/drop') }, { actor: BOB })).rejects.toMatchObject({ status: 403, code: 'NO_MANAGE' });
    // the other item is gone: the flag on this one still clears
    expect(await r.questions.review.notDuplicate({ name: q('fs/keep'), of: q('fs/drop') }, admin)).toEqual({ ok: true });
    const kept = await r.store.table('context').get(q('fs/keep'));
    expect(kept?.duplicate).toBeUndefined();
    expect(kept?.notDuplicates).toEqual([q('fs/drop')]);
  });

  it('leave links where they are when they point at the kept item, aren’t drawn by people or resources, or aren’t a relation one may draw', async () => {
    const r = await resourcesRig();
    await r.store.table('context').put(item('fs/keep'));
    await r.store.table('context').put(item('fs/drop'));
    await r.store.table('context').put(item('fs/other'));
    // from the kept item into the dropped one; the dropped one's own link into the kept one; a declared link; a mention whose text no longer names it
    await r.graph.author({ from: q('fs/keep'), to: { kind: 'context', name: q('fs/drop') }, relation: 'related', weight: 1, by: ALICE });
    await r.graph.author({ from: q('fs/drop'), to: { kind: 'context', name: q('fs/keep') }, relation: 'related', weight: 1, by: ALICE });
    r.graph.edges.set('declared', { from: q('fs/other'), to: { kind: 'context', name: q('fs/drop') }, toKey: 'context:fs/drop', relation: 'imports', weight: 1, source: 'declared', updatedAt: 0 });
    r.graph.edges.set('odd', { from: q('fs/other'), to: { kind: 'context', name: q('fs/drop') }, toKey: 'context:fs/drop', relation: 'mentions', weight: 1, source: 'authored', updatedAt: 0 });
    r.graph.edges.set('mention', { from: q('fs/other'), to: { kind: 'context', name: q('fs/drop') }, toKey: 'context:fs/drop', relation: 'mentions', weight: 0.5, source: 'mentioned', updatedAt: 0 });
    r.graph.edges.set('gone', { from: q('fs/gone'), to: { kind: 'context', name: q('fs/drop') }, toKey: 'context:fs/drop', relation: 'mentions', weight: 0.5, source: 'mentioned', updatedAt: 0 });
    r.graph.edges.set('own-odd', { from: q('fs/drop'), to: { kind: 'fn', name: q('fs/read') }, toKey: 'fn:fs/read', relation: 'mentions', weight: 1, source: 'resource', updatedAt: 0 });
    expect(await r.questions.review.moveLinks(q('fs/keep'), q('fs/drop'), ALICE)).toEqual({ links: 0, mentions: 0 });
  });
});

describe('an item’s metadata', () => {
  it('shows its question, flags, history and whether its metadata is stale; refuses a missing item', async () => {
    const r = await resourcesRig();
    await expect(r.questions.review.metadata(q('fs/none'), admin)).rejects.toMatchObject({ status: 404 });
    const base = item('fs/full', {
      decl: { ...item('fs/full').decl, question: 'What?', when: 'Always.' }, askedBy: 'person', validUntil: 50, statusReason: 'Fine.',
      duplicate: { of: q('fs/other'), reason: 'same', at: 1 }, contradiction: { of: q('fs/third'), reason: 'differs', at: 2 }, split: { into: [q('hub/part')] },
    });
    await r.store.table('context').put({ ...base, metadata: { contentHash: metadataHash(base), model: 'm', at: 1, fields: [] } });
    const view = await r.questions.review.metadata(q('fs/full'), admin);
    expect(view).toMatchObject({
      name: 'fs/full', question: 'What?', when: 'Always.', askedBy: 'person', validUntil: 50, statusReason: 'Fine.', metadataStale: false,
      duplicate: { of: 'fs/other' }, contradiction: { of: 'fs/third' }, notDuplicates: [], split: { into: ['hub/part'] }, statusHistory: [],
    });
    await r.store.table('context').put(item('fs/bare'));
    expect(await r.questions.review.metadata(q('fs/bare'), admin)).toMatchObject({ name: 'fs/bare', metadataStale: false, notDuplicates: [] });
  });
});
