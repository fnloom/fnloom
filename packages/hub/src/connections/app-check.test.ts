/**
 * "Check this app": each provider's token endpoint, faked as the provider answers a token exchange with a made-up code,
 * tells a known client (it refuses only the code) from an unknown one or a wrong secret, a redirect URL it doesn't know,
 * and a server that can't be reached; nothing else is sent.
 */
import { CONNECT_PROVIDERS, type ConnectProvider } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { CHECK_CODE, checkSignInApp } from './app-check.ts';
import { ProviderSignIns } from './providers.ts';

/** A text containing another, for a matcher inside an object. */
const containing = (text: string): unknown => expect.stringContaining(text);
const REDIRECT = 'https://hub.test/connect/callback';
const GOOD = { clientId: 'good-id', clientSecret: 'good-secret' };

/** A request's form fields. */
function formOf(init: RequestInit | undefined): URLSearchParams {
  return new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
}

/**
 * A provider's token endpoint as it answers, by its docs: a known client with the right secret is refused only the
 * code; anything else is refused as the client. GitHub answers 200 with an `error`; Dropbox writes the description into
 * the code; Microsoft says `unauthorized_client` for an id it doesn't know.
 */
function fakeProvider(provider: ConnectProvider, registered = REDIRECT) {
  const seen: Array<{ url: string; form: URLSearchParams }> = [];
  const fetcher: typeof fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const form = formOf(init);
    seen.push({ url, form });
    const knownId = form.get('client_id') === GOOD.clientId;
    const right = knownId && form.get('client_secret') === GOOD.clientSecret;
    const json = (status: number, body: unknown) => Promise.resolve(Response.json(body, { status }));
    if (provider === 'github') {
      if (!right) return json(200, { error: 'incorrect_client_credentials', error_description: 'The client_id and/or client_secret passed are incorrect.' });
      if (form.get('redirect_uri') !== registered) return json(200, { error: 'redirect_uri_mismatch', error_description: 'The redirect_uri MUST match the registered callback URL for this application.' });
      return json(200, { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' });
    }
    if (provider === 'dropbox') {
      if (!right) return json(400, { error: 'invalid_client: Invalid client_id or client_secret' });
      return json(400, { error: 'invalid_grant', error_description: 'code doesn\'t exist or has expired' });
    }
    if (provider === 'microsoft') {
      if (!knownId) return json(400, { error: 'unauthorized_client', error_description: 'AADSTS700016: Application with identifier \'x\' was not found in the directory.' });
      if (!right) return json(401, { error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.' });
      return json(400, { error: 'invalid_grant', error_description: 'AADSTS9002313: Invalid request. Request is malformed or invalid.' });
    }
    if (!right) return json(401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' });
    return json(400, { error: 'invalid_grant', error_description: 'Malformed auth code.' });
  };
  return { fetcher, seen };
}

describe('checking a sign-in app', () => {
  it.each(CONNECT_PROVIDERS)('tells a good %s app from a wrong secret or an unknown id, sending only a made-up code', async (provider) => {
    const fake = fakeProvider(provider);
    const check = (clientId: string, clientSecret: string) => checkSignInApp({ provider, client: { clientId, clientSecret }, redirect: REDIRECT, fetch: fake.fetcher });
    expect(await check(GOOD.clientId, GOOD.clientSecret)).toMatchObject({ provider, result: 'ok' });
    expect(await check(GOOD.clientId, 'wrong')).toMatchObject({ result: 'bad-client', message: containing('client id and secret') });
    expect(await check('nobody', 'wrong')).toMatchObject({ result: 'bad-client' });
    expect(fake.seen.map(({ form }) => [form.get('grant_type'), form.get('code'), form.get('redirect_uri')])).toEqual(Array.from({ length: 3 }, () => ['authorization_code', CHECK_CODE, REDIRECT]));
  });

  it('says what the provider said, from its error code and words', async () => {
    const fake = fakeProvider('dropbox');
    const checked = await checkSignInApp({ provider: 'dropbox', client: { clientId: 'x', clientSecret: 'y' }, redirect: REDIRECT, fetch: fake.fetcher });
    expect(checked.detail).toBe('invalid_client: Invalid client_id or client_secret');
  });

  it('asks a self-hosted server at its own address, and says when the redirect URL isn’t registered', async () => {
    const fake = fakeProvider('github', 'https://elsewhere.test/callback');
    const checked = await checkSignInApp({ provider: 'github', client: { ...GOOD, baseUrl: 'https://git.example.com' }, redirect: REDIRECT, fetch: fake.fetcher });
    expect(checked).toMatchObject({ result: 'redirect', message: containing(REDIRECT) });
    expect(fake.seen[0]?.url).toBe('https://git.example.com/login/oauth/access_token');
  });

  it('asks Microsoft in the app’s directory', async () => {
    const fake = fakeProvider('microsoft');
    await checkSignInApp({ provider: 'microsoft', client: { ...GOOD, tenant: 'contoso.com' }, redirect: REDIRECT, fetch: fake.fetcher });
    expect(fake.seen[0]?.url).toBe('https://login.microsoftonline.com/contoso.com/oauth2/v2.0/token');
  });

  it('says when the provider can’t be reached, has no sign-in there, or answers something else', async () => {
    const offline: typeof fetch = () => Promise.reject(new Error('offline'));
    expect(await checkSignInApp({ provider: 'gitlab', client: { ...GOOD, baseUrl: 'https://gitlab.example.com' }, redirect: REDIRECT, fetch: offline }))
      .toMatchObject({ result: 'unreachable', message: containing('https://gitlab.example.com') });
    const missing: typeof fetch = () => Promise.resolve(new Response('Not Found', { status: 404 }));
    expect(await checkSignInApp({ provider: 'gitlab', client: GOOD, redirect: REDIRECT, fetch: missing })).toMatchObject({ result: 'unreachable' });
    const odd: typeof fetch = () => Promise.resolve(Response.json({ error: 'temporarily_unavailable' }, { status: 503 }));
    expect(await checkSignInApp({ provider: 'google', client: GOOD, redirect: REDIRECT, fetch: odd })).toMatchObject({ result: 'unknown', detail: 'temporarily_unavailable' });
  });

  it('is made through the hub’s sign-ins with their fetch', async () => {
    const fake = fakeProvider('google');
    const signIns = new ProviderSignIns({ service: undefined, clients: {} }, { fetch: fake.fetcher });
    expect(await signIns.checkApp('google', GOOD, REDIRECT)).toMatchObject({ result: 'ok' });
    expect(fake.seen[0]?.url).toBe('https://oauth2.googleapis.com/token');
  });
});
