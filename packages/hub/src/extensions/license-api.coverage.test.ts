/**
 * Settings › License over the web API: the admin reads the license place (what runs, what is installed and why a
 * package wasn't loaded), enters and removes a license (the licenses are checked again each time), asks what the issuer
 * offers (with the problem in words when the service is down or answers an error), installs a release (the hub starts
 * again when it can) and starts the hub again. Without the license place, its calls answer that it isn't available.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client as apiClient, server, spec } from '@ayepi/core';
import { createPluginHost } from '@ayepi/plugin';
import { exportLicenseKey, hubWebSpec, signLicense, type HubWebSpec } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { rig, TEST_KEYS } from '../api/testing/rig.ts';
import { webPlugins } from '../api/web/index.ts';
import { memoryLog } from '../testing.ts';
import type { UpdateService } from '../updates/service.ts';
import { HubLicense, type LicenseFetch } from './hub-license.ts';
import type { HubLicenseParts } from './license-api.ts';

const NOW = Date.parse('2026-12-04T00:00:00Z');

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** The web API with Settings › License given `parts`, signed in as the admin. */
async function signedIn(parts: HubLicenseParts | undefined) {
  const r = await rig();
  const app = server(spec({ endpoints: {} }), []);
  const host = createPluginHost(app);
  for (const plugin of webPlugins(r.hub, { secret: TEST_KEYS.jwtSecret, sockets: app.ws, ...(parts === undefined ? {} : { hubLicense: parts }) })) await host.install(plugin);
  const client = apiClient<HubWebSpec>({ baseUrl: 'http://hub', manifest: hubWebSpec, validate: hubWebSpec, fetchImpl: (req) => app.fetch(req) });
  const tokens = await client.call('createAdmin', { email: 'admin@example.com', name: 'Admin', password: 'correct horse battery', setup: await r.hub.api.auth.openSetup() ?? 'none' });
  return { client, as: { headers: { authorization: `Bearer ${tokens.access}` } }, me: tokens.user.id };
}

/** An issuer key and a license it signed. */
async function issuer() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('not a key pair');
  const token = await signLicense({ customer: 'Small Team', seats: 10, capabilities: ['audit.export'], issued: '2026-12-01T00:00:00Z', expires: '9999-12-31T23:59:59Z' }, pair.privateKey);
  return { publicKey: await exportLicenseKey(pair.publicKey), token };
}

/** A stand-in update service: whether it can restart, and every restart asked for. */
function updates(canRestart: boolean): UpdateService & { restarts: string[] } {
  const restarts: string[] = [];
  const stand = { restarts, canRestart: () => canRestart, restart: (why: string) => { restarts.push(why); } };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin calls only canRestart and restart
  return stand as unknown as UpdateService & { restarts: string[] };
}

describe('Settings › License over the web API', () => {
  it('shows what runs and is installed, enters and removes a license (checking again), and says why the issuer offers nothing', async () => {
    const data = mkdtempSync(join(tmpdir(), 'fnloom-license-api-'));
    dirs.push(data);
    // two packages installed: one this hub loaded, one it skipped
    mkdirSync(join(data, 'extensions'), { recursive: true });
    writeFileSync(join(data, 'extensions', 'installed.json'), JSON.stringify([
      { name: 'example-pro', version: '0.1.0', released: '2026-12-01', fnloom: '>=0.9.0', sha256: 'a'.repeat(64), dir: 'example-pro@0.1.0', entry: 'hub/index.mjs', installedAt: 5 },
      { name: 'other-pro', version: '1.0.0', sha256: 'b'.repeat(64), dir: 'other-pro@1.0.0', entry: 'hub/index.mjs', installedAt: 6 },
    ]));
    const { publicKey, token } = await issuer();
    let answer: () => Promise<Response> = () => Promise.reject(new Error('offline'));
    const fetch: LicenseFetch = () => answer();
    const license = new HubLicense({ data, service: 'https://issuer.test/api/pro/', extraKeys: ` ${publicKey} ,`, revocations: false, version: '0.9.1', log: memoryLog().log, clock: () => NOW, fetch });
    await license.load();
    expect(license.keys).toContain(publicKey);
    license.attach({ running: () => [{ name: 'example-pro', version: '0.1.0' }], fromSettings: () => true, canRestart: () => true });
    license.loaded('example-pro', '0.1.0');
    license.skipped('other-pro', 'it runs on a newer fnloom');
    const rechecks: (boolean | undefined)[] = [];
    const { client, as } = await signedIn({ license, recheck: (force) => { rechecks.push(force); return Promise.resolve(); }, updates: updates(true) });

    const view = await client.call('hubLicense', {}, as);
    expect(view).toMatchObject({ fromSettings: true, canRestart: true, restartNeeded: false, revocationsOn: false, version: '0.9.1', running: [{ name: 'example-pro', version: '0.1.0' }] });
    expect(view.license).toBeUndefined();
    expect(view.installed.map((one) => [one.name, one.running, one.skipped])).toEqual([['example-pro', true, undefined], ['other-pro', false, 'it runs on a newer fnloom']]);

    // no license yet: nothing to ask the issuer about
    await expect(client.call('hubLicenseReleases', {}, as)).rejects.toMatchObject({ status: 409, code: 'NO_LICENSE' });
    const entered = await client.call('enterHubLicense', { license: token }, as);
    expect(entered.license).toMatchObject({ customer: 'Small Team', seats: 10, state: 'good', forever: true });
    expect(rechecks).toEqual([true]);

    // the service can't be reached, answers an error it explains, or one it doesn't
    expect((await client.call('hubLicenseReleases', {}, as)).problem).toContain('couldn’t be reached (offline)');
    answer = () => Promise.resolve(Response.json({ error: 'The license service is down for maintenance.' }, { status: 503 }));
    expect(await client.call('hubLicenseReleases', {}, as)).toEqual({ releases: [], problem: 'The license service is down for maintenance.' });
    answer = () => Promise.resolve(new Response('<html>oops</html>', { status: 500 }));
    expect((await client.call('hubLicenseReleases', {}, as)).problem).toBe('The license service answered 500.');
    answer = () => Promise.resolve(Response.json({ releases: [{ nonsense: true }] }));
    expect(await client.call('hubLicenseReleases', {}, as)).toEqual({ releases: [], problem: 'There is nothing to install for this license yet.' });
    await expect(client.call('installHubExtension', {}, as)).rejects.toMatchObject({ status: 409, code: 'NO_RELEASE' });

    await client.call('checkHubLicense', {}, as);
    expect(rechecks).toEqual([true, true]);
    const removed = await client.call('removeHubLicense', {}, as);
    expect(removed.license).toBeUndefined();
    expect(rechecks).toEqual([true, true, undefined]);

    // an install elsewhere (the loader) asks for a restart: the page says so
    license.restartWanted();
    expect((await client.call('hubLicense', {}, as)).restartNeeded).toBe(true);
  });

  it('starts the hub again after an install when it can, and when asked', async () => {
    const view = { fromSettings: false, running: [], installed: [], restartNeeded: true, canRestart: true, revocationsOn: true, version: '0.9.1' };
    const installs: [string | undefined, string][] = [];
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin calls only view and install
    const license = {
      view: () => Promise.resolve(view),
      install: (version: string | undefined, by: string) => { installs.push([version, by]); return Promise.resolve({ name: 'example-pro', version: version ?? '0.2.0' }); },
    } as unknown as HubLicense;
    const can = updates(true);
    const { client, as, me } = await signedIn({ license, recheck: () => Promise.resolve(), updates: can });
    await expect(client.call('installHubExtension', { version: '0.2.1' }, as)).resolves.toEqual(view);
    expect(installs).toEqual([['0.2.1', me]]);
    expect(can.restarts).toEqual(['installed example-pro 0.2.1']);
    await client.call('restartHub', {}, as);
    expect(can.restarts).toEqual(['installed example-pro 0.2.1', 'asked in Settings › License']);

    // a hub that can't start itself again installs and waits for someone to start it
    const cannot = updates(false);
    const other = await signedIn({ license, recheck: () => Promise.resolve(), updates: cannot });
    await other.client.call('installHubExtension', {}, other.as);
    expect(cannot.restarts).toEqual([]);
  });

  it('answers that Settings › License isn’t available on a hub without it', async () => {
    const { client, as } = await signedIn(undefined);
    await expect(client.call('hubLicense', {}, as)).rejects.toMatchObject({ status: 503, code: 'NO_LICENSE_PLACE' });
  });
});
