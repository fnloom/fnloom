/**
 * Several accounts per person (a work and a personal Google account): adding a second account beside the first,
 * connecting one again renewing it, the default (first, chosen, moved on disconnect), a call naming its account by email
 * or name, a refresh per account, the data step that gives rows stored before it their default, and privacy (a
 * person's accounts are theirs; a run acting as a shared one lists only that one; admins see counts).
 */
import { ActorId, ConnectionId, QualifiedName, SystemName, type ConnectDecl, type SystemRecord, type UserConnection } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AesSecretVault, SecretBox } from '../api/secrets.ts';
import { TEST_KEYS, testManifest } from '../api/testing/rig.ts';
import { linkServer, TestSystem } from '../execution/testing.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { markDefaultAccounts } from './accounts.ts';
import { connectionsEnv } from './env.ts';
import type { ConnectStart } from './index.ts';
import { ProviderSignIns } from './providers.ts';
import { seal } from './seal.ts';
import { StoreConnectionService } from './service.ts';

const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const CAL = SystemName.parse('cal');
const OAUTH: ConnectDecl = {
  title: 'Calendar', description: 'Your calendar.', how: { flow: 'oauth' }, settings: { name: 'object', props: {} },
  fns: { list_events: { on: true, ask: false }, delete_event: { on: true, ask: true } },
};
const PROVIDER: ConnectDecl = { ...OAUTH, how: { flow: 'provider', provider: 'google', scopes: ['https://www.googleapis.com/auth/calendar.events'] } };
const SERVICE = 'https://relay.test/api/connect';

/** A fn of the calendar that names its account by its `account` arg, and one that names none. */
const LIST = { name: QualifiedName.parse('cal/list_events'), system: 'cal', decl: { tags: [], connectAccount: { arg: 'account' } } };
const PLAIN = { name: QualifiedName.parse('cal/delete_event'), system: 'cal', decl: { tags: [] } };

/**
 * fnloom.com and Google, faked: each claim seals the next account's tokens (`at-1`, `at-2`…, running out in a minute,
 * so the next use refreshes them), Google names the account a token is for, and a refresh is recorded.
 */
function google(emails: readonly string[]) {
  const refreshed: string[] = [];
  let claims = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init?.body === 'string' ? init.body : '{}';
    if (url.endsWith('/providers')) return Response.json({ providers: { google: { scopes: ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events'] } } });
    if (url.endsWith('/claim')) {
      claims += 1;
      const { key } = z.object({ key: z.string() }).parse(JSON.parse(body));
      return Response.json({ sealed: seal(JSON.stringify({ provider: 'google', accessToken: `at-${claims}`, refreshToken: `rt-${claims}`, expiresIn: 60 }), key, 'google') });
    }
    if (url.endsWith('/google/refresh')) {
      const { refreshToken } = z.object({ refreshToken: z.string() }).parse(JSON.parse(body));
      refreshed.push(refreshToken);
      return Response.json({ accessToken: `${refreshToken.replace('rt', 'at')}-new`, expiresIn: 3600 });
    }
    if (url.includes('openidconnect.googleapis.com')) {
      const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? '';
      const n = Number(/^at-(\d+)/.exec(token)?.[1] ?? '0');
      const email = emails[n - 1];
      return email === undefined ? new Response('no', { status: 500 }) : Response.json({ email });
    }
    return new Response('no', { status: 404 });
  };
  return { fetch, refreshed };
}

async function world(decl: ConnectDecl = OAUTH, emails: readonly string[] = []) {
  const store = await testStore();
  const row: SystemRecord = { name: CAL, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: 'h', actor: ADA };
  await store.table('systems').insert(row);
  const hub = linkServer();
  const system = new TestSystem('cal', hub);
  const now = { at: 1_000 };
  const relay = google(emails);
  const secrets = new AesSecretVault({ store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => now.at });
  const service = new StoreConnectionService({
    store, secrets, bus: new RecordingBus(), log: memoryLog().log, clock: () => now.at, settings: connectionsEnv.parse(), hubUrl: 'http://127.0.0.1:4310',
    catalog: { manifest: (name) => Promise.resolve(name === CAL ? testManifest(CAL, { connect: decl }) : undefined), check: () => Promise.resolve([]), fn: () => Promise.resolve(undefined) },
    link: { connection: (name) => (name === CAL ? system.connection(hub) : undefined) },
    signIns: new ProviderSignIns({ service: SERVICE, clients: {} }, { fetch: relay.fetch, clock: () => now.at }),
  });
  /** The callback's cookies for a started sign-in. */
  const browserOf = (started: ConnectStart): Record<string, string> => ('binding' in started ? { [started.binding.cookie]: started.binding.value } : {});
  /** Connect an account all the way through the callback (an OAuth system's: the account its code names). */
  const connect = async (who: ActorId, code = 'c'): Promise<void> => {
    now.at += 10;
    const started = await service.connect(who, CAL);
    if (!('url' in started)) throw new Error('expected a URL');
    const state = new URL(started.url).searchParams.get('state') ?? '';
    const answer = await service.callback(decl.how.flow === 'provider' ? { state, handle: 'h', provider: 'google' } : { state, code }, browserOf(started));
    if (answer.problem !== undefined) throw new Error(answer.problem);
  };
  // an OAuth system names the account its code is for
  system.behaviour.connectFinish = (input) => {
    const code = 'params' in input.answer ? input.answer.params['code'] ?? '' : '';
    return { account: { label: code }, credentials: { access: `access-${code}` } };
  };
  const rows = async (who: ActorId = ADA): Promise<UserConnection[]> => (await store.table('connections').find({ where: { owner: who }, limit: 50 })).items.sort((a, b) => a.createdAt - b.createdAt);
  return { store, service, system, now, relay, connect, rows };
}

describe('several accounts per person', () => {
  it('adds a second account beside the first, which stays the default', async () => {
    const w = await world();
    await w.connect(ADA, 'ada@work.example');
    await w.connect(ADA, 'ada@home.example');
    const [work, home] = await w.rows();
    expect([work?.account?.label, work?.isDefault, work?.status]).toEqual(['ada@work.example', true, 'connected']);
    expect([home?.account?.label, home?.isDefault === true, home?.status]).toEqual(['ada@home.example', false, 'connected']);
    const [page] = await w.service.pages(ADA);
    expect(page?.connections.map((c) => c.account?.label).sort()).toEqual(['ada@home.example', 'ada@work.example']);
  });

  it('connecting an account again renews it, keeping its settings, name and default, rather than adding it twice', async () => {
    const w = await world();
    await w.connect(ADA, 'ada@work.example');
    const [first] = await w.rows();
    if (first === undefined) throw new Error('no account');
    await w.service.update(ADA, { connection: first.id, name: 'work', settings: { calendars: ['team'] } });
    await w.service.refreshed(CAL, { connection: first.id, update: { expired: 'Google said no.' } });
    await w.connect(ADA, 'ADA@work.example');
    const rows = await w.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.id, status: 'connected', name: 'work', isDefault: true, settings: { calendars: ['team'] } });
    expect(rows[0]?.problem).toBeUndefined();
    expect((await w.service.forRun(rows[0] ?? first)).credentials).toEqual({ access: 'access-ADA@work.example' });
  });

  it('uses the default when a call names no account, and the account a call names by email, name or id', async () => {
    const w = await world();
    await w.connect(ADA, 'ada@work.example');
    await w.connect(ADA, 'ada@home.example');
    const [work, home] = await w.rows();
    if (work === undefined || home === undefined) throw new Error('no accounts');
    await w.service.update(ADA, { connection: home.id, name: 'Personal' });
    const gate = await w.service.gate(ADA, new Set());
    expect(gate.fn(LIST)).toMatchObject({ state: 'ready', connection: { id: work.id } });
    expect(gate.fn(LIST, { account: 'ADA@HOME.example' })).toMatchObject({ state: 'ready', connection: { id: home.id } });
    expect(gate.fn(LIST, { account: 'personal' })).toMatchObject({ state: 'ready', connection: { id: home.id } });
    expect(gate.fn(LIST, { account: home.id })).toMatchObject({ state: 'ready', connection: { id: home.id } });
    // a fn that declares no account arg always acts as the default, whatever its args say
    expect(gate.fn(PLAIN, { account: 'personal' })).toMatchObject({ state: 'ready', connection: { id: work.id } });
    // an account the person has none of is refused, naming the ones they have
    expect(gate.fn(LIST, { account: 'boss@work.example' })).toEqual({
      state: 'no-account', page: 'Calendar', named: 'boss@work.example', accounts: ['ada@work.example', 'Personal (ada@home.example)'],
    });
    // the person makes the other the default: calls that name none use it now
    await w.service.update(ADA, { connection: home.id, isDefault: true });
    const after = await w.service.gate(ADA, new Set());
    expect(after.fn(LIST)).toMatchObject({ state: 'ready', connection: { id: home.id } });
    expect((await w.rows()).map((row) => row.isDefault === true)).toEqual([false, true]);
  });

  it('does not act as another account when the default expired', async () => {
    const w = await world();
    await w.connect(ADA, 'ada@work.example');
    await w.connect(ADA, 'ada@home.example');
    const [work, home] = await w.rows();
    if (work === undefined || home === undefined) throw new Error('no accounts');
    await w.service.refreshed(CAL, { connection: work.id, update: { expired: 'Google said no.' } });
    const gate = await w.service.gate(ADA, new Set());
    expect(gate.fn(LIST)).toEqual({ state: 'missing', page: 'Calendar' });
    expect(gate.fn(LIST, { account: 'ada@home.example' })).toMatchObject({ state: 'ready', connection: { id: home.id } });
    // and only a connected account can be made the default
    await expect(w.service.update(ADA, { connection: work.id, isDefault: true })).rejects.toThrow(/Only a connected account/);
  });

  it('renames an account, and refuses a name another of the person\'s accounts has', async () => {
    const w = await world();
    await w.connect(ADA, 'ada@work.example');
    await w.connect(ADA, 'ada@home.example');
    const [work, home] = await w.rows();
    if (work === undefined || home === undefined) throw new Error('no accounts');
    await expect(w.service.update(ADA, { connection: work.id, name: ' Work ' })).resolves.toMatchObject({ name: 'Work' });
    await expect(w.service.update(ADA, { connection: home.id, name: 'work' })).rejects.toThrow(/already called/);
    await expect(w.service.update(ADA, { connection: home.id, name: 'ada@work.example' })).rejects.toThrow(/already called/);
    expect((await w.service.update(ADA, { connection: work.id, name: null })).name).toBeUndefined();
    expect((await w.rows())[0]?.name).toBeUndefined();
  });

  it('disconnecting one account leaves the other, which becomes the default', async () => {
    const w = await world();
    await w.connect(ADA, 'ada@work.example');
    await w.connect(ADA, 'ada@home.example');
    const [work, home] = await w.rows();
    if (work === undefined || home === undefined) throw new Error('no accounts');
    expect(await w.service.disconnect(ADA, work.id)).toBe(true);
    const left = await w.rows();
    expect(left.map((row) => [row.id, row.isDefault])).toEqual([[home.id, true]]);
    expect((await w.service.gate(ADA, new Set())).fn(LIST)).toMatchObject({ state: 'ready', connection: { id: home.id } });
    // disconnecting an account that isn't the default leaves the default alone
    await w.connect(ADA, 'ada@third.example');
    const third = (await w.rows()).find((row) => row.account?.label === 'ada@third.example');
    if (third === undefined) throw new Error('no third');
    await w.service.disconnect(ADA, third.id);
    expect((await w.rows()).map((row) => [row.id, row.isDefault])).toEqual([[home.id, true]]);
  });

  it('a run names its account and the person\'s accounts, the default first; never their credentials', async () => {
    const w = await world();
    await w.connect(ADA, 'ada@work.example');
    await w.connect(ADA, 'ada@home.example');
    const [work, home] = await w.rows();
    if (work === undefined || home === undefined) throw new Error('no accounts');
    const run = await w.service.forRun(home, ADA);
    expect(run.account).toEqual({ id: home.id, label: 'ada@home.example', isDefault: false, status: 'connected' });
    expect(run.accounts).toEqual([
      { id: work.id, label: 'ada@work.example', isDefault: true, status: 'connected' },
      { id: home.id, label: 'ada@home.example', isDefault: false, status: 'connected' },
    ]);
    expect(run.credentials).toEqual({ access: 'access-ada@home.example' });
  });

  it('keeps a person\'s accounts to themselves: others see none, and a run acting as a shared one lists only it', async () => {
    const w = await world();
    await w.connect(ADA, 'ada@work.example');
    await w.connect(ADA, 'ada@home.example');
    const [work, home] = await w.rows();
    if (work === undefined || home === undefined) throw new Error('no accounts');
    expect((await w.service.pages(BEN))[0]?.connections).toEqual([]);
    await expect(w.service.update(BEN, { connection: home.id, isDefault: true })).rejects.toThrow(/no connection/);
    await expect(w.service.update(BEN, { connection: home.id, name: 'mine' })).rejects.toThrow(/no connection/);
    await expect(w.service.disconnect(BEN, home.id)).rejects.toThrow(/no connection/);
    // Ada shares her work account with Ben: his calls act as it, and can't reach her other account by naming it
    await w.service.update(ADA, { connection: work.id, share: { visibility: 'shared', with: [BEN] } });
    const gate = await w.service.gate(BEN, new Set());
    expect(gate.fn(LIST)).toMatchObject({ state: 'ready', connection: { id: work.id } });
    expect(gate.fn(LIST, { account: 'ada@home.example' })).toEqual({ state: 'missing', page: 'Calendar' });
    const run = await w.service.forRun(work, BEN);
    expect(run.accounts).toEqual([{ id: work.id, label: 'ada@work.example', isDefault: true, status: 'connected' }]);
  });

  it('refreshes each account\'s own tokens (a provider sign-in the hub makes), and counts them for admins only as a number', async () => {
    const w = await world(PROVIDER, ['ada@work.example', 'ada@home.example']);
    await w.connect(ADA);
    await w.connect(ADA);
    const [work, home] = await w.rows();
    if (work === undefined || home === undefined) throw new Error('no accounts');
    expect([work.account?.label, home.account?.label]).toEqual(['ada@work.example', 'ada@home.example']);
    expect([work.isDefault, home.isDefault === true]).toEqual([true, false]);
    // each token runs out within the refresh window: using the home account refreshes only its own
    const token = await w.service.providerToken(home.id, ADA);
    expect(token).toMatchObject({ token: 'at-2-new', account: 'ada@home.example' });
    expect(w.relay.refreshed).toEqual(['rt-2']);
    expect(await w.service.providerToken(work.id, ADA)).toMatchObject({ token: 'at-1-new', account: 'ada@work.example' });
    expect(w.relay.refreshed).toEqual(['rt-2', 'rt-1']);
    await expect(w.service.providerToken(home.id, BEN)).rejects.toThrow(/gone/);
    // an admin's sign-in apps count the sign-ins, never naming whose
    const google = (await w.service.signInApps()).find((app) => app.provider === 'google');
    expect(google?.connections).toBe(2);
    expect(JSON.stringify(google)).not.toContain('ada@');
  });

  it('a sign-in the hub couldn\'t name is added, never taken for another unnamed account', async () => {
    const w = await world(PROVIDER, []);
    // Google names neither account here: each goes by the provider's name, which says nothing about which account
    await w.connect(ADA);
    await w.connect(ADA);
    expect((await w.rows()).map((row) => [row.account?.label, row.isDefault === true])).toEqual([['Google', true], ['Google', false]]);
  });
});

describe('how each account was signed in (via and scopes)', () => {
  it('keeps a sign-in through fnloom.com as connect, with its scopes, on the row, the run\'s accounts and the token', async () => {
    const w = await world(PROVIDER, ['ada@work.example']);
    await w.connect(ADA);
    const [work] = await w.rows();
    if (work === undefined) throw new Error('no account');
    expect([work.via, work.scopes]).toEqual(['connect', ['https://www.googleapis.com/auth/calendar.events']]);
    const token = await w.service.providerToken(work.id, ADA);
    expect(token).toMatchObject({ via: 'connect', scopes: ['https://www.googleapis.com/auth/calendar.events'] });
    const run = await w.service.forRun(work, ADA);
    expect(run.account).toMatchObject({ via: 'connect', scopes: ['https://www.googleapis.com/auth/calendar.events'] });
    expect(run.credentials).toMatchObject({ via: 'connect' });
  });

  it('fills the way and scopes of sign-ins stored before them from their sealed tokens: fnloom.com as connect, the hub\'s own app as own', async () => {
    const w = await world(PROVIDER, ['ada@work.example']);
    await w.connect(ADA);
    const [made] = await w.rows();
    if (made === undefined) throw new Error('no account');
    // as an older hub stored it: no way or scopes in plain
    await w.store.table('connections').update(made.id, { via: undefined, scopes: undefined });
    // and one made with the hub's own Google app, stored the same way
    const secrets = new AesSecretVault({ store: w.store, box: new SecretBox(TEST_KEYS.secretKey), clock: () => 1 });
    const id = ConnectionId.parse('cnx_own');
    const secret = await secrets.store({ name: 'connection:cnx_own', owner: BEN, value: JSON.stringify({ kind: 'provider', provider: 'google', via: 'hub', accessToken: 'at-own', scopes: ['https://www.googleapis.com/auth/drive.readonly'] }) });
    await w.store.table('connections').insert({
      id, system: CAL, provider: 'google', owner: BEN, status: 'connected', account: { label: 'ben@example.com' }, credentials: secret,
      settings: {}, fns: {}, share: { visibility: 'private', with: [] }, createdAt: 1, updatedAt: 1,
    });
    expect(await w.service.fillSignInWays()).toBe(2);
    expect((await w.rows(ADA))[0]).toMatchObject({ via: 'connect', scopes: ['https://www.googleapis.com/auth/calendar.events'] });
    expect((await w.rows(BEN))[0]).toMatchObject({ via: 'own', scopes: ['https://www.googleapis.com/auth/drive.readonly'] });
    expect(await w.service.fillSignInWays()).toBe(0);
  });
});

describe('the default-account data step', () => {
  it('gives each person\'s connections stored before several accounts their newest connected one as default, once', async () => {
    const store = await testStore();
    const base = { system: CAL, settings: {}, fns: {}, share: { visibility: 'private' as const, with: [] }, updatedAt: 1 };
    const row = (id: string, owner: ActorId, status: UserConnection['status'], createdAt: number): UserConnection => ({ ...base, id: ConnectionId.parse(id), owner, status, createdAt });
    await store.table('connections').putAll([
      row('cnx_a1', ADA, 'connected', 1), row('cnx_a2', ADA, 'connected', 2), row('cnx_a3', ADA, 'expired', 3), row('cnx_a4', ADA, 'pending', 4),
      row('cnx_b1', BEN, 'expired', 1),
    ]);
    expect(await markDefaultAccounts(store)).toBe(2);
    const all = (await store.table('connections').find({ limit: 10 })).items;
    expect(all.filter((r) => r.isDefault === true).map((r) => r.id).sort()).toEqual(['cnx_a2', 'cnx_b1']);
    expect(await markDefaultAccounts(store)).toBe(0);
  });
});
