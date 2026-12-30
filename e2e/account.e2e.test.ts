/**
 * Your password and signed-in devices on the real stack: the admin signed in on two more "devices" sees all three,
 * this one marked; signing one out stops its tokens at once; changing the password (a wrong current one refused)
 * signs every other device out and only the new password signs in. The password goes back at the end, so the files
 * after this one sign in as before. (Setting a lost password from the data folder, `fnloom reset-password`, is tested
 * on real data folders in `packages/hub/src/boot/reset-password.test.ts`.)
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { anonymous, signIn, type SignedIn } from '../scripts/hub-client.ts';

const NEW_PASSWORD = 'e2e-a-new-password';
let laptop: SignedIn;
let phone: SignedIn;
let tablet: SignedIn;

beforeAll(async () => {
  const hub = inject('e2eHub');
  laptop = await signIn(hub.url, { email: hub.email, password: hub.password });
  phone = await signIn(hub.url, { email: hub.email, password: hub.password });
  tablet = await signIn(hub.url, { email: hub.email, password: hub.password });
});
afterAll(() => { for (const one of [laptop, phone, tablet]) one.close(); });

/** Whether a sign-in's access token still works, asked over HTTP with no refresh behind it. */
async function works(tokens: SignedIn['tokens']): Promise<boolean> {
  try {
    await anonymous(inject('e2eHub').url).call('me', { headers: { authorization: `Bearer ${tokens.access}` }, transport: 'http' });
    return true;
  } catch {
    return false;
  }
}

describe('your password and signed-in devices', () => {
  it('lists the devices signed in, this one marked, and signs one out at once', async () => {
    const devices = await laptop.hub.call('signedInDevices', {});
    const session = (tokens: SignedIn['tokens']): string => tokens.refresh.split('.')[0] ?? '';
    const ids = devices.map((device) => device.id);
    expect(ids).toEqual(expect.arrayContaining([session(laptop.tokens), session(phone.tokens), session(tablet.tokens)]));
    expect(devices.filter((device) => device.current).map((device) => device.id)).toEqual([session(laptop.tokens)]);

    expect(await laptop.hub.call('signOutDevice', { device: session(phone.tokens) })).toEqual({ signedOut: 1 });
    expect(await works(phone.tokens)).toBe(false);
    await expect(anonymous(inject('e2eHub').url).call('refresh', { refresh: phone.tokens.refresh }, { transport: 'http' })).rejects.toMatchObject({ status: 401 });
    expect(await works(laptop.tokens)).toBe(true);
  });

  it('changes the password, signing every other device out, and only the new one signs in', async () => {
    const hub = inject('e2eHub');
    await expect(laptop.hub.call('changePassword', { current: 'not the password', password: NEW_PASSWORD })).rejects.toMatchObject({ status: 403 });
    const changed = await laptop.hub.call('changePassword', { current: hub.password, password: NEW_PASSWORD });
    expect(changed.signedOut).toBeGreaterThanOrEqual(1);
    expect(await works(tablet.tokens)).toBe(false);
    expect(await works(laptop.tokens)).toBe(true);
    await expect(signIn(hub.url, { email: hub.email, password: hub.password })).rejects.toMatchObject({ status: 401 });
    const again = await signIn(hub.url, { email: hub.email, password: NEW_PASSWORD });
    again.close();

    // back to the suite's password; the sign-in just made is signed out with the rest
    expect((await laptop.hub.call('changePassword', { current: NEW_PASSWORD, password: hub.password })).signedOut).toBeGreaterThanOrEqual(1);
    expect((await laptop.hub.call('signedInDevices', {})).map((device) => device.current)).toEqual([true]);
    expect(await laptop.hub.call('signOutOtherDevices', {})).toEqual({ signedOut: 0 });
  });
});
