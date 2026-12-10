/**
 * One-tap phone sign-in over the real web API: an admin makes a link (`createPhoneSignIn`), a phone redeems its token
 * (`redeemPhoneSignIn`) for a sign-in session of the admin's own. The token works once, stops working after
 * `PHONE_SIGN_IN_TTL`, and someone who isn't an admin can't make one.
 */
import { mintId, type Tokens } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ScryptHasher } from './hash.ts';
import { PHONE_SIGN_IN_TTL, PhoneSignIns } from './phone-sign-in.ts';
import { rig, severalPeople, testSettings, webRig } from './testing/rig.ts';

const phone = { headers: { 'user-agent': 'Phone browser' } };

describe('one-tap phone sign-in', () => {
  it('signs the admin in on the phone once, with a session of its own, and never again with the same link', async () => {
    const r = await rig();
    const web = await webRig(r);
    const admin = await web.admin();
    const made = await web.client.call('createPhoneSignIn', {}, web.as(admin));
    expect(made.token.length).toBeGreaterThanOrEqual(32);
    expect(made.expiresAt).toBe(r.now + PHONE_SIGN_IN_TTL);

    const signedIn = await web.client.call('redeemPhoneSignIn', { token: made.token }, phone);
    expect(signedIn.user.id).toBe(admin.user.id);
    expect(signedIn.refresh.split('.')[0]).not.toBe(admin.refresh.split('.')[0]);
    // the phone's tokens work, as its own sign-in
    expect(await web.client.call('me', web.as(signedIn))).toMatchObject({ id: admin.user.id });
    const sessions = await r.store.table('authSessions').find({ where: { user: admin.user.id }, limit: 10 });
    expect(sessions.items.map((s) => s.device)).toContain('Phone browser');

    // used once: the same link is refused
    await expect(web.client.call('redeemPhoneSignIn', { token: made.token }, phone)).rejects.toMatchObject({ status: 401 });
    // a made-up one too
    await expect(web.client.call('redeemPhoneSignIn', { token: 'not-a-real-token' }, phone)).rejects.toMatchObject({ status: 401 });
  });

  it('stops working once its time is up', async () => {
    const r = await rig();
    const web = await webRig(r);
    const admin = await web.admin();
    const made = await web.client.call('createPhoneSignIn', {}, web.as(admin));
    r.now += PHONE_SIGN_IN_TTL;
    await expect(web.client.call('redeemPhoneSignIn', { token: made.token }, phone)).rejects.toMatchObject({ status: 401 });
  });

  it('is made by admins only', async () => {
    const r = await rig({}, testSettings(), { capabilities: severalPeople() });
    const web = await webRig(r);
    await web.admin();
    const id = mintId('actor');
    await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
    await r.store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
    const member: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });
    await expect(web.client.call('createPhoneSignIn', {}, web.as(member))).rejects.toMatchObject({ status: 403 });
    await expect(web.client.call('createPhoneSignIn', {})).rejects.toMatchObject({ status: 401 });
  });

  it('refuses a link whose person was turned off before the phone used it', async () => {
    const r = await rig({}, testSettings(), { capabilities: severalPeople() });
    const web = await webRig(r);
    const admin = await web.admin();
    const made = await web.client.call('createPhoneSignIn', {}, web.as(admin));
    await r.store.table('actors').update(admin.user.id, { disabled: true });
    await expect(web.client.call('redeemPhoneSignIn', { token: made.token }, phone)).rejects.toMatchObject({ status: 401 });
  });
});

describe('the phone sign-in links', () => {
  it('keeps only so many waiting, dropping the oldest', () => {
    const links = new PhoneSignIns({ clock: () => 0 });
    const user = mintId('actor');
    const first = links.create(user);
    for (let i = 0; i < 60; i++) links.create(user);
    expect(links.take(first.token)).toBeUndefined();
    expect(links.take(links.create(user).token)).toBe(user);
  });
});
