/**
 * "Check this app" (Settings › Sign-in apps): whether a provider knows an own app's client id and secret, asked with no
 * one signing in. The hub makes the token exchange a sign-in ends with (`authorization_code`), with a code that can't be
 * right and the hub's redirect URL, and reads the refusal (RFC 6749 §5.2, and each provider's own words):
 *
 * - the client is known and its secret right: the provider refuses only the code, `invalid_grant` (Google, Microsoft,
 *   GitLab, Dropbox) or `bad_verification_code` (GitHub, which answers 200 with an `error`);
 * - the client id is unknown or the secret wrong: `invalid_client` (Google, Microsoft, GitLab; Dropbox writes
 *   `invalid_client: …`), `unauthorized_client` (Microsoft, for an id it doesn't know, AADSTS700016), or
 *   `incorrect_client_credentials` (GitHub);
 * - `redirect_uri_mismatch`: the client is known but the redirect URL isn't registered with it (a sign-in would fail).
 *   Only GitHub says so this way; RFC 6749 folds a wrong redirect URL into `invalid_grant`, so for the others a good
 *   answer doesn't vouch for the redirect URL;
 * - anything else is said as the provider said it.
 *
 * Nothing is kept and no one is signed in; a provider can only ever refuse the made-up code.
 */
import { PROVIDER_LABELS, type ConnectProvider, type SignInAppCheck } from '@fnloom/core';
import { providerEndpoints, type OwnClient } from './providers.ts';

/** The made-up code: never one a provider gave out. */
export const CHECK_CODE = 'fnloom-app-check-not-a-real-code';

/** The errors that mean the provider knows the client and refused only the code. */
const CODE_REFUSED = new Set(['invalid_grant', 'bad_verification_code']);
/** The errors that mean it doesn't know the client, or the secret is wrong. */
const CLIENT_REFUSED = new Set(['invalid_client', 'unauthorized_client', 'incorrect_client_credentials']);

/** The error code and words in a token endpoint's refusal, if it gave them. */
function refusalOf(body: unknown): { error: string; description?: string } | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body) || typeof body.error !== 'string') return undefined;
  // Dropbox writes the description into the code: "invalid_client: Invalid client_id or client_secret"
  const [code = '', ...rest] = body.error.split(':');
  const description = 'error_description' in body && typeof body.error_description === 'string' ? body.error_description : rest.join(':').trim() || undefined;
  return { error: code.trim(), ...(description === undefined ? {} : { description }) };
}

/** Ask a provider whether it knows an app's client id and secret. */
export async function checkSignInApp(input: {
  readonly provider: ConnectProvider;
  readonly client: OwnClient;
  readonly redirect: string;
  readonly fetch: typeof fetch;
  readonly timeout?: number;
}): Promise<SignInAppCheck> {
  const { provider, client } = input;
  const label = PROVIDER_LABELS[provider];
  let response: Response;
  try {
    response = await input.fetch(providerEndpoints(provider, client.baseUrl, client.tenant).token, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: CHECK_CODE, redirect_uri: input.redirect, client_id: client.clientId, client_secret: client.clientSecret }).toString(),
      signal: AbortSignal.timeout(input.timeout ?? 15_000),
    });
  } catch {
    return { provider, result: 'unreachable', message: `Couldn't reach ${label}${client.baseUrl === undefined ? '' : ` at ${client.baseUrl}`}; check the address and try again.` };
  }
  const text = await response.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = undefined; }
  const refusal = refusalOf(body);
  const detail = refusal === undefined ? (text.trim().slice(0, 300) || `HTTP ${String(response.status)}`) : `${refusal.error}${refusal.description === undefined ? '' : `: ${refusal.description}`}`;
  if (refusal !== undefined && CODE_REFUSED.has(refusal.error)) {
    return { provider, result: 'ok', message: `${label} knows this app and its secret.`, detail };
  }
  if (refusal !== undefined && CLIENT_REFUSED.has(refusal.error)) {
    return { provider, result: 'bad-client', message: `${label} doesn't accept this client id and secret: check both (a secret may also have expired).`, detail };
  }
  if (refusal?.error === 'redirect_uri_mismatch') {
    return { provider, result: 'redirect', message: `${label} knows this app, but the redirect URL isn't registered with it: add ${input.redirect} to the app.`, detail };
  }
  if (response.status === 404) {
    return { provider, result: 'unreachable', message: `${label}${client.baseUrl === undefined ? '' : ` at ${client.baseUrl}`} has no sign-in there; check the server address.`, detail };
  }
  return { provider, result: 'unknown', message: `${label} answered something this check doesn't know; see what it said.`, detail };
}
