/**
 * Which way a provider's sign-ins go: fnloom.com's list of providers (cached an hour, the last answer kept offline), a
 * provider it doesn't sign in to or a scope it doesn't allow, the admin's own app (then fnloom.com is never asked for
 * that provider), and switching between the two (the people who signed in the other way connect again).
 */
import { ActorId, SignInApp, SignInAppInput, SystemName, type Manifest, type SystemRecord } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { TEST_KEYS, testManifest } from '../api/testing/rig.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { connectionsEnv } from './env.ts';
import { OwnApps } from './own-apps.ts';
import { LISTING_TTL, ProviderSignIns } from './providers.ts';
import { seal } from './seal.ts';
import { StoreConnectionService } from './service.ts';

/** A text matching a pattern, for a matcher inside an object. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
/** A request's body as text (the tests send strings). */
const bodyText = (init: RequestInit | undefined): string => (typeof init?.body === 'string' ? init.body : '');

const SERVICE = 'https://relay.test/api/connect';
const ADMIN = ActorId.parse('act_admin');
const DRIVE = SystemName.parse('drive-files');
// drive.file: fnloom.com never asks Google for a restricted scope such as drive.readonly
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

/** fnloom.com's list: Google with the Drive scope; it can be taken offline. */
function relay() {
  const listed: Record<string, { scopes: string[] }> = { google: { scopes: ['openid', 'email', DRIVE_SCOPE] } };
  const asked: string[] = [];
  const state = { online: true, listed, asked };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    state.asked.push(url);
    if (!state.online) throw new Error('offline');
    if (url === `${SERVICE}/providers`) return Response.json({ service: 'fnloom-connect', version: 1, providers: state.listed });
    if (url.endsWith('/claim')) {
      const body = z.object({ handle: z.string(), key: z.string() }).parse(JSON.parse(bodyText(init)));
      return Response.json({ sealed: seal(JSON.stringify({ provider: 'google', accessToken: 'at', refreshToken: 'rt', expiresIn: 3600 }), body.key, 'google') });
    }
    return new Response('no', { status: 404 });
  };
  return { state, fetcher };
}

describe('fnloom.com\'s list of providers', () => {
  it('is read once an hour, kept when fnloom.com is offline, and says why a provider or scope can\'t go through it', async () => {
    const r = relay();
    let now = 0;
    const signIns = new ProviderSignIns({ service: SERVICE, clients: {} }, { fetch: r.fetcher, clock: () => now });
    expect(await signIns.ways('google', [DRIVE_SCOPE])).toEqual({ fnloom: true, hub: false });
    expect(await signIns.ways('google', ['https://www.googleapis.com/auth/gmail.readonly'])).toMatchObject({ fnloom: false, why: matching(/never signs in to Google with .*gmail.readonly \(a restricted scope\)/) });
    expect(await signIns.ways('google', ['https://www.googleapis.com/auth/calendar.readonly'])).toMatchObject({ fnloom: false, why: matching(/doesn't allow .*calendar.readonly for Google/) });
    expect(await signIns.ways('dropbox')).toMatchObject({ fnloom: false, why: 'fnloom.com doesn\'t sign in to Dropbox yet.' });
    expect(r.state.asked).toHaveLength(1);
    // offline: the last answer stands
    r.state.online = false;
    now += LISTING_TTL + 1;
    expect((await signIns.ways('google')).fnloom).toBe(true);
    // a hub that never reached it says so, and offers no fnloom.com sign-in
    const fresh = new ProviderSignIns({ service: SERVICE, clients: {} }, { fetch: r.fetcher, clock: () => now });
    expect(await fresh.ways('google')).toMatchObject({ fnloom: false, why: matching(/can't be reached/) });
    // turned off: never asked
    const off = new ProviderSignIns({ service: undefined, clients: {} }, { fetch: r.fetcher });
    const asked = r.state.asked.length;
    expect(await off.ways('google')).toMatchObject({ fnloom: false, why: matching(/FNLOOM_CONNECT_SERVICE=off/) });
    expect(r.state.asked).toHaveLength(asked);
  });
});

async function world() {
  const store = await testStore();
  const r = relay();
  const now = { at: 1_000 };
  const secrets = new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => now.at });
  const manifest: Manifest = { ...testManifest(DRIVE), sources: { 'google-drive': { label: 'Drive folder', about: 'A folder.', schedules: ['manual'], connect: { provider: 'google', scopes: [DRIVE_SCOPE] } } } };
  const row: SystemRecord = { name: DRIVE, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: 'h', actor: ADMIN };
  await store.table('systems').insert(row);
  const ownApps = new OwnApps({ store, secrets, clock: () => now.at });
  const tokenPosts: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://oauth2.googleapis.com/token') { tokenPosts.push(bodyText(init)); return Response.json({ access_token: 'own-at', refresh_token: 'own-rt', expires_in: 3600 }); }
    if (url.startsWith('https://openidconnect.googleapis.com')) return Response.json({ email: 'ada@example.com' });
    return r.fetcher(input, init);
  };
  const signIns = new ProviderSignIns({ service: SERVICE, clients: {} }, { fetch: fetcher, clock: () => now.at, ownApps: () => ownApps.clients() });
  const service = new StoreConnectionService({
    store, secrets, bus: new RecordingBus(), log: memoryLog().log, clock: () => now.at, settings: connectionsEnv.parse(), hubUrl: 'http://127.0.0.1:4310',
    catalog: { manifest: (name) => Promise.resolve(name === DRIVE ? manifest : undefined), check: () => Promise.resolve([]), fn: () => Promise.resolve(undefined) },
    link: { connection: () => undefined }, signIns, ownApps,
  });
  return { store, r, service, signIns, tokenPosts };
}

/** Sign Ada's browser in for the Drive kind the default way, all the way through the callback. */
async function signIn(w: Awaited<ReturnType<typeof world>>) {
  const started = await w.service.connectSource(ADMIN, DRIVE, 'google-drive');
  if (!('url' in started)) throw new Error('expected a URL');
  const url = new URL(started.url);
  const state = url.searchParams.get('state') ?? '';
  const params = url.host === 'relay.test' ? { state, handle: 'h1', provider: 'google' } : { state, code: 'the-code' };
  const answer = await w.service.callback(params, { [started.binding.cookie]: started.binding.value });
  if (answer.problem !== undefined) throw new Error(answer.problem);
  return url;
}

describe('sign-in apps', () => {
  it('shows each provider\'s way, uses the admin\'s own app (never asking fnloom.com), and switching asks people to connect again', async () => {
    const w = await world();
    let [google] = (await w.service.signInApps()).filter((app) => app.provider === 'google');
    expect(google).toMatchObject({ use: 'fnloom', fnloom: { available: true }, redirect: 'http://127.0.0.1:4310/connect/callback', needs: [{ what: 'Drive folder', scopes: [DRIVE_SCOPE] }], connections: 0 });
    expect((await w.service.signInApps()).find((app) => app.provider === 'dropbox')).toMatchObject({ use: 'none', fnloom: { available: false } });
    expect((await signIn(w)).host).toBe('relay.test');
    expect((await w.service.signInApps()).find((app) => app.provider === 'google')?.connections).toBe(1);

    // the admin enters their own app: the fnloom.com sign-in connects again, and new ones go through the own app
    const views = await w.service.setSignInApp({ provider: 'google', clientId: 'own-id', clientSecret: 'own-secret' }, ADMIN);
    google = views.find((app) => app.provider === 'google');
    expect(google).toMatchObject({ use: 'own', own: { clientId: 'own-id', from: 'admin' }, connections: 0 });
    expect(JSON.stringify(views)).not.toContain('own-secret');
    const [expired] = (await w.store.table('connections').find({ where: { provider: 'google' }, limit: 5 })).items;
    expect(expired).toMatchObject({ status: 'expired', problem: matching(/changed how this hub signs in to Google/) });
    const asked = w.r.state.asked.length;
    expect(await w.service.signInWays('google', [DRIVE_SCOPE])).toEqual({ fnloom: false, hub: true });
    const url = await signIn(w);
    expect(url.host).toBe('accounts.google.com');
    expect(url.searchParams.get('client_id')).toBe('own-id');
    expect(w.tokenPosts[0]).toContain('client_secret=own-secret');
    await expect(w.signIns.begin('google', 'fnloom', [], 'http://x/connect/callback', 's')).rejects.toThrow(/its own app/);
    expect(w.r.state.asked).toHaveLength(asked);

    // back to fnloom.com: the own-app sign-in connects again
    google = (await w.service.clearSignInApp('google', ADMIN)).find((app) => app.provider === 'google');
    expect(google).toMatchObject({ use: 'fnloom' });
    expect(google).not.toHaveProperty('own');
    const statuses = (await w.store.table('connections').find({ where: { provider: 'google' }, limit: 5 })).items.map((row) => row.status);
    expect(statuses).toEqual(['expired', 'expired']);
  });
  it('keeps a Microsoft app’s directory (tenant) and signs in there; common is the default and not kept', async () => {
    const w = await world();
    const views = await w.service.setSignInApp({ provider: 'microsoft', clientId: 'entra-app', clientSecret: 's', tenant: 'organizations' }, ADMIN);
    expect(views.find((app) => app.provider === 'microsoft')?.own).toEqual({ clientId: 'entra-app', tenant: 'organizations', from: 'admin' });
    const { url } = await w.signIns.begin('microsoft', 'hub', ['Calendars.ReadWrite'], 'http://127.0.0.1:4310/connect/callback', 's');
    expect(new URL(url).pathname).toBe('/organizations/oauth2/v2.0/authorize');
    await w.service.setSignInApp({ provider: 'microsoft', clientId: 'entra-app', clientSecret: 's', tenant: 'common' }, ADMIN);
    expect((await w.service.signInApps()).find((app) => app.provider === 'microsoft')?.own).toEqual({ clientId: 'entra-app', from: 'admin' });
    expect(new URL((await w.signIns.begin('microsoft', 'hub', [], 'http://127.0.0.1:4310/connect/callback', 's')).url).pathname).toBe('/common/oauth2/v2.0/authorize');
    // a tenant is Microsoft's only
    await w.service.setSignInApp({ provider: 'google', clientId: 'g', clientSecret: 's', tenant: 'organizations' }, ADMIN);
    expect((await w.service.signInApps()).find((app) => app.provider === 'google')?.own).toEqual({ clientId: 'g', from: 'admin' });
  });

  it('takes a self-hosted address only over https (http only on this computer)', async () => {
    const w = await world();
    for (const baseUrl of ['http://git.example.com', 'http://10.0.0.5']) {
      expect(SignInAppInput.safeParse({ provider: 'gitlab', clientId: 'id', clientSecret: 's', baseUrl }).success).toBe(false);
      await expect(w.service.setSignInApp({ provider: 'gitlab', clientId: 'id', clientSecret: 's', baseUrl }, ADMIN)).rejects.toMatchObject({ code: 'INSECURE_ADDRESS' });
    }
    expect(SignInApp.safeParse({ clientId: 'id', secret: 'sec_x', baseUrl: 'http://git.example.com' }).success).toBe(false);
    for (const baseUrl of ['https://git.example.com', 'http://localhost:8080', 'http://127.0.0.1:8080']) {
      expect(SignInAppInput.safeParse({ provider: 'gitlab', clientId: 'id', clientSecret: 's', baseUrl }).success).toBe(true);
    }
    const views = await w.service.setSignInApp({ provider: 'gitlab', clientId: 'id', clientSecret: 's', baseUrl: 'https://git.example.com' }, ADMIN);
    expect(views.find((app) => app.provider === 'gitlab')?.own).toMatchObject({ baseUrl: 'https://git.example.com' });
  });

  it('removes the secret it stored when the app can\'t be kept', async () => {
    const store = await testStore();
    const secrets = new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => 1 });
    // the store refuses to keep the app (its next put, the sign-in apps option; the secret is inserted before it)
    const put = vi.spyOn(Object.getPrototypeOf(store.table('hubOptions')) as { put: () => Promise<unknown> }, 'put').mockRejectedValueOnce(new Error('disk full')); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the store's table class, whose next put fails
    const apps = new OwnApps({ store, secrets, clock: () => 1 });
    await expect(apps.set('google', { clientId: 'id', clientSecret: 'kept-nowhere' }, ADMIN)).rejects.toThrow('disk full');
    put.mockRestore();
    expect((await store.table('secrets').find({ limit: 10 })).items).toEqual([]);
  });
});
