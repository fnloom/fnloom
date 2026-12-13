/**
 * People as their account page shows them: whether they sign in with a password, the identity providers they used
 * (with the email each gave), the groups they are in (a group a sign-in provider keeps marked synced), and whether
 * they are the hub's break-glass admin; actors that aren't people are left out.
 */
import { describe, expect, it } from 'vitest';
import { mintId, QualifiedName, type Actor } from '@fnloom/core';
import { rig, severalPeople, testSettings, webRig } from '../testing/rig.ts';
import { personViews } from './person-views.ts';

describe('personViews', () => {
  it('shows how each person signs in and their groups, and leaves other actors out', async () => {
    const r = await rig({}, testSettings(), { capabilities: severalPeople() });
    const web = await webRig(r);
    const admin = await web.admin();
    const me = admin.user.id;
    const member = mintId('actor');
    await r.store.table('actors').insert({ id: member, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 2, disabled: false });
    const team = mintId('actor');
    const synced = mintId('actor');
    await r.store.table('actors').insert({ id: team, kind: 'group', name: 'Team', about: '', createdAt: 1, disabled: false });
    await r.store.table('actors').insert({ id: synced, kind: 'group', name: 'Staff', about: '', createdAt: 1, disabled: false });
    await r.store.table('memberships').insert({ group: team, user: member, addedBy: me, addedAt: 1 });
    await r.store.table('memberships').insert({ group: synced, user: member, addedBy: me, addedAt: 1, provider: 'okta' });
    // a membership of an actor that is no group (or is gone) names no group
    await r.store.table('memberships').insert({ group: me, user: member, addedBy: me, addedAt: 1 });
    await r.store.table('externalIdentities').insert({ issuer: 'https://idp.example', sub: 's1', provider: 'okta', user: member, email: 'mem@idp.example', linkedAt: 1, lastSignInAt: 5 });
    await r.store.table('externalIdentities').insert({ issuer: 'https://other.example', sub: 's2', provider: 'other', user: member, linkedAt: 1, lastSignInAt: 6 });

    const actors = await Promise.all([me, member].map(async (id) => r.store.table('actors').get(id)));
    const agent: Actor = { id: mintId('actor'), kind: 'agent', name: 'Helper', about: '', fn: QualifiedName.parse('hub/chat'), createdAt: 1, disabled: false };
    const views = await personViews(r.hub, [...actors.filter((one): one is Actor => one !== undefined), agent]);
    expect(views).toHaveLength(2);
    const [mine, theirs] = views;
    expect(mine).toMatchObject({ id: me, breakGlass: true, password: true, identities: [], groups: [] });
    expect(theirs).toMatchObject({ id: member, breakGlass: false, password: false, disabled: false, createdAt: 2 });
    const anyLabel: unknown = expect.any(String);
    expect(theirs?.identities).toEqual(expect.arrayContaining([
      { provider: 'okta', label: anyLabel, email: 'mem@idp.example', lastSignInAt: 5 },
      { provider: 'other', label: anyLabel, lastSignInAt: 6 },
    ]));
    expect(theirs?.groups).toEqual(expect.arrayContaining([{ id: team, name: 'Team', synced: false }, { id: synced, name: 'Staff', synced: true }]));
    expect(theirs?.groups).toHaveLength(2);

    // the account page shows the signed-in person's own
    expect(await web.client.call('account', web.as(admin))).toMatchObject({ id: me, breakGlass: true, password: true });
  });
});
