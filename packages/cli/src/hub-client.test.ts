/**
 * The scripts' hub client (`signIn`) over a stubbed `fetch`: it signs in over HTTP, sends the access token on its
 * calls, renews the tokens shortly before they expire (and tries again a little later when a renewal fails), and stops
 * renewing once closed.
 */
import { ActorId, type Tokens, type UserView } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { anonymous, signIn } from './hub-client.ts';

const ORIGIN = 'http://hub.test';
const user: UserView = { id: ActorId.parse('act_admin'), kind: 'user', name: 'Admin', email: 'admin@example.com', role: 'admin' };
const tokens = (n: number, expiresIn = 120_000): Tokens => ({ access: `access-${String(n)}`, refresh: `refresh-${String(n)}`, expiresIn, user });

/** What the stubbed hub was sent: endpoint, body and authorization header. */
const sent: Array<{ name: string; body: unknown; auth: string | null }> = [];
/** How the next refresh answers: new tokens, or a failure. */
let refreshes: Array<Tokens | 'fail'> = [];

beforeEach(() => {
  sent.length = 0;
  refreshes = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', async (request: Request) => {
    const name = new URL(request.url).pathname.split('/').at(-1) ?? '';
    const text = await request.text();
    sent.push({ name, body: text === '' ? undefined : JSON.parse(text), auth: request.headers.get('authorization') });
    if (name === 'signIn') { return Response.json(tokens(1)); }
    if (name === 'refresh') {
      const next = refreshes.shift() ?? 'fail';
      return next === 'fail' ? Response.json({ error: { code: 'UNAUTHORIZED', message: 'expired' } }, { status: 401 }) : Response.json(next);
    }
    if (name === 'me') { return Response.json(user); }
    return Response.json({ error: { code: 'NOT_FOUND', message: name } }, { status: 404 });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Let the stubbed fetches and their answers settle. */
const settleFetches = async () => { for (let i = 0; i < 20; i += 1) { await Promise.resolve(); await new Promise((done) => { setImmediate(done); }); } };

describe('hub client', () => {
  it('calls the hub anonymously, without a token', async () => {
    const answer = await anonymous(ORIGIN).call('signIn', { email: 'admin@example.com', password: 'pw' }, { transport: 'http' });
    expect(answer.access).toBe('access-1');
    expect(sent).toEqual([{ name: 'signIn', body: { email: 'admin@example.com', password: 'pw' }, auth: null }]);
  });

  it('signs in, sends the access token, and renews it a minute before it expires', async () => {
    const client = await signIn(ORIGIN, { email: 'admin@example.com', password: 'pw' });
    expect(client.tokens.access).toBe('access-1');
    expect(await client.hub.call('me', { transport: 'http' })).toMatchObject({ name: 'Admin' });
    expect(sent.at(-1)).toMatchObject({ name: 'me', auth: 'Bearer access-1' });

    refreshes = [tokens(2), 'fail', tokens(3)];
    // expires in 2 minutes: renewed after 1
    await vi.advanceTimersByTimeAsync(59_999);
    expect(sent.filter((s) => s.name === 'refresh')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await settleFetches();
    expect(sent.filter((s) => s.name === 'refresh').map((s) => s.body)).toEqual([{ refresh: 'refresh-1' }]);
    expect(client.tokens.access).toBe('access-2');

    // the next renewal fails: warned, and tried again 5 s later with the same refresh token
    await vi.advanceTimersByTimeAsync(60_000);
    await settleFetches();
    expect(vi.mocked(console.warn).mock.calls.map((args: unknown[]) => args[0])).toEqual(['hub-client.renew.failed']);
    expect(client.tokens.access).toBe('access-2');
    await vi.advanceTimersByTimeAsync(5_000);
    await settleFetches();
    expect(sent.filter((s) => s.name === 'refresh').map((s) => s.body)).toEqual([{ refresh: 'refresh-1' }, { refresh: 'refresh-2' }, { refresh: 'refresh-2' }]);
    expect(client.tokens.access).toBe('access-3');

    client.close();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent.filter((s) => s.name === 'refresh')).toHaveLength(3);
  });

  it('renews no sooner than 5 s apart when the tokens are short-lived', async () => {
    const client = await signIn(ORIGIN, { email: 'admin@example.com', password: 'pw' });
    refreshes = [tokens(2, 1_000)];
    await vi.advanceTimersByTimeAsync(60_000);
    await settleFetches();
    expect(client.tokens.access).toBe('access-2');
    refreshes = [tokens(3, 1_000)];
    await vi.advanceTimersByTimeAsync(4_999);
    expect(client.tokens.access).toBe('access-2');
    await vi.advanceTimersByTimeAsync(1);
    await settleFetches();
    expect(client.tokens.access).toBe('access-3');
    client.close();
  });
});
