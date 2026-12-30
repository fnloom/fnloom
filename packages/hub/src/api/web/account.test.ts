/**
 * Settings › Account's password and devices over the real web API (the browser's typed client into the hub's
 * plugins): changing the password (a wrong current one answers 403, never 401; tries are limited as sign-ins are; the
 * saved admin account of `fnloom start` follows), listing the signed-in devices with this one marked, and signing one
 * or the others out.
 */
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Tokens } from '@fnloom/core';
import type { HubEvents } from '../../bus.ts';
import { rig, testSettings, webRig } from '../testing/rig.ts';

const PASSWORD = 'correct horse battery';
const browser = (agent: string) => ({ headers: { 'user-agent': agent } });

/** A hub whose data folder is a fresh one (for `admin.json`), its web API, and the admin signed in on two more devices. */
async function signedIn() {
  const settings = testSettings();
  const data = mkdtempSync(join(tmpdir(), 'fnloom-account-'));
  const r = await rig({}, { ...settings, hubEnv: { ...settings.hubEnv, FNLOOM_DATA: data } });
  const web = await webRig(r);
  const admin = await web.admin();
  r.now += 60_000;
  const phone: Tokens = await web.client.call('signIn', { email: 'admin@example.com', password: PASSWORD }, browser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1'));
  r.now += 60_000;
  const laptop: Tokens = await web.client.call('signIn', { email: 'admin@example.com', password: PASSWORD }, browser('Mozilla/5.0 (Macintosh) Firefox/140.0'));
  const changed: Array<HubEvents['auth.password-changed']> = [];
  r.bus.subscribe('auth.password-changed', (event) => { changed.push(event); });
  return { r, web, data, admin, phone, laptop, changed };
}

describe('Settings › Account: password and devices', () => {
  it('changes the password, keeping this device and signing the others out, and the saved admin account follows', async () => {
    const { web, data, admin, phone, laptop, changed } = await signedIn();
    writeFileSync(join(data, 'admin.json'), JSON.stringify({ url: 'http://127.0.0.1:4300', email: 'Admin@Example.com', password: PASSWORD }), { mode: 0o644 });

    await expect(web.client.call('changePassword', { current: 'wrong one', password: 'brand new password' }, web.as(laptop))).rejects.toMatchObject({ status: 403, code: 'WRONG_PASSWORD' });
    await expect(web.client.call('changePassword', { current: PASSWORD, password: 'short' }, web.as(laptop))).rejects.toMatchObject({ status: 400 });
    expect(JSON.parse(readFileSync(join(data, 'admin.json'), 'utf8'))).toMatchObject({ password: PASSWORD });

    expect(await web.client.call('changePassword', { current: PASSWORD, password: 'brand new password' }, web.as(laptop))).toEqual({ signedOut: 2 });
    expect(await web.client.call('me', web.as(laptop))).toMatchObject({ email: 'admin@example.com' });
    await expect(web.client.call('me', web.as(phone))).rejects.toMatchObject({ status: 401 });
    await expect(web.client.call('me', web.as(admin))).rejects.toMatchObject({ status: 401 });
    await expect(web.client.call('signIn', { email: 'admin@example.com', password: PASSWORD })).rejects.toMatchObject({ status: 401 });
    expect(await web.client.call('signIn', { email: 'admin@example.com', password: 'brand new password' })).toMatchObject({ user: { email: 'admin@example.com' } });
    expect(changed.map(({ user, signedOut }) => ({ user, signedOut }))).toEqual([{ user: laptop.user.id, signedOut: 2 }]);
    expect(typeof changed[0]?.from).toBe('string');

    const saved = join(data, 'admin.json');
    expect(JSON.parse(readFileSync(saved, 'utf8'))).toEqual({ url: 'http://127.0.0.1:4300', email: 'Admin@Example.com', password: 'brand new password' });
    if (process.platform !== 'win32') expect(statSync(saved).mode & 0o777).toBe(0o600);
  });

  it('leaves a saved admin account for someone else alone', async () => {
    const { web, data, laptop } = await signedIn();
    const other = JSON.stringify({ url: 'http://127.0.0.1:4300', email: 'someone@example.com', password: 'theirs!!' });
    writeFileSync(join(data, 'admin.json'), other);
    expect(await web.client.call('changePassword', { current: PASSWORD, password: 'brand new password' }, web.as(laptop))).toEqual({ signedOut: 2 });
    expect(readFileSync(join(data, 'admin.json'), 'utf8')).toBe(other);
  });

  it('limits tries at the current password as sign-ins are, by account', async () => {
    const { web, laptop } = await signedIn();
    for (let i = 0; i < 10; i += 1) {
      await expect(web.client.call('changePassword', { current: `guess ${String(i)}`, password: 'brand new password' }, web.as(laptop))).rejects.toMatchObject({ status: 403 });
    }
    // past the account's tries even the right one waits
    await expect(web.client.call('changePassword', { current: PASSWORD, password: 'brand new password' }, web.as(laptop))).rejects.toMatchObject({ status: 429, code: 'TOO_MANY_TRIES' });
  });

  it('lists the devices signed in, this one marked, and signs one or every other one out', async () => {
    const { r, web, admin, phone, laptop } = await signedIn();
    const devices = await web.client.call('signedInDevices', {}, web.as(phone));
    expect(devices.map((device) => [device.device, device.current])).toEqual([
      ['Mozilla/5.0 (Macintosh) Firefox/140.0', false],
      [expect.stringContaining('iPhone'), true],
      [expect.any(String), false],
    ]);
    expect(devices[0]?.lastSeenAt).toBe(r.now);

    await expect(web.client.call('signOutDevice', { device: devices[2]?.id ?? admin.refresh }, web.as(phone))).resolves.toEqual({ signedOut: 1 });
    await expect(web.client.call('me', web.as(admin))).rejects.toMatchObject({ status: 401 });
    await expect(web.client.call('refresh', { refresh: admin.refresh })).rejects.toMatchObject({ status: 401 });
    // a sign-in that isn't there (or isn't yours) is not found
    await expect(web.client.call('signOutDevice', { device: devices[2]?.id ?? admin.refresh }, web.as(phone))).rejects.toMatchObject({ status: 404 });

    expect(await web.client.call('signOutOtherDevices', {}, web.as(phone))).toEqual({ signedOut: 1 });
    await expect(web.client.call('me', web.as(laptop))).rejects.toMatchObject({ status: 401 });
    expect((await web.client.call('signedInDevices', {}, web.as(phone))).map((device) => device.current)).toEqual([true]);
  });
});
