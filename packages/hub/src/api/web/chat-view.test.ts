/**
 * A person's chat view preferences over the web API (plan 2026-12-08, Phase 3 items 2, 4 and 13): each person reads
 * and sets only their own, kept as their actor setting so another device of theirs gets the same.
 */
import { CHAT_VIEW_SETTING, mintId, type Tokens } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ScryptHasher } from '../hash.ts';
import { rig, severalPeople, testSettings, webRig } from '../testing/rig.ts';

describe('the chat view preference endpoints', () => {
  it('starts empty, keeps what a person sets for them alone, and refuses a value that does not fit', async () => {
    const r = await rig({}, testSettings(), { capabilities: severalPeople() });
    const web = await webRig(r);
    const admin = web.as(await web.admin());
    const id = mintId('actor');
    await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
    await r.store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
    const member: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });

    expect(await web.client.call('myChatView', {}, web.as(member))).toEqual({});
    const prefs = { cards: { group: 'collapsed' as const, 'fn:fs/bash': 'open' as const }, diffs: 'summary' as const, hideReasoning: true };
    expect(await web.client.call('setMyChatView', prefs, web.as(member))).toEqual(prefs);
    // a second sign-in (another device) reads the same
    const again: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });
    expect(await web.client.call('myChatView', {}, web.as(again))).toEqual(prefs);
    expect((await r.store.table('actorSettings').get({ setting: CHAT_VIEW_SETTING, actor: id }))?.value).toEqual(prefs);
    // the admin's are their own
    expect(await web.client.call('myChatView', {}, admin)).toEqual({});
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a value the schema refuses, on purpose
    await expect(web.client.call('setMyChatView', { diffs: 'sideways' } as never, admin)).rejects.toMatchObject({ status: 400 });
  });
});
