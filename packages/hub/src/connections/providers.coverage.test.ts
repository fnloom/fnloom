/**
 * Provider sign-ins, what the main test leaves out: fnloom Connect's provider list kept and retried, why fnloom.com
 * can't sign in, the default way, the refusals before a sign-in starts, a provider's error on the way back, code
 * sign-ins (begin and every poll answer), refreshes through both ways, the account name each provider gives, and the
 * token endpoint's and fnloom Connect's failures.
 */
import { ConnectionNeeded, type ProviderCredentials } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ProviderSignIns, SignInProblem, type OwnClient, type PendingSignIn, type ProviderSettings } from './providers.ts';
import { seal, sealKeys } from './seal.ts';

const SERVICE = 'https://relay.test/api/connect/';
const REDIRECT = 'http://127.0.0.1:4310/connect/callback';
const GOOGLE_SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events'];

type Handler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

/** Sign-ins over a fetch that answers by URL. */
function signIns(handler: Handler, settings: Partial<ProviderSettings> = {}, options: { now?: () => number; ownApps?: Partial<Record<'google' | 'github', OwnClient>> } = {}) {
  const calls: string[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    return Promise.resolve(handler(url, init));
  };
  const signIns = new ProviderSignIns({ service: SERVICE, clients: {}, ...settings }, {
    fetch: fetcher, clock: options.now ?? (() => 1_000_000), timeout: 1_000, ...(options.ownApps === undefined ? {} : { ownApps: () => Promise.resolve(options.ownApps ?? {}) }),
  });
  return { signIns, calls };
}

const problem = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; return ''; } catch (error) { return `${error instanceof Error ? error.name : ''}: ${error instanceof Error ? error.message : String(error)}`; }
};

const listing = (providers: Record<string, string[]>): Response => Response.json({ providers: Object.fromEntries(Object.entries(providers).map(([p, scopes]) => [p, { scopes }])) });

describe('fnloom Connect\'s provider list', () => {
  it('is kept an hour, the last answer kept when fnloom.com fails, and a failure tried again after a minute', async () => {
    let now = 0;
    let up = true;
    const { signIns: s, calls } = signIns(() => (up ? listing({ google: GOOGLE_SCOPES }) : new Response('down', { status: 503 })), {}, { now: () => now });
    expect(Object.keys(await s.listing() ?? {})).toEqual(['google']);
    now = 30 * 60_000;
    await s.listing();
    expect(calls).toHaveLength(1);
    up = false;
    now = 61 * 60_000;
    expect(Object.keys(await s.listing() ?? {})).toEqual(['google']);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe('GET https://relay.test/api/connect/providers');
  });

  it('never answering: undefined, asked again only after a minute; off: never asked', async () => {
    let now = 0;
    const { signIns: s, calls } = signIns(() => { throw new Error('offline'); }, {}, { now: () => now });
    expect(await s.listing()).toBeUndefined();
    now = 30_000;
    expect(await s.listing()).toBeUndefined();
    expect(calls).toHaveLength(1);
    now = 61_000;
    await s.listing();
    expect(calls).toHaveLength(2);
    const off = signIns(() => listing({}), { service: undefined });
    expect(await off.signIns.listing()).toBeUndefined();
    expect(off.calls).toEqual([]);
  });
});

describe('the ways to sign in', () => {
  it('says why fnloom.com can\'t: a restricted scope, off, unreachable, not listed, a scope it doesn\'t allow', async () => {
    const up = signIns(() => listing({ google: GOOGLE_SCOPES, github: ['read:user'] })).signIns;
    expect(await up.fnloomWhyNot('google', ['https://www.googleapis.com/auth/gmail.readonly'])).toMatch(/restricted scope/);
    expect(await signIns(() => listing({}), { service: undefined }).signIns.fnloomWhyNot('google', [])).toMatch(/turned off/);
    expect(await signIns(() => { throw new Error('x'); }).signIns.fnloomWhyNot('google', [])).toMatch(/can't be reached/);
    expect(await up.fnloomWhyNot('dropbox', [])).toBe('fnloom.com doesn\'t sign in to Dropbox yet.');
    expect(await up.fnloomWhyNot('github', ['repo'])).toBe('fnloom.com doesn\'t allow repo for GitHub yet.');
    expect(await up.fnloomWhyNot('google', ['https://www.googleapis.com/auth/calendar.events'])).toBeUndefined();
    expect(await up.ways('github', ['repo'])).toEqual({ fnloom: false, hub: false, why: 'fnloom.com doesn\'t allow repo for GitHub yet.' });
  });

  it('defaults to the hub\'s own app, else fnloom.com, else says it can\'t', async () => {
    const own = signIns(() => listing({}), { clients: { github: { clientId: 'id', clientSecret: 'secret' } } }).signIns;
    expect(await own.defaultWay('github')).toBe('hub');
    expect(await own.ownApp('github')).toMatchObject({ clientId: 'id', from: 'env' });
    const admin = signIns(() => listing({}), {}, { ownApps: { github: { clientId: 'admin-id', clientSecret: 's' } } }).signIns;
    expect(await admin.ownApp('github')).toMatchObject({ clientId: 'admin-id', from: 'admin' });
    expect(await signIns(() => listing({ google: GOOGLE_SCOPES })).signIns.defaultWay('google')).toBe('fnloom');
    expect(await problem(signIns(() => listing({})).signIns.defaultWay('dropbox'))).toMatch(/^SignInProblem: This hub can't sign in to Dropbox: fnloom.com doesn't sign in to Dropbox yet. An admin can add/);
  });
});

describe('starting a sign-in', () => {
  it('through fnloom.com is refused when it is off, when the hub has its own app, and for a restricted scope', async () => {
    expect(await problem(signIns(() => listing({}), { service: undefined }).signIns.begin('google', 'fnloom', [], REDIRECT, 's'))).toMatch(/turned off/);
    expect(await problem(signIns(() => listing({}), {}, { ownApps: { google: { clientId: 'a', clientSecret: 'b' } } }).signIns.begin('google', 'fnloom', [], REDIRECT, 's'))).toMatch(/with its own app/);
    expect(await problem(signIns(() => listing({})).signIns.begin('google', 'fnloom', ['https://mail.google.com/'], REDIRECT, 's'))).toMatch(/restricted scope/);
  });

  it('through fnloom.com names the account it renews; through the hub needs the hub\'s own client', async () => {
    const { url } = await signIns(() => listing({})).signIns.begin('google', 'fnloom', [], REDIRECT, 'state-1', { hint: 'me@example.com' });
    const asked = new URL(url);
    expect(asked.origin + asked.pathname).toBe('https://relay.test/api/connect/google/start');
    expect(asked.searchParams.get('login_hint')).toBe('me@example.com');
    expect(asked.searchParams.get('state')).toBe('state-1');
    expect(await problem(signIns(() => listing({})).signIns.begin('github', 'hub', [], REDIRECT, 's'))).toBe('SignInProblem: This hub has no GitHub client of its own.');
  });

  it('a code sign-in is refused when fnloom.com is off, the hub has its own app, or for a restricted scope, and when fnloom.com gives no code', async () => {
    const hub = { name: 'Home' };
    expect(await problem(signIns(() => listing({}), { service: undefined }).signIns.beginCode('google', [], hub))).toMatch(/no code to sign in with/);
    expect(await problem(signIns(() => listing({}), {}, { ownApps: { google: { clientId: 'a', clientSecret: 'b' } } }).signIns.beginCode('google', [], hub))).toMatch(/works only through fnloom.com/);
    expect(await problem(signIns(() => listing({})).signIns.beginCode('google', ['https://mail.google.com/'], hub))).toMatch(/restricted scope/);
    expect(await problem(signIns(() => Response.json({ device_code: 'x' })).signIns.beginCode('google', [], hub))).toBe('SignInProblem: fnloom Connect gave no code; try again.');
  });

  it('a code sign-in sends the hub\'s name, address and the account it renews, and gives the code to show', async () => {
    const bodies: unknown[] = [];
    const { signIns: s } = signIns((_url, init) => {
      bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
      return Response.json({ device_code: 'dev', user_code: 'ABCD-EFGH', verification_uri: 'https://fnloom.com/code', verification_uri_complete: 'https://fnloom.com/code?c=ABCD', expires_in: '600' });
    });
    const { grant, pending } = await s.beginCode('google', ['https://www.googleapis.com/auth/calendar.events'], { name: 'Home', address: 'https://home.test' }, { hint: 'me@example.com' });
    expect(grant).toEqual({ deviceCode: 'dev', userCode: 'ABCD-EFGH', verificationUri: 'https://fnloom.com/code', verificationUriComplete: 'https://fnloom.com/code?c=ABCD', expiresIn: 600, interval: 5 });
    expect(pending).toMatchObject({ provider: 'google', via: 'fnloom' });
    expect(bodies[0]).toMatchObject({ provider: 'google', hub: { name: 'Home', address: 'https://home.test' }, login_hint: 'me@example.com', scopes: 'openid email https://www.googleapis.com/auth/calendar.events' });
  });
});

describe('the way back', () => {
  const pending: PendingSignIn = { provider: 'google', via: 'hub', scopes: ['email'], verifier: 'v' };

  it('says what the provider said, or that access wasn\'t allowed', async () => {
    const { signIns: s } = signIns(() => listing({}));
    expect(await problem(s.finish(pending, { error: 'access_denied' }, REDIRECT))).toBe('SignInProblem: You didn\'t allow access at Google.');
    expect(await problem(s.finish(pending, { error: 'server_error', error_description: 'Try later' }, REDIRECT))).toBe('SignInProblem: Google said: Try later.');
    expect(await problem(s.finish(pending, { error: 'server_error' }, REDIRECT))).toBe('SignInProblem: Google said: server_error.');
    expect(await problem(s.finish({ ...pending, via: 'fnloom' }, {}, REDIRECT))).toMatch(/fnloom Connect sent nothing back/);
    expect(await problem(s.finish(pending, { code: '' }, REDIRECT))).toBe('SignInProblem: Google sent no code back; connect again.');
  });

  it('refuses tokens fnloom Connect sealed for another provider, and an answer that won\'t open', async () => {
    const keys = sealKeys();
    let sealed = seal(JSON.stringify({ provider: 'microsoft', accessToken: 'a' }), keys.publicKey, 'google');
    const { signIns: s } = signIns(() => Response.json({ sealed }));
    const fnloom: PendingSignIn = { provider: 'google', via: 'fnloom', scopes: [], keys };
    expect(await problem(s.finish(fnloom, { handle: 'h' }, REDIRECT))).toMatch(/answered for another provider/);
    sealed = 'garbage';
    expect(await problem(s.finish(fnloom, { handle: 'h' }, REDIRECT))).toMatch(/couldn't be opened/);
  });

  it('the token endpoint: unreachable, refused, busy, or a refusal in a 200', async () => {
    const client = { github: { clientId: 'id', clientSecret: 'secret' } };
    const pend: PendingSignIn = { provider: 'github', via: 'hub', scopes: ['repo'], verifier: 'v' };
    const by = (handler: Handler) => signIns(handler, { clients: client }).signIns;
    expect(await problem(by(() => { throw new Error('offline'); }).finish(pend, { code: 'c' }, REDIRECT))).toBe('SignInProblem: Couldn\'t reach GitHub; try again.');
    expect(await problem(by(() => new Response('{}', { status: 401 })).finish(pend, { code: 'c' }, REDIRECT))).toBe('SignInProblem: GitHub refused the sign-in (401); connect again.');
    expect(await problem(by(() => new Response('', { status: 502 })).finish(pend, { code: 'c' }, REDIRECT))).toBe('SignInProblem: GitHub is busy (502); try again.');
    expect(await problem(by(() => Response.json({ error: 'bad_verification_code' })).finish(pend, { code: 'c' }, REDIRECT))).toBe('SignInProblem: GitHub refused the sign-in; connect again.');
    // a good answer: the scopes it granted, and when the token runs out
    const credentials = await by(() => Response.json({ access_token: 'tok', expires_in: 60, scope: 'repo,read:user' })).finish(pend, { code: 'c' }, REDIRECT);
    expect(credentials).toMatchObject({ provider: 'github', via: 'hub', accessToken: 'tok', scopes: ['repo', 'read:user'], expiresAt: 1_000_000 + 60_000 });
    expect(credentials.refreshToken).toBeUndefined();
  });
});

describe('polling a code sign-in', () => {
  const keys = sealKeys();
  const pending: PendingSignIn = { provider: 'google', via: 'fnloom', scopes: ['email'], keys };
  const poll = (handler: Handler, p: PendingSignIn = pending) => signIns(handler).signIns.pollCode(p, 'dev');
  const error = (body: Record<string, unknown>, status = 400) => () => Response.json(body, { status });

  it('reads each answer fnloom.com gives', async () => {
    expect(await poll(() => { throw new Error('offline'); })).toEqual({ state: 'pending' });
    expect(await poll(error({ error: 'authorization_pending' }))).toEqual({ state: 'pending' });
    expect(await poll(error({ error: 'slow_down', interval: 30 }))).toEqual({ state: 'slow_down', interval: 30 });
    expect(await poll(error({ error: 'slow_down', interval: 999 }))).toEqual({ state: 'slow_down', interval: 120 });
    expect(await poll(error({ error: 'slow_down' }))).toEqual({ state: 'slow_down', interval: 10 });
    expect(await poll(error({ error: 'expired_token' }))).toEqual({ state: 'expired' });
    expect(await poll(error({}, 429))).toEqual({ state: 'pending' });
    expect(await poll(() => new Response('oops', { status: 502 }))).toEqual({ state: 'pending' });
    expect(await problem(poll(error({ error: 'access_denied' })))).toBe('SignInProblem: The sign-in was cancelled, at fnloom.com or at Google.');
    expect(await problem(poll(error({ error: 'exchange_failed' })))).toBe('SignInProblem: Google didn\'t finish the sign-in. Get a new code and try again.');
    expect(await problem(poll(error({ error: 'nope' }, 403)))).toBe('SignInProblem: fnloom Connect refused (403); get a new code.');
    expect(await problem(poll(() => Response.json({})))).toMatch(/sent nothing back/);
    expect(await problem(poll(() => Response.json({}), { provider: 'google', via: 'fnloom', scopes: [] }))).toMatch(/turned off/);
  });

  it('opens the sealed tokens when it is done', async () => {
    const sealed = seal(JSON.stringify({ provider: 'google', accessToken: 'acc', refreshToken: 'ref', expiresIn: 3600 }), keys.publicKey, 'google');
    const done = await poll(() => Response.json({ sealed }));
    expect(done).toMatchObject({ state: 'done', credentials: { provider: 'google', via: 'fnloom', accessToken: 'acc', refreshToken: 'ref', scopes: ['email'], expiresAt: 1_000_000 + 3_600_000 } });
  });
});

describe('refreshing a sign-in', () => {
  const base: ProviderCredentials = { kind: 'provider', provider: 'github', via: 'hub', accessToken: 'old', refreshToken: 'r1', scopes: ['repo'] };

  it('refuses a pasted token, one without a refresh token, and one the hub\'s app no longer exists for', async () => {
    const { signIns: s } = signIns(() => listing({}));
    expect(await problem(s.refresh({ ...base, via: 'token' }))).toMatch(/^ConnectionNeeded: The GitHub sign-in ran out/);
    const { refreshToken: _dropped, ...noRefresh } = base;
    expect(await problem(s.refresh(noRefresh))).toMatch(/ran out/);
    expect(await problem(s.refresh(base))).toMatch(/no longer has its own GitHub app/);
  });

  it('through the hub\'s app: new tokens kept with the old refresh token, a refusal asks to connect again', async () => {
    const own = (handler: Handler) => signIns(handler, { clients: { github: { clientId: 'id', clientSecret: 'sec' } } }).signIns;
    const fresh = await own(() => Response.json({ access_token: 'new', expires_in: 0, scope: 'repo user' })).refresh(base);
    expect(fresh).toMatchObject({ accessToken: 'new', refreshToken: 'r1', scopes: ['repo', 'user'] });
    expect(fresh.expiresAt).toBeUndefined();
    const kept = await own(() => Response.json({ access_token: 'n2', refresh_token: 'r2' })).refresh(base);
    expect(kept).toMatchObject({ accessToken: 'n2', refreshToken: 'r2', scopes: ['repo'] });
    const refused = await problem(own(() => new Response('', { status: 400 })).refresh(base));
    expect(refused).toMatch(/^ConnectionNeeded: GitHub no longer accepts this sign-in/);
    expect(await problem(own(() => Response.json({ error: 'bad_refresh_token' })).refresh(base))).toMatch(/^ConnectionNeeded: GitHub no longer accepts/);
  });

  it('through fnloom.com: new tokens and scopes, refused when the hub now has its own app or the sign-in ran out', async () => {
    const fnloom: ProviderCredentials = { ...base, provider: 'google', via: 'fnloom' };
    const fresh = await signIns(() => Response.json({ accessToken: 'new', expiresIn: 10, scope: 'openid,email' })).signIns.refresh(fnloom);
    expect(fresh).toMatchObject({ accessToken: 'new', refreshToken: 'r1', scopes: ['openid', 'email'], expiresAt: 1_010_000 });
    expect(await problem(signIns(() => listing({}), {}, { ownApps: { google: { clientId: 'a', clientSecret: 'b' } } }).signIns.refresh(fnloom))).toMatch(/now signs in to Google with its own app/);
    expect(await problem(signIns(() => Response.json({ error: 'expired' }, { status: 400 })).signIns.refresh(fnloom))).toBe('ConnectionNeeded: The sign-in ran out at the provider; connect again.');
  });
});

describe('fnloom Connect\'s refusals', () => {
  const keys = sealKeys();
  const pending: PendingSignIn = { provider: 'google', via: 'fnloom', scopes: [], keys };
  const claim = (handler: Handler) => problem(signIns(handler).signIns.finish(pending, { handle: 'h' }, REDIRECT));

  it('says what it said, or how it answered, or that it can\'t be reached', async () => {
    expect(await claim(() => { throw new Error('offline'); })).toBe('SignInProblem: Couldn\'t reach fnloom Connect; try again.');
    expect(await claim(() => Response.json({ message: 'Claimed already.' }, { status: 404 }))).toBe('SignInProblem: Claimed already.');
    expect(await claim(() => Response.json({ error_description: 'Bad handle.' }, { status: 400 }))).toBe('SignInProblem: Bad handle.');
    expect(await claim(() => Response.json({ error: 'gone' }, { status: 410 }))).toBe('SignInProblem: gone');
    expect(await claim(() => new Response('<html>', { status: 500 }))).toBe('SignInProblem: fnloom Connect refused (500); connect again.');
  });

  it('fails a call made while it is off', async () => {
    const fnloom: ProviderCredentials = { kind: 'provider', provider: 'google', via: 'fnloom', accessToken: 'a', refreshToken: 'r', scopes: [] };
    expect(await problem(signIns(() => listing({}), { service: undefined }).signIns.refresh(fnloom))).toMatch(/turned off/);
  });
});

describe('the signed-in account', () => {
  const account = (provider: Parameters<ProviderSignIns['account']>[0], body: unknown, status = 200) => {
    const { signIns: s, calls } = signIns(() => (typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status })));
    return { name: s.account(provider, 'tok'), calls };
  };

  it('is read from each provider\'s answer', async () => {
    expect(await account('google', { name: 'Me' }).name).toBe('Me');
    expect(await account('microsoft', { userPrincipalName: 'me@corp' }).name).toBe('me@corp');
    expect(await account('microsoft', { displayName: 'Me', mail: '' }).name).toBe('Me');
    const dropbox = account('dropbox', { email: 'd@example.com' });
    expect(await dropbox.name).toBe('d@example.com');
    expect(dropbox.calls[0]).toBe('POST https://api.dropboxapi.com/2/users/get_current_account');
    expect(await account('github', { login: 'octo' }).name).toBe('octo');
    expect(await account('gitlab', { email: 'g@example.com' }).name).toBe('g@example.com');
    expect(await account('gitlab', 'null').name).toBeUndefined();
  });

  it('is undefined when the provider won\'t say, and a refused token asks to connect again', async () => {
    expect(await account('github', {}, 500).name).toBeUndefined();
    expect(await account('github', 'not json').name).toBeUndefined();
    expect(await problem(account('github', {}, 401).name)).toBe('ConnectionNeeded: GitHub refused the token.');
    const error = await account('github', {}, 401).name.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectionNeeded);
    expect(new SignInProblem('x').name).toBe('SignInProblem');
  });
});
