/**
 * The connection service's refusals and failure paths: a form that is missing or refused, a system that fails to start
 * or finish a sign-in (the pending row goes), a pasted token the provider refuses or that goes to an insecure server,
 * sign-in apps on a hub that keeps none, the way to sign in that can't be found, a return path that leaves the app,
 * renewing someone else's account, a provider's sign-in failing on the way back, tokens that can't be read or refreshed,
 * a revoke that fails on disconnect, and the per-key and per-instance refusals.
 */
import { ActorId, ConnectionId, ConnectKey, InstanceName, ProviderCredentials, SystemName, type ConnectDecl, type Manifest, type SystemRecord } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { TEST_KEYS, testManifest } from '../api/testing/rig.ts';
import { linkServer, TestSystem } from '../execution/testing.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { connectionsEnv } from './env.ts';
import type { ConnectStart } from './index.ts';
import { ProviderSignIns, type ProviderSettings } from './providers.ts';
import { StoreConnectionService } from './service.ts';

const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const CAL = SystemName.parse('cal');
const DRIVE = SystemName.parse('drive-files');
const GH = SystemName.parse('gh');
const LINEAR = InstanceName.parse('linear');
const OAUTH: ConnectDecl = { title: 'Calendar', description: 'Yours.', how: { flow: 'oauth' }, settings: { name: 'object', props: {} }, fns: {} };
const FORM: ConnectDecl = { ...OAUTH, how: { flow: 'form', form: { name: 'object', props: { key: { type: { name: 'text' } } } } } };
const PROVIDER: ConnectDecl = { ...OAUTH, how: { flow: 'provider', provider: 'google', scopes: ['https://www.googleapis.com/auth/calendar.events'] } };

/** Answers fetches by URL for the sign-ins; unknown ones fail. */
type Handler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

async function world(options: { decl?: ConnectDecl; fetch?: Handler; settings?: Partial<ProviderSettings>; signIns?: boolean; check?: string[] } = {}) {
  const store = await testStore();
  const manifests: Record<string, Manifest> = {
    [CAL]: testManifest(CAL, { connect: options.decl ?? OAUTH }),
    [DRIVE]: { ...testManifest(DRIVE), sources: { 'google-drive': { label: 'Drive', about: 'A folder.', schedules: ['manual'], connect: { provider: 'google', scopes: ['https://www.googleapis.com/auth/drive.file'] } } } },
    [GH]: { ...testManifest(GH), sources: { github: { label: 'GitHub', about: 'Repos.', schedules: ['manual'], connect: { provider: 'github', scopes: ['repo'], tokenPaste: true } } } },
  };
  const catalog = {
    manifest: (name: SystemName) => Promise.resolve(manifests[name]),
    check: () => Promise.resolve(options.check ?? []),
    fn: () => Promise.resolve(undefined),
  };
  for (const name of [CAL, DRIVE, GH]) {
    const row: SystemRecord = { name, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: 'h', actor: ADA };
    await store.table('systems').insert(row);
  }
  const hub = linkServer();
  const system = new TestSystem('cal', hub);
  const now = { at: 1_000_000 };
  const secrets = new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => now.at });
  const handler = options.fetch ?? (() => new Response('no', { status: 404 }));
  const signIns = new ProviderSignIns({ service: 'https://relay.test/api/connect', clients: {}, ...options.settings }, {
    fetch: (input, init) => Promise.resolve(handler(String(input instanceof Request ? input.url : input), init)), clock: () => now.at,
  });
  const log = memoryLog();
  const service = new StoreConnectionService({
    store, catalog, secrets, bus: new RecordingBus(), log: log.log, clock: () => now.at, settings: connectionsEnv.parse(), hubUrl: 'http://hub.test',
    link: { connection: (name, instance) => (name === CAL && (instance === undefined || instance === LINEAR) ? system.connection(hub) : undefined) },
    ...(options.signIns === false ? {} : { signIns }),
  });
  return { store, system, service, secrets, now, log, manifests };
}

const stateOf = (url: string): string => new URL(url).searchParams.get('state') ?? '';
const browserOf = (started: ConnectStart): Record<string, string> => ('binding' in started ? { [started.binding.cookie]: started.binding.value } : {});
const status = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; return 'ok'; } catch (error) { const code: unknown = error instanceof Error ? Reflect.get(error, 'status') : undefined; return `${String(code)} ${error instanceof Error ? error.message : String(error)}`; }
};

describe('connecting through a form', () => {
  it('needs the form, refuses one the system says is wrong, and forgets the pending row when the system fails', async () => {
    const w = await world({ decl: FORM });
    expect(await status(w.service.connect(ADA, CAL))).toMatch(/^422 connecting to cal needs its form filled in/);
    const refused = await world({ decl: FORM, check: ['key is required', 'key is too short'] });
    expect(await status(refused.service.connect(ADA, CAL, { key: '' }))).toBe('422 key is required; key is too short');
    w.system.behaviour.connectFinish = () => { throw new Error('the service is down'); };
    expect(await status(w.service.connect(ADA, CAL, { key: 'k' }))).toMatch(/the service is down/);
    expect((await w.store.table('connections').find({ limit: 5 })).items).toEqual([]);
  });
});

describe('connecting through a system\'s redirect', () => {
  it('forgets the pending row when the system can\'t start the sign-in', async () => {
    const w = await world();
    w.system.behaviour.connectStart = () => { throw new Error('no client id'); };
    expect(await status(w.service.connect(ADA, CAL))).toMatch(/no client id/);
    expect((await w.store.table('connections').find({ limit: 5 })).items).toEqual([]);
  });

  it('records the system\'s failure to finish as the connection\'s problem', async () => {
    const w = await world();
    w.system.behaviour.connectFinish = () => { throw new Error('token exchange failed'); };
    const started = await w.service.connect(ADA, CAL);
    if (!('url' in started)) throw new Error('expected a URL');
    const answer = await w.service.callback({ state: stateOf(started.url), code: 'c' }, browserOf(started));
    expect(answer.problem).toMatch(/token exchange failed/);
    expect((await w.store.table('connections').find({ limit: 1 })).items[0]).toMatchObject({ status: 'failed' });
  });

  it('refuses keys and instances the system doesn\'t connect by, and an instance it doesn\'t have', async () => {
    const w = await world();
    expect(await status(w.service.connect(ADA, CAL, undefined, undefined, ConnectKey.parse('acme')))).toBe('422 cal does not connect per key');
    const keyed = await world({ decl: { ...OAUTH, scope: 'key' } });
    expect(await status(keyed.service.connect(ADA, CAL, undefined, LINEAR, ConnectKey.parse('acme')))).toBe('422 cal connects per key, not per instance');
    const scoped = await world({ decl: { ...OAUTH, scope: 'instance' } });
    expect(await status(scoped.service.connect(ADA, CAL, undefined, LINEAR))).toBe('404 cal has no instance linear');
    expect(await status(w.service.connect(ADA, SystemName.parse('nope')))).toBe('404 nope has no per-person connections');
  });

  it('tells the system to revoke a connection it holds credentials for, and forgets it even when that fails', async () => {
    const w = await world();
    const started = await w.service.connect(ADA, CAL);
    if (!('url' in started)) throw new Error('expected a URL');
    await w.service.callback({ state: stateOf(started.url), code: 'c' }, browserOf(started));
    const id = (await w.store.table('connections').find({ limit: 1 })).items[0]?.id ?? ConnectionId.parse('cnx_x');
    w.system.behaviour.disconnect = () => { throw new Error('revoke refused'); };
    expect(await w.service.disconnect(ADA, id)).toBe(true);
    expect(await w.store.table('connections').get(id)).toBeUndefined();
    expect(w.log.records.some((r) => r.msg === 'connection.revoke-failed')).toBe(true);
  });

  it('gives a run a connection\'s credentials, and refuses one that has none', async () => {
    const w = await world();
    const started = await w.service.connect(ADA, CAL);
    if (!('url' in started)) throw new Error('expected a URL');
    await w.service.callback({ state: stateOf(started.url), code: 'c' }, browserOf(started));
    const row = (await w.store.table('connections').find({ limit: 1 })).items[0];
    if (row === undefined) throw new Error('no row');
    expect((await w.service.forRun(row)).credentials).toEqual({ access: 'a1', refresh: 'r1' });
    const { credentials: _dropped, ...bare } = row;
    expect(await status(w.service.forRun(bare))).toBe('409 the cal connection has no credentials; connect again');
  });
});

describe('pasted tokens', () => {
  it('only for kinds that take one, only to a secure server, and only one the provider accepts', async () => {
    const w = await world({ fetch: (url, init) => (new Headers(init?.headers).get('authorization') === 'Bearer good' ? Response.json({ login: 'octo' }) : new Response('no', { status: url.includes('/user') ? 401 : 404 })) });
    expect(await status(w.service.connectToken(ADA, DRIVE, 'google-drive', 'tok'))).toMatch(/^422 google-drive sources sign in through Google's page/);
    expect(await status(w.service.connectToken(ADA, GH, 'github', 'tok', 'http://git.example.com'))).toMatch(/^400 Use an https address/);
    expect(await status(w.service.connectToken(ADA, GH, 'github', 'bad'))).toBe('422 GitHub refused that token; check it and its scopes.');
    expect(await w.service.connectToken(ADA, GH, 'github', 'good')).toMatchObject({ status: 'connected', account: { label: 'octo', detail: 'A pasted token' } });
    // a server that won't name the account: the token is named for its server
    const quiet = await world({ fetch: () => new Response('', { status: 500 }) });
    expect(await quiet.service.connectToken(ADA, GH, 'github', 'any', 'https://git.example.com')).toMatchObject({ account: { label: 'git.example.com' } });
    expect(await status(w.service.connectToken(ADA, GH, 'google-drive', 'x'))).toBe('404 gh offers no google-drive sources that sign in');
  });
});

describe('sign-in apps and ways', () => {
  it('a hub that keeps no sign-in apps or signs in to no providers says so', async () => {
    const w = await world({ signIns: false });
    expect(await w.service.signInWays('google')).toEqual({ fnloom: false, hub: false, why: 'This hub signs in to no providers.' });
    expect(await status(w.service.setSignInApp({ provider: 'github', clientId: 'a', clientSecret: 'b' }, ADA))).toMatch(/^503 This hub keeps no sign-in apps/);
    expect(await status(w.service.clearSignInApp('github', ADA))).toMatch(/^503 This hub keeps no sign-in apps/);
    expect(await status(w.service.checkSignInApp({ provider: 'github' }))).toMatch(/^503 This hub signs in to no providers/);
    expect(await status(w.service.connectSource(ADA, DRIVE, 'google-drive'))).toMatch(/^503 This hub signs in to no providers/);
    const apps = await w.service.signInApps();
    expect(apps.find((app) => app.provider === 'google')).toMatchObject({ use: 'none', fnloom: { available: false, why: 'This hub signs in to no providers.' }, needs: [{ what: 'Drive' }] });
  });

  it('checks an app as typed or as saved, and asks for one when there is none', async () => {
    const asked: string[] = [];
    const w = await world({ settings: { clients: { github: { clientId: 'saved-id', clientSecret: 'saved' } } }, fetch: (url, init) => { asked.push(`${url} ${typeof init?.body === 'string' ? init.body : ''}`); return Response.json({ error: 'bad_verification_code' }); } });
    expect(await status(w.service.checkSignInApp({ provider: 'gitlab' }))).toBe('400 Enter the GitLab app\'s client id and secret to check it.');
    const typed = await w.service.checkSignInApp({ provider: 'github', clientSecret: 'typed' });
    expect(typed.result).toBeDefined();
    expect(asked.some((line) => line.includes('saved-id'))).toBe(true);
    const saved = await w.service.checkSignInApp({ provider: 'github' });
    expect(saved.result).toBeDefined();
    expect(w.log.records.filter((r) => r.msg === 'connection.sign-in-app.checked')).toHaveLength(2);
  });
});

describe('provider sign-ins the hub makes', () => {
  it('refuses a return path outside the app, and says when no way to sign in is left', async () => {
    const w = await world({ settings: { service: undefined } });
    expect(await status(w.service.connectSource(ADA, DRIVE, 'google-drive', { returnTo: '//evil.example' }))).toBe('422 returnTo is a path in the app, like /context');
    expect(await status(w.service.connectSource(ADA, DRIVE, 'google-drive'))).toMatch(/^503 This hub can't sign in to Google/);
    // the hub's own app chosen, but it has none
    expect(await status(w.service.connectSource(ADA, DRIVE, 'google-drive', { via: 'hub' }))).toBe('503 This hub has no Google client of its own.');
  });

  it('won\'t renew an account that isn\'t the person\'s', async () => {
    const w = await world({ decl: PROVIDER, settings: { clients: { google: { clientId: 'g', clientSecret: 's' } } } });
    await w.store.table('connections').insert({
      id: ConnectionId.parse('cnx_ben'), system: CAL, provider: 'google', owner: BEN, status: 'connected', settings: {}, fns: {}, share: { visibility: 'private', with: [] }, createdAt: 1, updatedAt: 1,
    });
    expect(await status(w.service.connect(ADA, CAL, undefined, undefined, undefined, { renew: ConnectionId.parse('cnx_ben') }))).toBe('404 No such account of yours to sign in to again.');
    expect(await status(w.service.connectSource(ADA, DRIVE, 'google-drive', { renew: ConnectionId.parse('cnx_ben') }))).toBe('404 No such account of yours to sign in to again.');
  });

  it('records a provider that fails on the way back as the sign-in\'s problem', async () => {
    const w = await world({ decl: PROVIDER, settings: { clients: { google: { clientId: 'g', clientSecret: 's' } } }, fetch: () => { throw new Error('offline'); } });
    const started = await w.service.connect(ADA, CAL);
    if (!('url' in started)) throw new Error('expected a URL');
    const answer = await w.service.callback({ state: stateOf(started.url), code: 'c' }, browserOf(started));
    expect(answer.problem).toBe('Couldn\'t reach Google; try again.');
    // the provider refused the person
    const again = await w.service.connect(ADA, CAL);
    if (!('url' in again)) throw new Error('expected a URL');
    expect((await w.service.callback({ state: stateOf(again.url), error: 'access_denied' }, browserOf(again))).problem).toBe('You didn\'t allow access at Google.');
  });

  it('marks a sign-in whose tokens can\'t be read or refreshed, and a run gets no token for it', async () => {
    const w = await world({ decl: PROVIDER, settings: { clients: { google: { clientId: 'g', clientSecret: 's' } } }, fetch: () => new Response('', { status: 400 }) });
    const id = ConnectionId.parse('cnx_ada');
    const secret = await w.secrets.store({ owner: ADA, name: 'conn', value: JSON.stringify({ not: 'credentials' }) });
    await w.store.table('connections').insert({
      id, system: CAL, provider: 'google', owner: ADA, status: 'connected', settings: {}, fns: {}, share: { visibility: 'private', with: [] }, createdAt: 1, updatedAt: 1, credentials: secret,
    });
    expect(await status(w.service.providerToken(id, ADA))).toMatch(/tokens can't be read/);
    const row = await w.store.table('connections').get(id);
    if (row === undefined) throw new Error('no row');
    expect(await status(w.service.forRun(row))).toMatch(/^409 The sign-in's tokens can't be read/);
    // tokens about to run out, and the provider no longer accepts the refresh: expired
    const credentials = ProviderCredentials.parse({ kind: 'provider', provider: 'google', via: 'hub', accessToken: 'a', refreshToken: 'r', scopes: [], expiresAt: w.now.at + 1_000 });
    const fresh = await w.secrets.store({ owner: ADA, name: 'conn2', value: JSON.stringify(credentials) });
    await w.store.table('connections').update(id, { credentials: fresh });
    expect(await status(w.service.providerToken(id, ADA))).toMatch(/Google no longer accepts this sign-in/);
    expect(await w.store.table('connections').get(id)).toMatchObject({ status: 'expired', problem: 'Google no longer accepts this sign-in; connect again.' });
  });
});
