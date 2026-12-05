/**
 * The hub against a real fnloom Connect relay with a fake provider: start in the browser's place (following the
 * relay's redirects, keeping its cookie), the provider sends back a code, the relay seals the tokens and hands back a
 * handle, the hub claims and opens it; then refresh, a refused refresh, and the handle replayed.
 *
 * Skipped unless `FNLOOM_CONNECT_E2E` names a running relay: in fnloom-site run `npm run connect:fake -- --port 4890`,
 * then `FNLOOM_CONNECT_E2E=http://127.0.0.1:4890/api/connect npx vitest run --project unit packages/hub/src/connections/relay.test.ts`.
 */
import { ConnectionNeeded } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ProviderSignIns, SignInProblem } from './providers.ts';

const RELAY = process.env['FNLOOM_CONNECT_E2E'];
const RETURN = 'http://127.0.0.1:4311/connect/callback';

/** Follow redirects as a browser would, keeping cookies, until one goes to the hub's callback; its query. */
async function browse(start: string): Promise<Record<string, string>> {
  const cookies = new Map<string, string>();
  let url = start;
  for (let hops = 0; hops < 10; hops += 1) {
    const response = await fetch(url, { redirect: 'manual', headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const at = pair?.indexOf('=') ?? -1;
      if (pair !== undefined && at > 0) cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const next = response.headers.get('location');
    if (next === null) throw new Error(`stopped at ${url} with ${String(response.status)}: ${(await response.text()).slice(0, 200)}`);
    url = new URL(next, url).href;
    if (url.startsWith(RETURN)) return Object.fromEntries(new URL(url).searchParams);
  }
  throw new Error('too many redirects');
}

describe.skipIf(RELAY === undefined)('the hub through a running fnloom Connect', () => {
  it('signs in, opens the sealed tokens, refreshes, and refuses a replayed handle', async () => {
    const signIns = new ProviderSignIns({ service: RELAY, clients: {} });
    for (const provider of ['google', 'microsoft', 'dropbox', 'github', 'gitlab'] as const) {
      expect((await signIns.ways(provider)).fnloom).toBe(true);
    }
    const scopes = ['https://www.googleapis.com/auth/drive.readonly'];
    const { url, pending } = await signIns.begin('google', 'fnloom', scopes, RETURN, 'hub-state-1');
    const back = await browse(url);
    expect(back['state']).toBe('hub-state-1');
    expect(back['handle']).toBeDefined();
    const credentials = await signIns.finish(pending, back, RETURN);
    expect(credentials).toMatchObject({ kind: 'provider', provider: 'google', via: 'fnloom' });
    expect(credentials.accessToken.length).toBeGreaterThan(0);
    expect(credentials.refreshToken).toBeDefined();
    await expect(signIns.finish(pending, back, RETURN)).rejects.toBeInstanceOf(SignInProblem);

    const refreshed = await signIns.refresh(credentials);
    expect(refreshed.accessToken).not.toBe(credentials.accessToken);
    await expect(signIns.refresh({ ...credentials, refreshToken: 'revoked' })).rejects.toBeInstanceOf(ConnectionNeeded);

    // a sign-in whose answer was sealed to another hub's key can't be opened here
    const other = await signIns.begin('github', 'fnloom', ['repo'], RETURN, 'hub-state-2');
    const theirs = await signIns.begin('github', 'fnloom', ['repo'], RETURN, 'hub-state-3');
    const otherBack = await browse(other.url);
    await expect(signIns.finish(theirs.pending, otherBack, RETURN)).rejects.toBeInstanceOf(SignInProblem);
  });
});
