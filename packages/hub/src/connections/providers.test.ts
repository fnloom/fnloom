/**
 * Provider sign-ins the hub makes: fnloom Connect's sealed box (round trip, a wrong key, a changed text, another
 * provider), the relay flow (start, claim once, open, refresh, a refused refresh, a replayed handle), the hub's own
 * client (PKCE), and the connection service around them (connect for a source kind, the callback with a handle, fresh
 * tokens refreshed before they run out, an expired sign-in marked and refused, a pasted token, the return path rules,
 * a run's connection carrying only the access token).
 */
import { createHash } from 'node:crypto';
import { ActorId, ConnectionId, ConnectionNeeded, ContextSourceRecord, DEFAULT_SOURCE_RULES, IDS, ProviderCredentials, SystemName, connectScopes, ownAppGuide, restrictedScopes, type ConnectDecl, type Manifest, type SystemRecord } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { TEST_KEYS, testManifest } from '../api/testing/rig.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { connectionsEnv } from './env.ts';
import type { ConnectStart } from './index.ts';
import { ProviderSignIns, providerSettings, SignInProblem, type ProviderSettings } from './providers.ts';
import { open, seal, sealKeys } from './seal.ts';
import { oldAccessNotice, StoreConnectionService } from './service.ts';

const aNumber: unknown = expect.any(Number);
/** A request's body as text (the tests send strings). */
const bodyText = (init: RequestInit | undefined): string => (typeof init?.body === 'string' ? init.body : '');

const SERVICE = 'https://relay.test/api/connect';
const REDIRECT = 'http://127.0.0.1:4310/connect/callback';

describe('the sealed box', () => {
  it('opens only with the key it was sealed to, for the provider it was sealed for, unchanged', () => {
    const keys = sealKeys();
    const sealed = seal('{"accessToken":"a"}', keys.publicKey, 'google');
    expect(sealed).toMatch(/^fc1\.[\w-]{43}\.[\w-]{16}\.[\w-]+$/);
    expect(open(sealed, keys, 'google')).toBe('{"accessToken":"a"}');
    expect(() => open(sealed, sealKeys(), 'google')).toThrow();
    expect(() => open(sealed, keys, 'microsoft')).toThrow();
    const parts = sealed.split('.');
    const body = Buffer.from(parts[3] ?? '', 'base64url');
    body[0] = (body[0] ?? 0) ^ 1;
    expect(() => open([parts[0], parts[1], parts[2], body.toString('base64url')].join('.'), keys, 'google')).toThrow();
    expect(() => open('nope', keys, 'google')).toThrow();
    expect(() => seal('x', 'not-a-key', 'google')).toThrow();
  });
});

/** A fake fnloom Connect: claims hand out what was sealed once; refreshes answer from a table. */
function fakeRelay(options: { up?: Record<string, boolean> } = {}) {
  const handles = new Map<string, { sealed: string; key: string }>();
  const refreshes = new Map<string, { accessToken: string; refreshToken?: string; expiresIn?: number } | 'expired'>();
  /** The Google account (email) each access token is for, as Google's userinfo says; unknown tokens: no name. */
  const accounts = new Map<string, string>();
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      const email = accounts.get((new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, ''));
      return email === undefined ? new Response('unknown', { status: 404 }) : Response.json({ email });
    }
    if (url === `${SERVICE}/providers`) {
      const up = options.up ?? { google: true, microsoft: true, dropbox: false, github: true, gitlab: true };
      return Response.json({ service: 'fnloom-connect', version: 1, providers: Object.fromEntries(Object.entries(up).filter(([, on]) => on).map(([provider]) => [provider, { scopes: SCOPES }])) });
    }
    const body = z.record(z.string(), z.string()).parse(JSON.parse(bodyText(init) || '{}'));
    if (url.endsWith('/claim')) {
      const entry = handles.get(body['handle'] ?? '');
      handles.delete(body['handle'] ?? '');
      if (entry === undefined || entry.key !== body['key']) return Response.json({ error: 'That sign-in has expired or was already claimed. Connect again.' }, { status: 404 });
      return Response.json({ sealed: entry.sealed });
    }
    if (url.endsWith('/refresh')) {
      const answer = refreshes.get(body['refreshToken'] ?? '');
      if (answer === undefined || answer === 'expired') return Response.json({ error: 'expired', message: 'Sign in again.' }, { status: 400 });
      return Response.json(answer);
    }
    return new Response('not found', { status: 404 });
  };
  /** The relay's callback: seal tokens to the key the start sent, keep them under a handle. */
  const approve = (startUrl: string, tokens: Record<string, unknown>, provider = 'google'): Record<string, string> => {
    const url = new URL(startUrl);
    const key = url.searchParams.get('key') ?? '';
    const handle = `h${String(handles.size + 1)}-${'x'.repeat(30)}`;
    handles.set(handle, { sealed: seal(JSON.stringify({ provider, ...tokens }), key, provider), key });
    return { state: url.searchParams.get('state') ?? '', handle, provider };
  };
  return { fetcher, approve, refreshes, calls, handles, accounts };
}

/** Every scope the tests ask fnloom.com for. */
const SCOPES = ['openid', 'email', 'offline_access', 'User.Read', 'Files.Read.All', 'read:user', 'repo', 'read_user', 'https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/calendar.events'];

const settings = (over: Partial<ProviderSettings> = {}): ProviderSettings => ({ service: SERVICE, clients: {}, ...over });

describe('provider sign-ins', () => {
  it('always shows Google\'s account chooser when adding an account, and names the account it renews', async () => {
    const signIns = new ProviderSignIns(settings({ clients: { google: { clientId: 'gid', clientSecret: 'gsec' } } }), { clock: () => 0 });
    const added = new URL((await signIns.begin('google', 'hub', [], REDIRECT, 's')).url);
    expect(added.searchParams.get('prompt')).toBe('select_account consent');
    expect(added.searchParams.get('access_type')).toBe('offline');
    expect(added.searchParams.has('login_hint')).toBe(false);
    const renewed = new URL((await signIns.begin('google', 'hub', [], REDIRECT, 's', { hint: 'ada@example.com' })).url);
    expect(renewed.searchParams.get('prompt')).toBe('consent');
    expect(renewed.searchParams.get('login_hint')).toBe('ada@example.com');
    expect(renewed.searchParams.get('access_type')).toBe('offline');
    // an account whose name isn't an email address: renewed as before, with no hint
    const unnamed = new URL((await signIns.begin('google', 'hub', [], REDIRECT, 's', {})).url);
    expect(unnamed.searchParams.get('prompt')).toBe('consent');
    expect(unnamed.searchParams.has('login_hint')).toBe(false);
  });

  it('reads its settings: fnloom Connect on by default, off with `off`, a hub client only with both halves', () => {
    const base = connectionsEnv.parse();
    expect(providerSettings(base)).toEqual({ service: 'https://fnloom.com/api/connect', clients: {} });
    expect(providerSettings({ ...base, FNLOOM_CONNECT_SERVICE: 'off' }).service).toBeUndefined();
    expect(providerSettings({ ...base, FNLOOM_OAUTH_GITLAB_CLIENT_ID: 'id', FNLOOM_OAUTH_GITLAB_CLIENT_SECRET: 's', FNLOOM_OAUTH_GITLAB_URL: 'https://git.example.com' }).clients)
      .toEqual({ gitlab: { clientId: 'id', clientSecret: 's', baseUrl: 'https://git.example.com' } });
    expect(providerSettings({ ...base, FNLOOM_OAUTH_GOOGLE_CLIENT_ID: 'id' }).clients).toEqual({});
  });

  it('goes through fnloom Connect: a one-time key, the handle claimed once and opened, nothing else', async () => {
    const relay = fakeRelay();
    let now = 1_000_000;
    const signIns = new ProviderSignIns(settings(), { fetch: relay.fetcher, clock: () => now });
    expect(await signIns.ways('google')).toEqual({ fnloom: true, hub: false });
    expect(await signIns.ways('dropbox')).toEqual({ fnloom: false, hub: false, why: 'fnloom.com doesn\'t sign in to Dropbox yet.' });
    expect(await signIns.defaultWay('google')).toBe('fnloom');
    const { url, pending } = await signIns.begin('google', 'fnloom', ['https://www.googleapis.com/auth/drive.file'], REDIRECT, 'signed-state');
    const start = new URL(url);
    expect(`${start.origin}${start.pathname}`).toBe(`${SERVICE}/google/start`);
    expect(start.searchParams.get('return')).toBe(REDIRECT);
    expect(start.searchParams.get('scopes')).toBe('openid email https://www.googleapis.com/auth/drive.file');
    expect(start.searchParams.get('key')).toBe(pending.keys?.publicKey);
    // the private half never leaves the hub
    expect(url).not.toContain('PRIVATE');
    // adding an account names none; renewing one names it to fnloom.com, which passes it on (as the code sign-in does)
    expect(start.searchParams.has('login_hint')).toBe(false);
    const renewed = new URL((await signIns.begin('google', 'fnloom', ['https://www.googleapis.com/auth/drive.file'], REDIRECT, 'signed-state', { hint: 'ada@example.com' })).url);
    expect(renewed.searchParams.get('login_hint')).toBe('ada@example.com');
    expect(new URL((await signIns.begin('google', 'fnloom', [], REDIRECT, 's', {})).url).searchParams.has('login_hint')).toBe(false);
    const back = relay.approve(url, { accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600, scope: 'openid email drive.file' });
    const credentials = await signIns.finish(pending, back, REDIRECT);
    expect(credentials).toEqual({ kind: 'provider', provider: 'google', via: 'fnloom', accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: now + 3_600_000, scopes: ['openid', 'email', 'drive.file'] });
    // a handle works once
    await expect(signIns.finish(pending, back, REDIRECT)).rejects.toThrow(/expired or was already claimed/);
    // a refusal at the provider comes back as words
    await expect(signIns.finish(pending, { state: 's', error: 'access_denied' }, REDIRECT)).rejects.toThrow(/didn't allow access at Google/);

    // refresh through the relay; a refused one asks the person to sign in again
    now += 10_000;
    relay.refreshes.set('rt-1', { accessToken: 'at-2', expiresIn: 60 });
    expect(await signIns.refresh(credentials)).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-1', expiresAt: now + 60_000 });
    relay.refreshes.set('rt-1', 'expired');
    await expect(signIns.refresh(credentials)).rejects.toBeInstanceOf(ConnectionNeeded);
    await expect(signIns.refresh({ ...credentials, via: 'token' })).rejects.toBeInstanceOf(ConnectionNeeded);
  });

  it('refuses an answer sealed to another key', async () => {
    const relay = fakeRelay();
    const signIns = new ProviderSignIns(settings(), { fetch: relay.fetcher });
    const { url, pending } = await signIns.begin('github', 'fnloom', ['repo'], REDIRECT, 's');
    const other = await signIns.begin('github', 'fnloom', ['repo'], REDIRECT, 's');
    // the relay sealed it to the other sign-in's key, but the claim names this one's
    const back = relay.approve(other.url, { accessToken: 'at' }, 'github');
    const handle = relay.handles.get(back['handle'] ?? '');
    if (handle !== undefined) relay.handles.set(back['handle'] ?? '', { ...handle, key: pending.keys?.publicKey ?? '' });
    await expect(signIns.finish(pending, back, REDIRECT)).rejects.toThrow(/couldn't be opened/);
    expect(url).not.toBe(other.url);
  });

  it('uses the hub\'s own client with PKCE when it has one', async () => {
    const posts: Array<Record<string, string>> = [];
    const fetcher: typeof fetch = async (_input, init) => {
      posts.push(Object.fromEntries(new URLSearchParams(bodyText(init))));
      return Response.json({ access_token: 'own-at', refresh_token: 'own-rt', expires_in: 100 });
    };
    const signIns = new ProviderSignIns(settings({ clients: { microsoft: { clientId: 'cid', clientSecret: 'sec' } } }), { fetch: fetcher, clock: () => 0 });
    expect(await signIns.defaultWay('microsoft')).toBe('hub');
    const { url, pending } = await signIns.begin('microsoft', 'hub', ['Files.Read.All'], REDIRECT, 'st');
    const auth = new URL(url);
    expect(auth.host).toBe('login.microsoftonline.com');
    expect(auth.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(auth.searchParams.get('code_challenge')).toBe(createHash('sha256').update(pending.verifier ?? '').digest('base64url'));
    expect(auth.searchParams.get('scope')).toContain('offline_access');
    const credentials = await signIns.finish(pending, { code: 'the-code', state: 'st' }, REDIRECT);
    expect(credentials).toMatchObject({ via: 'hub', accessToken: 'own-at', refreshToken: 'own-rt', expiresAt: 100_000 });
    expect(posts.find((post) => post['grant_type'] !== undefined)).toMatchObject({ grant_type: 'authorization_code', code: 'the-code', code_verifier: pending.verifier, client_secret: 'sec', redirect_uri: REDIRECT });
    // Microsoft: the account chooser for a new account; a renewal names the account it renews
    expect(auth.searchParams.get('prompt')).toBe('select_account');
    expect(auth.searchParams.has('login_hint')).toBe(false);
    const renewed = new URL((await signIns.begin('microsoft', 'hub', [], REDIRECT, 'st', { hint: 'ada@example.com' })).url);
    expect(renewed.searchParams.get('login_hint')).toBe('ada@example.com');
    // no client and fnloom Connect off: no way to sign in, said plainly
    await expect(new ProviderSignIns({ service: undefined, clients: {} }).defaultWay('dropbox')).rejects.toBeInstanceOf(SignInProblem);
  });
});

const DRIVE_ALL = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_PICKED = 'https://www.googleapis.com/auth/drive.file';
const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const DRIVE = SystemName.parse('drive-files');
const CAL = SystemName.parse('cal');

/**
 * A connection service with a system offering a Drive source kind, and a calendar connecting through the hub (its
 * connect page signs in to Google; `calendarPage: false`: no page does, so a source keeps a sign-in of its own).
 */
async function world(hub: { url?: string; httpsLinks?: readonly string[]; clients?: ProviderSettings['clients']; calendarPage?: boolean } = {}) {
  const store = await testStore();
  const relay = fakeRelay();
  const now = { at: 1_000_000 };
  const driveManifest: Manifest = {
    ...testManifest(DRIVE),
    sources: { 'google-drive': { label: 'Drive', about: 'A folder.', schedules: ['manual'], connect: { provider: 'google', scopes: [DRIVE_ALL], fnloomScopes: [DRIVE_PICKED], tokenPaste: true } } },
  };
  const calDecl: ConnectDecl = {
    title: 'Calendar', description: 'Yours.', how: { flow: 'provider', provider: 'google', scopes: ['https://www.googleapis.com/auth/calendar.events'] }, settings: { name: 'object', props: {} }, fns: {},
  };
  const catalog = {
    manifest: (name: SystemName) => Promise.resolve(name === DRIVE ? driveManifest : name === CAL ? testManifest(CAL, hub.calendarPage === false ? {} : { connect: calDecl }) : undefined),
    check: () => Promise.resolve([]), fn: () => Promise.resolve(undefined),
  };
  for (const name of [DRIVE, CAL]) {
    const row: SystemRecord = { name, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: 'h', actor: ADA };
    await store.table('systems').insert(row);
  }
  const secrets = new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => now.at });
  const signIns = new ProviderSignIns(settings(hub.clients === undefined ? {} : { clients: hub.clients }), { fetch: relay.fetcher, clock: () => now.at });
  // a pasted token is checked with the provider: GitHub-style `/user` answers for the good one
  const tokenFetch: typeof fetch = async (_input, init) => {
    const auth = new Headers(init?.headers).get('authorization');
    return auth === 'Bearer good-token' ? Response.json({ email: 'ada@example.com' }) : new Response('no', { status: 401 });
  };
  const pasting = new ProviderSignIns(settings(), { fetch: tokenFetch, clock: () => now.at });
  const make = (ins: ProviderSignIns) => new StoreConnectionService({
    store, catalog, secrets, bus: new RecordingBus(), log: memoryLog().log, clock: () => now.at, settings: connectionsEnv.parse(), hubUrl: hub.url ?? 'http://127.0.0.1:4310',
    link: { connection: () => undefined }, signIns: ins, ...(hub.httpsLinks === undefined ? {} : { httpsLinks: () => hub.httpsLinks ?? [] }),
  });
  return { store, relay, now, secrets, service: make(signIns), pasteService: make(pasting) };
}

const browserOf = (started: ConnectStart): Record<string, string> => ('binding' in started ? { [started.binding.cookie]: started.binding.value } : {});

describe('provider connections', () => {
  it('connects a source kind through fnloom Connect, back to the page it started from, and hands out fresh tokens', async () => {
    const { service, relay, now, store, secrets } = await world({ calendarPage: false });
    const started = await service.connectSource(ADA, DRIVE, 'google-drive', { returnTo: '/context?signedIn=1' });
    if (!('url' in started)) throw new Error('expected a URL');
    expect(new URL(started.url).pathname).toBe('/api/connect/google/start');
    expect(new URL(started.url).searchParams.get('return')).toBe('http://127.0.0.1:4310/connect/callback');
    const back = relay.approve(started.url, { accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600 });
    // a browser without the binding can't finish it
    expect((await service.callback(back, {})).problem).toMatch(/another browser/);
    const answer = await service.callback(back, browserOf(started));
    expect(answer).toMatchObject({ system: DRIVE, problem: undefined, returnTo: '/context?signedIn=1' });
    // the callback replayed changes nothing
    expect((await service.callback(back, browserOf(started))).problem).toMatch(/expired or was already used/);

    const [view] = await service.providerConnections(ADA, DRIVE);
    expect(view).toMatchObject({ provider: 'google', status: 'connected', account: { label: 'Google', detail: 'Signed in through fnloom.com' } });
    expect(view).not.toHaveProperty('credentials');
    expect(await service.providerConnections(BEN, DRIVE)).toEqual([]);
    if (view === undefined) throw new Error('no connection');
    const row = await store.table('connections').get(view.id);
    expect(ProviderCredentials.parse(JSON.parse((await secrets.reveal(row?.credentials ?? 'sec_x')) ?? '{}'))).toMatchObject({ refreshToken: 'rt-1', via: 'fnloom' });

    // fresh: handed out as is; someone else's ask is refused
    const fresh = await service.providerToken(view.id, ADA);
    expect(fresh).toEqual({ token: 'at-1', provider: 'google', account: 'Google', expiresAt: now.at + 3_600_000, via: 'connect', scopes: fresh.scopes });
    expect(fresh.scopes?.length).toBeGreaterThan(0);
    await expect(service.providerToken(view.id, BEN)).rejects.toBeInstanceOf(ConnectionNeeded);
    // about to run out: refreshed first (once for two askers), and the old secret replaced
    now.at += 3_590_000;
    relay.refreshes.set('rt-1', { accessToken: 'at-2', expiresIn: 3600 });
    const [one, two] = await Promise.all([service.providerToken(view.id, ADA), service.providerToken(view.id, ADA)]);
    expect(one.token).toBe('at-2');
    expect(two.token).toBe('at-2');
    expect(relay.calls.filter((call) => call.endsWith('/refresh'))).toHaveLength(1);
    // the refresh refused: the connection is marked expired, and asks for a sign-in from then on
    now.at += 3_590_000;
    relay.refreshes.set('rt-1', 'expired');
    await expect(service.providerToken(view.id, ADA)).rejects.toBeInstanceOf(ConnectionNeeded);
    expect((await store.table('connections').get(view.id))?.status).toBe('expired');
    await expect(service.providerToken(view.id, ADA)).rejects.toBeInstanceOf(ConnectionNeeded);
  });

  it('sends a phone on plain http on the network back over the hub\'s https address, then to the page it started on', async () => {
    // the desktop app's hub: FNLOOM_URL is its plain http network address, which fnloom.com refuses
    const links = ['https://192.168.50.115:4420/', 'https://100.64.0.10:4420/'];
    const { service, relay } = await world({ url: 'http://192.168.50.115:4420', httpsLinks: links, calendarPage: false });
    const phone = 'http://192.168.50.115:4420';
    const started = await service.connectSource(ADA, DRIVE, 'google-drive', { origin: phone });
    if (!('binding' in started)) throw new Error('expected a sign-in');
    expect(new URL(started.url).searchParams.get('return')).toBe('https://192.168.50.115:4420/connect/callback');
    // set over plain http: never Secure, or the phone's browser drops it
    expect(started.binding.secure).toBe(false);
    const answer = await service.callback(relay.approve(started.url, { accessToken: 'at-1', expiresIn: 3600 }), browserOf(started));
    expect(answer).toMatchObject({ system: DRIVE, problem: undefined, back: phone });

    // the computer's own browser on localhost goes back to localhost, which fnloom.com takes
    const local = await service.connectSource(ADA, DRIVE, 'google-drive', { origin: 'http://localhost:4420' });
    if (!('url' in local)) throw new Error('expected a URL');
    expect(new URL(local.url).searchParams.get('return')).toBe('http://localhost:4420/connect/callback');

    // a forged Host header names an address the hub doesn't know: neither the return nor the way back uses it
    const forged = await service.connectSource(ADA, DRIVE, 'google-drive', { origin: 'https://evil.example' });
    if (!('binding' in forged)) throw new Error('expected a sign-in');
    expect(new URL(forged.url).searchParams.get('return')).toBe('https://192.168.50.115:4420/connect/callback');
    const forgedBack = await service.callback(relay.approve(forged.url, { accessToken: 'at-2', expiresIn: 3600 }), browserOf(forged));
    expect(forgedBack.back).toBeUndefined();
  });

  it('says what to do when the hub has no address fnloom.com takes (https off)', async () => {
    const { service } = await world({ url: 'http://192.168.50.115:4420', httpsLinks: [] });
    const refused = await service.connectSource(ADA, DRIVE, 'google-drive', { origin: 'http://192.168.50.115:4420' }).then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ status: 409 });
    expect(refused instanceof Error ? refused.message : '').toContain('Sign in with a code instead');
  });

  it('refuses a return path that leaves the app, and a kind that doesn\'t sign in', async () => {
    const { service } = await world();
    for (const returnTo of ['https://evil.example/', '//evil.example/x', 'javascript:alert(1)', '/a b']) {
      await expect(service.connectSource(ADA, DRIVE, 'google-drive', { returnTo })).rejects.toThrow(/returnTo/);
    }
    await expect(service.connectSource(ADA, DRIVE, 'dropbox')).rejects.toThrow(/offers no dropbox sources/);
  });

  it('a sign-in started before a restart asks to connect again', async () => {
    const { service, relay } = await world();
    const started = await service.connectSource(ADA, DRIVE, 'google-drive');
    if (!('url' in started)) throw new Error('expected a URL');
    const back = relay.approve(started.url, { accessToken: 'a' });
    // a second service on the same store: the first's one-time key is gone with it
    const other = (await world()).service;
    expect((await other.callback(back, browserOf(started))).problem).toBeDefined();
  });

  it('takes a pasted token once the provider accepts it, and refuses one it doesn\'t', async () => {
    const { pasteService, store } = await world();
    const view = await pasteService.connectToken(ADA, DRIVE, 'google-drive', 'good-token');
    expect((await store.table('connections').get(view.id))?.server).toBeUndefined();
    // a self-hosted server's host is kept plain, so the system's process may be let reach it (and only it)
    const hosted = await pasteService.connectToken(ADA, DRIVE, 'google-drive', 'good-token', 'https://git.example.com:8443/');
    expect((await store.table('connections').get(hosted.id))?.server).toBe('git.example.com');
    expect(view).toMatchObject({ provider: 'google', status: 'connected', account: { label: 'ada@example.com', detail: 'A pasted token' } });
    expect(await pasteService.providerToken(view.id, ADA)).toEqual({ token: 'good-token', provider: 'google', account: 'ada@example.com', via: 'own', scopes: [] });
    await expect(pasteService.connectToken(ADA, DRIVE, 'google-drive', 'bad-token')).rejects.toThrow(/refused that token/);
    // a self-hosted server's address must be https (http only on this computer): the token would go in the clear
    for (const baseUrl of ['http://git.example.com', 'http://192.168.1.5:8080']) {
      await expect(pasteService.connectToken(ADA, DRIVE, 'google-drive', 'good-token', baseUrl)).rejects.toMatchObject({ code: 'INSECURE_ADDRESS' });
    }
  });

  it('renews only the person\'s own account, pointing Google at its email; adding one shows the chooser', async () => {
    const { service, store } = await world({ clients: { google: { clientId: 'gid', clientSecret: 'gsec' } } });
    const known = { id: ConnectionId.parse('cnx_ada1'), system: CAL, provider: 'google' as const, owner: ADA, status: 'expired' as const, settings: {}, fns: {}, share: { visibility: 'private' as const, with: [] }, createdAt: 1, updatedAt: 1, account: { label: 'ada@example.com' } };
    await store.table('connections').insert(known);
    const urlOf = (started: ConnectStart): URL => { if (!('url' in started)) throw new Error('expected a URL'); return new URL(started.url); };
    const added = urlOf(await service.connect(ADA, CAL, undefined, undefined, undefined, { via: 'hub' }));
    expect(added.host).toBe('accounts.google.com');
    expect(added.searchParams.get('prompt')).toBe('select_account consent');
    expect(added.searchParams.has('login_hint')).toBe(false);
    const renewed = urlOf(await service.connect(ADA, CAL, undefined, undefined, undefined, { via: 'hub', renew: known.id }));
    expect(renewed.searchParams.get('prompt')).toBe('consent');
    expect(renewed.searchParams.get('login_hint')).toBe('ada@example.com');
    // someone else's account, or one that doesn't exist: refused, its name never sent
    await expect(service.connect(BEN, CAL, undefined, undefined, undefined, { via: 'hub', renew: known.id })).rejects.toMatchObject({ status: 404 });
    await expect(service.connect(ADA, CAL, undefined, undefined, undefined, { via: 'hub', renew: ConnectionId.parse('cnx_nope') })).rejects.toMatchObject({ status: 404 });
  });

  it('connects a provider-flow system and gives its runs only a fresh access token', async () => {
    const { service, relay, store } = await world();
    const started = await service.connect(ADA, CAL);
    if (!('url' in started)) throw new Error('expected a URL');
    expect(new URL(started.url).searchParams.get('scopes')).toContain('calendar.events');
    await service.callback(relay.approve(started.url, { accessToken: 'cal-at', refreshToken: 'cal-rt', expiresIn: 3600 }), browserOf(started));
    const [page] = (await service.pages(ADA)).filter((one) => one.system === CAL);
    const connection = page?.connections[0];
    if (connection === undefined) throw new Error('not connected');
    const row = await store.table('connections').get(connection.id);
    if (row === undefined) throw new Error('no row');
    const run = await service.forRun(row);
    expect(run.credentials).toMatchObject({ token: 'cal-at', provider: 'google', account: 'Google', expiresAt: aNumber, via: 'connect' });
    expect(Object.keys(run.credentials ?? {}).sort()).toEqual(['account', 'expiresAt', 'provider', 'scopes', 'token', 'via']);
    expect(JSON.stringify(run)).not.toContain('cal-rt');
  });
});

const CAL_EVENTS = 'https://www.googleapis.com/auth/calendar.events';
const urlOf = (started: ConnectStart): string => { if (!('url' in started)) throw new Error('expected a URL'); return started.url; };

describe('one sign-in for the connect page and the sources', () => {
  /** Sign Ada in to a Google account through fnloom.com, as `start` began it: Google names it `email`, grants `scope`. */
  async function signIn(w: Awaited<ReturnType<typeof world>>, started: ConnectStart, token: string, email: string, scope: string): Promise<void> {
    w.relay.accounts.set(token, email);
    const back = w.relay.approve(urlOf(started), { accessToken: token, refreshToken: `${token}-rt`, expiresIn: 3600, scope });
    expect((await w.service.callback(back, browserOf(started))).problem).toBeUndefined();
  }

  it('lists the calendar\'s accounts for a Drive source (default first, what each lacks), and widens the one picked in place', async () => {
    const w = await world();
    const { service } = w;
    // two Google accounts on the calendar's page: work (the default, connected first) and home
    await signIn(w, await service.connect(ADA, CAL), 'work-at', 'ada@work.example', `openid email ${CAL_EVENTS}`);
    await signIn(w, await service.connect(ADA, CAL), 'home-at', 'ada@home.example', `openid email ${CAL_EVENTS}`);
    const listed = await service.sourceAccounts(ADA, DRIVE, 'google-drive');
    // through fnloom.com the Drive kind needs drive.file, which neither has yet
    expect(listed.map((one) => [one.account?.label, one.isDefault === true, one.missingScopes])).toEqual([
      ['ada@work.example', true, [DRIVE_PICKED]], ['ada@home.example', false, [DRIVE_PICKED]],
    ]);
    expect(await service.sourceAccounts(BEN, DRIVE, 'google-drive')).toEqual([]);
    const home = listed[1];
    if (home === undefined) throw new Error('no second account');

    // the second account, signed in to again: Google is pointed at it, asked for the calendar's access and Drive's
    const again = await service.connectSource(ADA, DRIVE, 'google-drive', { renew: home.id, returnTo: '/context?signedIn=1' });
    const asked = new URL(urlOf(again));
    expect(asked.searchParams.get('login_hint')).toBe('ada@home.example');
    expect(asked.searchParams.get('scopes')).toContain(CAL_EVENTS);
    expect(asked.searchParams.get('scopes')).toContain(DRIVE_PICKED);
    await signIn(w, again, 'home-at-2', 'ada@home.example', `openid email ${CAL_EVENTS} ${DRIVE_PICKED}`);

    // the same account, renewed in place: same id, covers Drive now, and still the calendar's (no second row)
    const after = await service.sourceAccounts(ADA, DRIVE, 'google-drive');
    expect(after.map((one) => one.id)).toEqual(listed.map((one) => one.id));
    expect(after[1]?.missingScopes).toBeUndefined();
    expect((await service.providerToken(home.id, ADA)).token).toBe('home-at-2');
    const [page] = (await service.pages(ADA)).filter((one) => one.system === CAL);
    expect(page?.connections.map((one) => one.id).sort()).toEqual(listed.map((one) => one.id).sort());

    // only the person's own account, of the kind's provider, is signed in to again
    await expect(service.connectSource(BEN, DRIVE, 'google-drive', { renew: home.id })).rejects.toMatchObject({ status: 404 });
    await expect(service.connectSource(ADA, DRIVE, 'google-drive', { renew: ConnectionId.parse('cnx_nope') })).rejects.toMatchObject({ status: 404 });
  });

  it('lists a source\'s own sign-in (made before one account everywhere) once beside the calendar\'s for the same email, and renews it in place', async () => {
    const w = await world();
    const { service } = w;
    await signIn(w, await service.connect(ADA, CAL), 'work-at', 'ada@work.example', `openid email ${CAL_EVENTS}`);
    // a Drive source signed in on its own to the same account, before "Add another account" made connect-page accounts
    await w.store.table('connections').insert({
      id: ConnectionId.parse('cnx_src_work'), system: DRIVE, provider: 'google', owner: ADA, status: 'connected', via: 'connect', account: { label: 'ada@work.example' },
      scopes: ['openid', DRIVE_PICKED], settings: {}, fns: {}, share: { visibility: 'private', with: [] }, createdAt: 2, updatedAt: 2,
    });
    // the one that covers Drive is listed, once
    const [only, ...rest] = await service.sourceAccounts(ADA, DRIVE, 'google-drive');
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ id: 'cnx_src_work', system: DRIVE, account: { label: 'ada@work.example' } });
    expect(only?.missingScopes).toBeUndefined();
    if (only === undefined) throw new Error('no account');

    // the source's sign-in made again to the same account: renewed in place, its sources keep their sign-in
    await signIn(w, await service.connectSource(ADA, DRIVE, 'google-drive', { renew: only.id }), 'src-at-2', 'ada@work.example', `openid email ${DRIVE_PICKED}`);
    expect((await service.providerToken(only.id, ADA)).token).toBe('src-at-2');
    expect(await w.store.table('connections').count({ owner: ADA, system: DRIVE })).toBe(1);
  });

  it('adds another account on the provider\'s connect page (one account everywhere), asking for its access and the kind\'s', async () => {
    const w = await world();
    const { service } = w;
    await signIn(w, await service.connect(ADA, CAL), 'work-at', 'ada@work.example', `openid email ${CAL_EVENTS}`);
    // "Add another account" from the source wizard: Google's chooser, the calendar's access and Drive's in one sign-in
    const added = await service.connectSource(ADA, DRIVE, 'google-drive', { returnTo: '/context?signedIn=1' });
    const asked = new URL(urlOf(added));
    expect(asked.searchParams.has('login_hint')).toBe(false);
    expect(asked.searchParams.get('scopes')?.split(' ')).toEqual(expect.arrayContaining([CAL_EVENTS, DRIVE_PICKED]));
    await signIn(w, added, 'other-at', 'ada@other.example', `openid email ${CAL_EVENTS} ${DRIVE_PICKED}`);

    // a normal account: on the calendar's page (Settings › Connections lists the pages' accounts), not the work default
    const [page] = (await service.pages(ADA)).filter((one) => one.system === CAL);
    expect(page?.connections.map((one) => [one.account?.label, one.isDefault === true]).sort()).toEqual([['ada@other.example', false], ['ada@work.example', true]]);
    expect(await w.store.table('connections').count({ owner: ADA, system: DRIVE })).toBe(0);
    const listed = await service.sourceAccounts(ADA, DRIVE, 'google-drive');
    expect(listed.map((one) => [one.account?.label, one.system, one.missingScopes])).toEqual([
      ['ada@work.example', CAL, [DRIVE_PICKED]], ['ada@other.example', CAL, undefined],
    ]);

    // added again, as an account the page already has: that account is renewed in place with Drive too, never a second
    const work = listed[0];
    if (work === undefined) throw new Error('no work account');
    await signIn(w, await service.connectSource(ADA, DRIVE, 'google-drive'), 'work-at-2', 'ada@work.example', `openid email ${CAL_EVENTS} ${DRIVE_PICKED}`);
    const after = await service.sourceAccounts(ADA, DRIVE, 'google-drive');
    expect(after.map((one) => one.id)).toEqual(listed.map((one) => one.id));
    expect(after[0]?.missingScopes).toBeUndefined();
    expect((await service.providerToken(work.id, ADA)).token).toBe('work-at-2');
    expect(await w.store.table('connections').count({ owner: ADA, system: CAL })).toBe(2);
  });

  it('lists the sources that sign in with an account, for the warning before disconnecting it', async () => {
    const w = await world();
    const { service } = w;
    await signIn(w, await service.connect(ADA, CAL), 'work-at', 'ada@work.example', `openid email ${CAL_EVENTS} ${DRIVE_PICKED}`);
    const [work] = await service.sourceAccounts(ADA, DRIVE, 'google-drive');
    if (work === undefined) throw new Error('no account');
    const put = async (id: string, name: string, connection: string | undefined, owner = ADA): Promise<void> => {
      await w.store.table('contextSources').put(ContextSourceRecord.parse({
        id: IDS.contextSource.parse(id), name, group: 'shared', owner, kind: 'google-drive', ...(connection === undefined ? {} : { connection }),
        rules: DEFAULT_SOURCE_RULES, decide: { by: 'none', logic: '', llmBatch: 256 }, createdBy: owner, createdAt: 1, updatedAt: 1,
      }));
    };
    await put('csr_b', 'Work drive', work.id);
    await put('csr_a', 'Receipts', work.id);
    await put('csr_c', 'Other', 'cnx_other');
    await put('csr_d', 'None', undefined);
    expect(await service.connectionSources(ADA, work.id)).toEqual([
      { id: 'csr_a', name: 'Receipts', kind: 'google-drive' }, { id: 'csr_b', name: 'Work drive', kind: 'google-drive' },
    ]);
    // someone else's account: refused as missing, its sources never listed
    await expect(service.connectionSources(BEN, work.id)).rejects.toMatchObject({ status: 404 });
    await service.disconnect(ADA, work.id);
    await expect(service.connectionSources(ADA, work.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe('no restricted Google scope through fnloom Connect', () => {
  it('knows Google\'s restricted scopes (Gmail, full Drive) and nothing else\'s', () => {
    expect(restrictedScopes('google', ['openid', DRIVE_PICKED, 'https://www.googleapis.com/auth/calendar.events'])).toEqual([]);
    expect(restrictedScopes('google', [DRIVE_ALL, 'https://www.googleapis.com/auth/drive', 'https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send', 'https://mail.google.com/']))
      .toHaveLength(5);
    expect(restrictedScopes('microsoft', ['Mail.Read', 'Files.Read.All'])).toEqual([]);
    // a connect page links the own-app guide only for a sign-in that needs a restricted scope
    expect(ownAppGuide('google', ['https://www.googleapis.com/auth/gmail.modify'])).toMatch(/docs\/connect\.md#use-your-own-google-app$/);
    expect(ownAppGuide('google', ['https://www.googleapis.com/auth/calendar.events'])).toBeUndefined();
    expect(ownAppGuide('microsoft', ['Mail.ReadWrite'])).toBeUndefined();
  });

  it('picks a sign-in\'s scopes by the way it is made', () => {
    const connect = { scopes: [DRIVE_ALL], fnloomScopes: [DRIVE_PICKED] };
    expect(connectScopes(connect, 'fnloom')).toEqual([DRIVE_PICKED]);
    expect(connectScopes(connect, 'hub')).toEqual([DRIVE_ALL]);
    expect(connectScopes({ scopes: ['repo'] }, 'fnloom')).toEqual(['repo']);
  });

  it('never offers or starts one through fnloom.com, even when fnloom.com lists it', async () => {
    // a listing that (wrongly) names drive.readonly and Gmail
    const fetcher: typeof fetch = () => Promise.resolve(Response.json({ providers: { google: { scopes: ['openid', 'email', DRIVE_ALL, 'https://www.googleapis.com/auth/gmail.readonly'] } } }));
    const signIns = new ProviderSignIns(settings(), { fetch: fetcher });
    const ways = await signIns.ways('google', [DRIVE_ALL]);
    expect(ways).toMatchObject({ fnloom: false, hub: false });
    expect(ways.why).toContain('restricted scope');
    expect(ways.why).toContain('hub\'s own Google app');
    expect((await signIns.ways('google', ['https://www.googleapis.com/auth/gmail.readonly'])).fnloom).toBe(false);
    await expect(signIns.begin('google', 'fnloom', [DRIVE_ALL], REDIRECT, 's')).rejects.toThrow(/restricted scope/);
    await expect(signIns.begin('google', 'fnloom', ['https://mail.google.com/'], REDIRECT, 's')).rejects.toBeInstanceOf(SignInProblem);
    // the narrower ask a system makes through fnloom.com is fine
    const listing: typeof fetch = () => Promise.resolve(Response.json({ providers: { google: { scopes: ['openid', 'email', DRIVE_PICKED] } } }));
    expect(await new ProviderSignIns(settings(), { fetch: listing }).ways('google', [DRIVE_ALL], [DRIVE_PICKED])).toEqual({ fnloom: true, hub: false });
  });

  it('asks Google for drive.file through fnloom.com, and for full Drive through the hub\'s own Google app', async () => {
    const connect = await world({ calendarPage: false });
    expect(await connect.service.signInWays('google', [DRIVE_ALL], [DRIVE_PICKED])).toEqual({ fnloom: true, hub: false });
    expect((await connect.service.signInWays('google', [DRIVE_ALL])).fnloom).toBe(false);
    const started = await connect.service.connectSource(ADA, DRIVE, 'google-drive');
    if (!('url' in started)) throw new Error('expected a URL');
    expect(new URL(started.url).searchParams.get('scopes')).toBe(`openid email ${DRIVE_PICKED}`);

    const own = await world({ clients: { google: { clientId: 'own-client', clientSecret: 'own-secret' } }, calendarPage: false });
    const mine = await own.service.connectSource(ADA, DRIVE, 'google-drive');
    if (!('url' in mine)) throw new Error('expected a URL');
    const auth = new URL(mine.url);
    expect(auth.host).toBe('accounts.google.com');
    expect(auth.searchParams.get('client_id')).toBe('own-client');
    expect(auth.searchParams.get('scope')).toBe(`openid email ${DRIVE_ALL}`);
    // Settings › Sign-in apps: fnloom.com can (with drive.file), and an own app needs full Drive
    const apps = await connect.service.signInApps();
    const google = apps.find((app) => app.provider === 'google');
    expect(google?.fnloom).toEqual({ available: true });
    expect(google?.needs).toContainEqual({ what: 'Drive', scopes: [DRIVE_ALL] });
  });

  it('keeps an old fnloom.com sign-in with full Drive working, and says so on its account line', async () => {
    const { service, relay } = await world({ calendarPage: false });
    const started = await service.connectSource(ADA, DRIVE, 'google-drive');
    if (!('url' in started)) throw new Error('expected a URL');
    // Google gave drive.readonly (granted before fnloom.com stopped asking for it, include_granted_scopes)
    const back = relay.approve(started.url, { accessToken: 'old-at', refreshToken: 'old-rt', expiresIn: 3600, scope: `openid email ${DRIVE_ALL}` });
    expect((await service.callback(back, browserOf(started))).problem).toBeUndefined();
    const [view] = await service.providerConnections(ADA, DRIVE);
    if (view === undefined) throw new Error('no connection');
    expect((await service.providerToken(view.id, ADA)).token).toBe('old-at');
    const [after] = await service.providerConnections(ADA, DRIVE);
    expect(after?.account?.detail).toBe(oldAccessNotice('google', [DRIVE_ALL]));
    expect(after?.account?.detail).toContain('all of Google Drive');
    expect(after?.account?.detail).toContain('keeps working until you sign in again');
    expect(after?.status).toBe('connected');

    // a new sign-in with only drive.file has no such line
    const fresh = await service.connectSource(ADA, DRIVE, 'google-drive');
    if (!('url' in fresh)) throw new Error('expected a URL');
    expect((await service.callback(relay.approve(fresh.url, { accessToken: 'new-at', expiresIn: 3600, scope: `openid email ${DRIVE_PICKED}` }), browserOf(fresh))).problem).toBeUndefined();
    const newest = (await service.providerConnections(ADA, DRIVE)).find((one) => one.id !== view.id);
    if (newest === undefined) throw new Error('no new connection');
    await service.providerToken(newest.id, ADA);
    expect((await service.providerConnections(ADA, DRIVE)).find((one) => one.id === newest.id)?.account?.detail).toBe('Signed in through fnloom.com');
  });
});
