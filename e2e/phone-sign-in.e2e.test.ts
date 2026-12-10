/**
 * One-tap phone sign-in on the real stack: the admin makes a link (Settings › App's QR code), a "phone" with no
 * sign-in redeems its token for tokens of its own, which work; the same token is refused the second time, a made-up
 * one is refused, and nobody signed out can make one. (That a link stops working after its few minutes is checked
 * with a fake clock in `packages/hub/src/api/phone-sign-in.test.ts`.)
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { anonymous, type SignedIn } from '../scripts/hub-client.ts';
import { admin } from './kit.ts';

let me: SignedIn;

beforeAll(async () => { me = await admin(); });
afterAll(() => { me.close(); });

describe('one-tap phone sign-in', () => {
  it('signs a phone in once, as the admin who made the link', async () => {
    const phone = anonymous(inject('e2eHub').url);
    const made = await me.hub.call('createPhoneSignIn', {});
    expect(made.expiresAt).toBeGreaterThan(Date.now());
    const tokens = await phone.call('redeemPhoneSignIn', { token: made.token }, { transport: 'http' });
    expect(tokens.user.id).toBe(me.tokens.user.id);
    expect(tokens.refresh.split('.')[0]).not.toBe(me.tokens.refresh.split('.')[0]);
    expect(await phone.call('me', { headers: { authorization: `Bearer ${tokens.access}` }, transport: 'http' })).toMatchObject({ id: me.tokens.user.id });

    await expect(phone.call('redeemPhoneSignIn', { token: made.token }, { transport: 'http' })).rejects.toMatchObject({ status: 401 });
    await expect(phone.call('redeemPhoneSignIn', { token: 'made-up-token' }, { transport: 'http' })).rejects.toMatchObject({ status: 401 });
  });

  it('is never made for someone who isn’t signed in', async () => {
    const stranger = anonymous(inject('e2eHub').url);
    await expect(stranger.call('createPhoneSignIn', {}, { transport: 'http' })).rejects.toMatchObject({ status: 401 });
  });
});
