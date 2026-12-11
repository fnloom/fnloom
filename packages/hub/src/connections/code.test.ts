/**
 * Sign in with a code through fnloom Connect (fnloom.com faked): the hub asks for a code, polls fnloom.com on its own
 * honouring `interval` and `slow_down`, and stores the connection exactly as the redirect flow does (`via: connect`,
 * scopes, a second account added beside the first, a known one renewed with its email as the login hint). Pending,
 * slow down, expired, denied, cancelled, and who may read a sign-in.
 */
import { ActorId, SystemName, type ConnectDecl, type ConnectionId, type SystemRecord, type UserConnection } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { TEST_KEYS, testManifest } from '../api/testing/rig.ts';
import { linkServer, TestSystem } from '../execution/testing.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { connectionsEnv } from './env.ts';
import { ProviderSignIns, type OwnClient } from './providers.ts';
import { seal } from './seal.ts';
import { StoreConnectionService } from './service.ts';

const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const CAL = SystemName.parse('cal');
const EVENTS = 'https://www.googleapis.com/auth/calendar.events';
const PROVIDER: ConnectDecl = {
  title: 'Calendar', description: 'Your calendar.', how: { flow: 'provider', provider: 'google', scopes: [EVENTS] }, settings: { name: 'object', props: {} },
  fns: { list_events: { on: true, ask: false } },
};
const OAUTH: ConnectDecl = { ...PROVIDER, how: { flow: 'oauth' } };
const SERVICE = 'https://relay.test/api/connect';
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

/** What fnloom.com answers a poll: each code sign-in's answers in turn (the last one repeats). */
type Answer = 'pending' | { slow_down: number } | 'expired' | 'denied' | 'failed' | { done: string };

/** fnloom.com faked: the code asks it got, every poll, and answers scripted per code sign-in (in the order they were asked for). */
function relay() {
  const asks: Array<Record<string, unknown>> = [];
  const polls: string[] = [];
  const scripts: Answer[][] = [];
  const keys = new Map<string, string>();
  let tokens = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
    if (url.endsWith('/providers')) return Response.json({ providers: { google: { scopes: ['openid', 'email', EVENTS] } } });
    if (url.endsWith('/device')) {
      const ask = z.object({ key: z.string() }).loose().parse(body);
      asks.push(ask);
      const n = asks.length;
      keys.set(`dc-${n}`, ask.key);
      return Response.json({
        device_code: `dc-${n}`, user_code: `BCDF-GHJ${'KLMNPQRSTV'[n] ?? 'K'}`, verification_uri: 'https://fnloom.test/connect/code',
        verification_uri_complete: `https://fnloom.test/connect/code?code=BCDF-GHJK`, expires_in: 600, interval: 5,
      });
    }
    if (url.endsWith('/device/token')) {
      const { device_code: code, key } = z.object({ device_code: z.string(), key: z.string() }).parse(body);
      polls.push(code);
      if (keys.get(code) !== key) return Response.json({ error: 'expired_token' }, { status: 400 });
      const script = scripts[Number(code.slice(3)) - 1] ?? ['pending'];
      const answer = (script.length > 1 ? script.shift() : script[0]) ?? 'pending';
      if (answer === 'pending') return Response.json({ error: 'authorization_pending' }, { status: 400 });
      if (answer === 'expired') return Response.json({ error: 'expired_token' }, { status: 400 });
      if (answer === 'denied') return Response.json({ error: 'access_denied' }, { status: 400 });
      if (answer === 'failed') return Response.json({ error: 'exchange_failed' }, { status: 400 });
      if ('slow_down' in answer) return Response.json({ error: 'slow_down', interval: answer.slow_down }, { status: 400 });
      tokens += 1;
      return Response.json({ provider: 'google', sealed: seal(JSON.stringify({ provider: 'google', accessToken: `at-${answer.done}`, refreshToken: `rt-${tokens}`, expiresIn: 3600, scope: `openid email ${EVENTS}` }), key, 'google') });
    }
    if (url.includes('openidconnect.googleapis.com')) {
      const token = new Headers(init?.headers).get('authorization')?.replace('Bearer at-', '') ?? '';
      return Response.json({ email: token });
    }
    return new Response('no', { status: 404 });
  };
  return { fetch, asks, polls, scripts };
}

async function world(o: { decl?: ConnectDecl; own?: Partial<Record<'google', OwnClient>> } = {}) {
  const store = await testStore();
  const row: SystemRecord = { name: CAL, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: 'h', actor: ADA };
  await store.table('systems').insert(row);
  const hub = linkServer();
  const system = new TestSystem('cal', hub);
  const now = { at: 1_000 };
  const fake = relay();
  const secrets = new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => now.at });
  const service = new StoreConnectionService({
    store, secrets, bus: new RecordingBus(), log: memoryLog().log, clock: () => now.at, settings: connectionsEnv.parse(), hubUrl: 'http://127.0.0.1:4310',
    catalog: { manifest: (name) => Promise.resolve(name === CAL ? testManifest(CAL, { connect: o.decl ?? PROVIDER }) : undefined), check: () => Promise.resolve([]), fn: () => Promise.resolve(undefined) },
    link: { connection: (name) => (name === CAL ? system.connection(hub) : undefined) },
    signIns: new ProviderSignIns({ service: SERVICE, clients: o.own ?? {} }, { fetch: fake.fetch, clock: () => now.at }),
    hubName: () => Promise.resolve('Kitchen hub'),
  });
  const rows = async (who: ActorId = ADA): Promise<UserConnection[]> => (await store.table('connections').find({ where: { owner: who }, limit: 50 })).items.sort((a, b) => a.createdAt - b.createdAt);
  /** Let `seconds` pass, for the clock and the hub's poll timers. */
  const wait = async (seconds: number): Promise<void> => { now.at += seconds * 1000; await vi.advanceTimersByTimeAsync(seconds * 1000); };
  /** Sign in with a code all the way: fnloom.com answers `script` to the polls. */
  const signIn = async (script: Answer[], options: { renew?: ConnectionId } = {}): Promise<ConnectionId> => {
    fake.scripts.push(script);
    const code = await service.connectCode(ADA, { system: CAL }, { ...options, origin: 'http://100.64.0.7:4310' });
    for (let i = 0; i < 20 && (await service.codeStatus(ADA, code.id)).status === 'waiting'; i++) await wait(5);
    return code.id;
  };
  return { store, service, now, fake, rows, wait, signIn };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('sign in with a code', () => {
  it('asks fnloom.com for a code naming the hub, polls until it is done, and stores the account as the redirect flow does', async () => {
    const w = await world();
    w.fake.scripts.push(['pending', 'pending', { done: 'ada@work.example' }]);
    const code = await w.service.connectCode(ADA, { system: CAL }, { origin: 'http://100.64.0.7:4310' });
    expect(code).toMatchObject({ userCode: 'BCDF-GHJL', verificationUri: 'https://fnloom.test/connect/code', expiresAt: 1_000 + 600_000 });
    expect(code.verificationUriComplete).toMatch(/^https:\/\/fnloom\.test\/connect\/code\?code=/);
    // the hub's name and the address the person is using (a Tailscale address here, which the hub doesn't know: its own)
    expect(w.fake.asks[0]).toMatchObject({ provider: 'google', scopes: `openid email ${EVENTS}`, hub: { name: 'Kitchen hub', address: 'http://127.0.0.1:4310' } });
    expect(w.fake.asks[0]?.['login_hint']).toBeUndefined();
    expect(await w.service.codeStatus(ADA, code.id)).toMatchObject({ status: 'waiting' });
    expect((await w.rows())[0]?.status).toBe('pending');
    // nothing until the interval has passed
    await w.wait(4);
    expect(w.fake.polls).toEqual([]);
    await w.wait(1);
    expect(w.fake.polls).toEqual(['dc-1']);
    await w.wait(10);
    const status = await w.service.codeStatus(ADA, code.id);
    expect(w.fake.polls).toHaveLength(3);
    expect(status.status).toBe('connected');
    expect(status.connection).toMatchObject({ id: code.id, status: 'connected', account: { label: 'ada@work.example', detail: 'Signed in through fnloom.com' }, via: 'connect', scopes: ['openid', 'email', EVENTS], isDefault: true });
    // done: no more polls
    await w.wait(30);
    expect(w.fake.polls).toHaveLength(3);
  });

  it('waits longer when fnloom.com says slow_down', async () => {
    const w = await world();
    w.fake.scripts.push([{ slow_down: 10 }, { done: 'ada@work.example' }]);
    const code = await w.service.connectCode(ADA, { system: CAL });
    await w.wait(5);
    expect(w.fake.polls).toHaveLength(1);
    await w.wait(9);
    expect(w.fake.polls).toHaveLength(1);
    await w.wait(1);
    expect(w.fake.polls).toHaveLength(2);
    expect((await w.service.codeStatus(ADA, code.id)).status).toBe('connected');
  });

  it('ends when fnloom.com says the code expired, and when the hub sees it run out', async () => {
    const w = await world();
    const id = await w.signIn(['pending', 'expired']);
    expect(await w.service.codeStatus(ADA, id)).toMatchObject({ status: 'expired', problem: matching(/expired/) });
    expect((await w.rows())[0]).toMatchObject({ status: 'failed' });

    const late = await world();
    late.fake.scripts.push(['pending']);
    const code = await late.service.connectCode(ADA, { system: CAL });
    late.now.at += 600_000;
    await late.wait(5);
    expect(late.fake.polls).toEqual([]);
    expect((await late.service.codeStatus(ADA, code.id)).status).toBe('expired');
  });

  it('says so when the person cancels at fnloom.com or the provider, or the provider fails', async () => {
    const w = await world();
    const id = await w.signIn(['denied']);
    expect(await w.service.codeStatus(ADA, id)).toMatchObject({ status: 'failed', problem: 'The sign-in was cancelled, at fnloom.com or at Google.' });
    const failed = await w.signIn(['failed']);
    expect(await w.service.codeStatus(ADA, failed)).toMatchObject({ status: 'failed', problem: matching(/didn't finish/) });
  });

  it('adds a second account beside the first, which stays the default', async () => {
    const w = await world();
    await w.signIn([{ done: 'ada@work.example' }]);
    const second = await w.signIn([{ done: 'ada@home.example' }]);
    const rows = await w.rows();
    expect(rows.map((r) => [r.account?.label, r.status, r.isDefault === true])).toEqual([['ada@work.example', 'connected', true], ['ada@home.example', 'connected', false]]);
    expect((await w.service.codeStatus(ADA, second)).connection?.account?.label).toBe('ada@home.example');
  });

  it('renews an account the person has, passing its email to fnloom.com as the login hint', async () => {
    const w = await world();
    const first = await w.signIn([{ done: 'ada@work.example' }]);
    await w.service.update(ADA, { connection: first, name: 'work' });
    await w.store.table('connections').update(first, { status: 'expired', problem: 'Google said no.' });
    const again = await w.signIn([{ done: 'ada@work.example' }], { renew: first });
    expect(w.fake.asks[1]?.['login_hint']).toBe('ada@work.example');
    const rows = await w.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first, status: 'connected', name: 'work', isDefault: true });
    // the code sign-in's own row went; its status names the renewed account
    expect(again).not.toBe(first);
    expect((await w.service.codeStatus(ADA, again)).connection?.id).toBe(first);
  });

  it('refuses to renew someone else’s account', async () => {
    const w = await world();
    const first = await w.signIn([{ done: 'ada@work.example' }]);
    await expect(w.service.connectCode(BEN, { system: CAL }, { renew: first })).rejects.toMatchObject({ status: 404 });
  });

  it('cancels: the pending sign-in goes and fnloom.com is no longer polled', async () => {
    const w = await world();
    w.fake.scripts.push(['pending']);
    const code = await w.service.connectCode(ADA, { system: CAL });
    await w.wait(5);
    expect(await w.service.cancelCode(ADA, code.id)).toBe(true);
    expect(await w.service.codeStatus(ADA, code.id)).toMatchObject({ status: 'cancelled' });
    expect(await w.rows()).toEqual([]);
    await w.wait(30);
    expect(w.fake.polls).toHaveLength(1);
    expect(await w.service.cancelCode(ADA, code.id)).toBe(false);
  });

  it('is the person’s own: someone else can neither read nor cancel it', async () => {
    const w = await world();
    w.fake.scripts.push(['pending']);
    const code = await w.service.connectCode(ADA, { system: CAL });
    await expect(w.service.codeStatus(BEN, code.id)).rejects.toMatchObject({ status: 404 });
    await expect(w.service.cancelCode(BEN, code.id)).rejects.toMatchObject({ status: 404 });
  });

  it('is only through fnloom.com: not with the hub’s own app, nor for a system that signs in itself', async () => {
    const own = await world({ own: { google: { clientId: 'id', clientSecret: 'secret' } } });
    await expect(own.service.connectCode(ADA, { system: CAL })).rejects.toMatchObject({ status: 409, message: matching(/its own app/) });
    const oauth = await world({ decl: OAUTH });
    await expect(oauth.service.connectCode(ADA, { system: CAL })).rejects.toMatchObject({ status: 422 });
  });

  it('after a restart, says the sign-in must start again', async () => {
    const w = await world();
    w.fake.scripts.push(['pending']);
    const code = await w.service.connectCode(ADA, { system: CAL });
    const fresh = new StoreConnectionService({
      store: w.store, secrets: new AesSecretVault({ store: w.store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => w.now.at }), bus: new RecordingBus(), log: memoryLog().log,
      clock: () => w.now.at, settings: connectionsEnv.parse(), hubUrl: 'http://127.0.0.1:4310',
      catalog: { manifest: () => Promise.resolve(undefined), check: () => Promise.resolve([]), fn: () => Promise.resolve(undefined) }, link: { connection: () => undefined },
    });
    expect(await fresh.codeStatus(ADA, code.id)).toMatchObject({ status: 'failed', problem: matching(/restarted/) });
    await w.service.cancelCode(ADA, code.id);
  });
});
