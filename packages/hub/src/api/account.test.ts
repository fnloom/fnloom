/**
 * Your own account's sign-in hygiene on the real authenticator over a real store: changing your password (the current
 * one checked, the other devices signed out, this one kept), seeing the devices signed in to your account, and signing
 * one or all the others out; and a lost password set again from the data folder (`boot/reset-password.ts`).
 */
import { verifyJwt } from '@ayepi/auth/server';
import { describe, expect, it } from 'vitest';
import { AccessClaims, ActorId, CapabilitySet, type Tokens } from '@fnloom/core';
import { ACCESS_TOKEN, HubAuthenticator } from './auth.ts';
import { PeopleRules } from '../access/people.ts';
import { ScryptHasher } from './hash.ts';
import { RecordingBus, testStore } from '../testing.ts';
import { TEST_KEYS } from './testing/rig.ts';
import { resetPassword } from '../boot/reset-password.ts';

const HOUR = 3_600_000;
const admin = { email: 'admin@example.com', name: 'Admin', password: 'correct horse battery', device: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0' };

/** An authenticator with a bus that records, for one person unless `several`; `takeover` as an identity provider would set it. */
async function make(given: { readonly several?: boolean; readonly takeover?: boolean } = {}) {
  const store = await testStore();
  const clock = { now: 1_800_000_000_000 };
  const bus = new RecordingBus();
  const auth = new HubAuthenticator({
    store, bus, hasher: new ScryptHasher(10), secret: TEST_KEYS.jwtSecret, accessTtl: 900_000, refreshTtl: 24 * HOUR,
    people: new PeopleRules({ store, capabilities: new CapabilitySet(given.several === true ? ['people.manage'] : []) }), takeover: () => given.takeover ?? false,
    identity: { identity: () => Promise.resolve({ name: 'Harness', source: 'default' as const, version: '1.2.3' }) }, clock: () => clock.now,
  });
  const owner = await auth.createAdmin({ ...admin, setup: await auth.openSetup() ?? '' });
  if (owner === undefined) throw new Error('no owner');
  return { store, clock, bus, auth, owner };
}

/** Tokens from a sign-in that must have worked. */
function tokensOf(answer: Tokens | { readonly refused: string } | undefined): Tokens {
  if (answer === undefined || 'refused' in answer) throw new Error('no tokens');
  return answer;
}

const claimsOf = (tokens: Tokens): AccessClaims => AccessClaims.parse(verifyJwt(tokens.access, { secret: TEST_KEYS.jwtSecret, ...ACCESS_TOKEN }));

describe('changing your password', () => {
  it('checks the current one, then signs your other devices out and keeps this one', async () => {
    const { auth, bus, owner } = await make();
    const phone = tokensOf(await auth.signIn({ email: admin.email, password: admin.password, device: 'iPhone' }));
    const laptop = tokensOf(await auth.signIn({ email: admin.email, password: admin.password, device: 'Mac' }));

    await expect(auth.changePassword(claimsOf(laptop), { current: 'not it', password: 'a new password!' })).resolves.toEqual({ refused: 'wrong' });
    await expect(auth.signIn({ email: admin.email, password: admin.password, device: 'x' }).then(tokensOf)).resolves.toBeDefined();

    await expect(auth.changePassword(claimsOf(laptop), { current: admin.password, password: 'a new password!', from: '10.0.0.5' })).resolves.toEqual({ signedOut: 3 });
    // this device goes on; the others' tokens and refresh tokens stop at once
    await expect(auth.user(claimsOf(laptop))).resolves.toMatchObject({ id: owner.user.id });
    await expect(auth.user(claimsOf(phone))).resolves.toBeUndefined();
    await expect(auth.refresh(phone.refresh)).resolves.toBeUndefined();
    await expect(auth.refresh(owner.refresh)).resolves.toBeUndefined();
    await expect(auth.refresh(laptop.refresh)).resolves.toBeDefined();
    // only the new password signs in now
    await expect(auth.signIn({ email: admin.email, password: admin.password, device: 'x' })).resolves.toBeUndefined();
    await expect(auth.signIn({ email: admin.email, password: 'a new password!', device: 'x' }).then(tokensOf)).resolves.toBeDefined();

    expect(bus.of('access.ended')).toHaveLength(3);
    expect(bus.of('access.ended')).toContainEqual({ user: owner.user.id, session: claimsOf(phone).session, why: 'password changed' });
    expect(bus.of('access.ended').map((ended) => ended.session)).not.toContain(claimsOf(laptop).session);
    expect(bus.of('auth.password-changed')).toEqual([{ user: owner.user.id, signedOut: 3, from: '10.0.0.5' }]);
  });

  it('is refused with no password sign-in, while an admin acts as you, and once this sign-in has ended', async () => {
    // a provider takes over sign-in: only the owner keeps a password (break-glass), Bo has none to change
    const { auth, store, owner } = await make({ several: true, takeover: true });
    const bo = ActorId.parse('act_bo');
    await store.table('actors').insert({ id: bo, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: false });
    await store.table('credentials').insert({ user: bo, kind: 'password', secretHash: await new ScryptHasher(10).hash('bo password!'), createdAt: 1 });
    const boSignIn = await auth.signInAs(bo, 'phone');
    if (!('tokens' in boSignIn)) throw new Error('Bo is not signed in');
    const boTokens = boSignIn.tokens;
    await expect(auth.changePassword(claimsOf(boTokens), { current: 'bo password!', password: 'whatever new' })).resolves.toEqual({ refused: 'no-password' });
    await expect(auth.changePassword(claimsOf(owner), { current: admin.password, password: 'a new password!' })).resolves.toEqual({ signedOut: 0 });

    await store.table('authSessions').update(claimsOf(owner).session, { actingAs: bo });
    await expect(auth.changePassword(claimsOf(owner), { current: 'a new password!', password: 'another one!' })).resolves.toEqual({ refused: 'acting' });
    await expect(auth.signOutOtherDevices(claimsOf(owner))).resolves.toEqual({ refused: 'acting' });
    await expect(auth.signOutDevice(claimsOf(owner), claimsOf(owner).session)).resolves.toEqual({ refused: 'acting' });

    await auth.signOut(claimsOf(owner));
    await expect(auth.changePassword(claimsOf(owner), { current: 'a new password!', password: 'another one!' })).resolves.toEqual({ refused: 'signed-out' });
  });
});

describe('your signed-in devices', () => {
  it('lists yours that haven’t expired, the last seen first, this one marked', async () => {
    const { auth, clock, owner, store } = await make({ several: true });
    clock.now += HOUR;
    const phone = tokensOf(await auth.signIn({ email: admin.email, password: admin.password, device: 'iPhone' }));
    clock.now += HOUR;
    const laptop = tokensOf(await auth.signIn({ email: admin.email, password: admin.password, device: 'Mac' }));
    // someone else's sign-in never shows
    const bo = ActorId.parse('act_bo');
    await store.table('actors').insert({ id: bo, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: false });
    const boSignIn = await auth.signInAs(bo, 'Bo’s phone');
    expect('tokens' in boSignIn).toBe(true);

    const listed = await auth.signedInDevices(claimsOf(phone));
    expect(listed.map((device) => [device.device, device.current])).toEqual([['Mac', false], ['iPhone', true], [admin.device, false]]);
    expect(listed[1]).toMatchObject({ id: claimsOf(phone).session, signedInAt: 1_800_000_000_000 + HOUR, lastSeenAt: 1_800_000_000_000 + HOUR });

    // the first sign-in, never refreshed, is past the refresh lifetime a day later: it can't be used, so it isn't listed
    clock.now += 23 * HOUR;
    await auth.refresh(laptop.refresh);
    expect((await auth.signedInDevices(claimsOf(laptop))).map((device) => device.device)).toEqual(['Mac', 'iPhone']);
    expect(owner.user.id).toBe(claimsOf(laptop).actor);
  });

  it('signs one out (yours only), or every other one, ending its tokens and live events', async () => {
    const { auth, bus, owner, store } = await make({ several: true });
    const phone = tokensOf(await auth.signIn({ email: admin.email, password: admin.password, device: 'iPhone' }));
    const tablet = tokensOf(await auth.signIn({ email: admin.email, password: admin.password, device: 'iPad' }));
    const bo = ActorId.parse('act_bo');
    await store.table('actors').insert({ id: bo, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: false });
    const boSignIn = await auth.signInAs(bo, 'Bo’s phone');
    if (!('tokens' in boSignIn)) throw new Error('Bo is not signed in');

    // not yours: as if it weren't there
    await expect(auth.signOutDevice(claimsOf(owner), claimsOf(boSignIn.tokens).session)).resolves.toBeUndefined();
    await expect(auth.user(claimsOf(boSignIn.tokens))).resolves.toMatchObject({ id: bo });

    await expect(auth.signOutDevice(claimsOf(owner), claimsOf(phone).session)).resolves.toBe(1);
    await expect(auth.user(claimsOf(phone))).resolves.toBeUndefined();
    await expect(auth.refresh(phone.refresh)).resolves.toBeUndefined();
    await expect(auth.signOutDevice(claimsOf(owner), claimsOf(phone).session)).resolves.toBeUndefined();
    expect(bus.of('access.ended')).toEqual([{ user: owner.user.id, session: claimsOf(phone).session, why: 'signed out from another device' }]);

    await expect(auth.signOutOtherDevices(claimsOf(owner))).resolves.toBe(1);
    await expect(auth.user(claimsOf(tablet))).resolves.toBeUndefined();
    await expect(auth.user(claimsOf(owner))).resolves.toMatchObject({ id: owner.user.id });
    await expect(auth.user(claimsOf(boSignIn.tokens))).resolves.toMatchObject({ id: bo });
    await expect(auth.signOutOtherDevices(claimsOf(owner))).resolves.toBe(0);

    // signing this one out is signing out: told as an ordinary sign-out
    await expect(auth.signOutDevice(claimsOf(owner), claimsOf(owner).session)).resolves.toBe(1);
    await expect(auth.user(claimsOf(owner))).resolves.toBeUndefined();
    expect(bus.of('access.ended').at(-1)).toEqual({ user: owner.user.id, session: claimsOf(owner).session });
  });
});

describe('setting a lost password from the data folder', () => {
  it('sets the owner’s by default, or the person an email names, and signs all their devices out', async () => {
    const { auth, store, owner, clock } = await make({ several: true });
    const phone = tokensOf(await auth.signIn({ email: admin.email, password: admin.password, device: 'iPhone' }));
    const hasher = new ScryptHasher(10);

    const short = await resetPassword(store, { password: 'short', hasher, clock: () => clock.now });
    expect('refused' in short ? short.refused : '').toContain('at least 8');
    await expect(resetPassword(store, { email: 'nobody@example.com', password: 'a fine password', hasher, clock: () => clock.now })).resolves.toEqual({ refused: 'No one on this hub signs in as nobody@example.com.' });

    await expect(resetPassword(store, { password: 'a fine password', hasher, clock: () => clock.now })).resolves.toEqual({
      email: admin.email, name: 'Admin', owner: true, signedOut: 2, disabled: false, made: false,
    });
    await expect(auth.user(claimsOf(phone))).resolves.toBeUndefined();
    await expect(auth.user(claimsOf(owner))).resolves.toBeUndefined();
    await expect(auth.signIn({ email: admin.email, password: admin.password, device: 'x' })).resolves.toBeUndefined();
    await expect(auth.signIn({ email: admin.email, password: 'a fine password', device: 'x' }).then(tokensOf)).resolves.toBeDefined();

    // someone with no password yet (they signed in through a provider) is given one; turned off stays off
    const bo = ActorId.parse('act_bo');
    await store.table('actors').insert({ id: bo, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: true });
    await expect(resetPassword(store, { email: 'BO@example.com', password: 'bo’s new one', hasher, clock: () => clock.now })).resolves.toEqual({
      email: 'bo@example.com', name: 'Bo', owner: false, signedOut: 0, disabled: true, made: true,
    });
    await expect(store.table('credentials').get({ user: bo, kind: 'password' })).resolves.toMatchObject({ createdAt: clock.now });
    await expect(store.table('actors').get(bo)).resolves.toMatchObject({ disabled: true });
  });

  it('says so on a hub with no one yet', async () => {
    const store = await testStore();
    await expect(resetPassword(store, { password: 'a fine password', hasher: new ScryptHasher(10), clock: () => 1 })).resolves.toEqual({ refused: 'This hub has no account yet: open it in a browser to make one.' });
  });
});

describe('the admin made from the environment', () => {
  it('signs in no device: nobody holds its tokens, so no sign-in sits in the list', async () => {
    const store = await testStore();
    const auth = new HubAuthenticator({
      store, hasher: new ScryptHasher(10), secret: TEST_KEYS.jwtSecret, accessTtl: 900_000, refreshTtl: 24 * HOUR,
      identity: { identity: () => Promise.resolve({ name: 'Harness', source: 'default' as const, version: '1.2.3' }) }, clock: () => 1,
    });
    await expect(auth.bootstrap({ email: 'ada@example.com', password: 'from the environment' })).resolves.toBe(true);
    await expect(store.table('authSessions').count()).resolves.toBe(0);
    await expect(auth.signIn({ email: 'ada@example.com', password: 'from the environment', device: 'x' }).then(tokensOf)).resolves.toBeDefined();
  });
});
