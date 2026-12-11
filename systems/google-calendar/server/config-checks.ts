/**
 * The config page's checks (the contract's `configComponent.actions`), sent by an admin before there is a config:
 * whether Google knows an OAuth client and its secret (`check_client`), and the tunables set on this machine
 * (`machine`). They check the value the page sends, never the saved config, but for a secret the page sends as the
 * hub's kept marker: that one is the saved secret.
 */
import { checkOAuthClient, type ClientCheckValue, type ClientVerdict, type MachineSettingsValue, type VerdictOf } from '@fnloom/calendar-kit/config';
import { SECRET_KEPT } from '@fnloom/core';
import type { CalendarSettings } from './env.ts';
import { GOOGLE_ENDPOINTS } from './google.ts';

/** What Google's token endpoint says of a client it doesn't take (`invalid_grant`, the app is fine, is read before). */
export const googleVerdict: VerdictOf = ({ error, description }) => {
  if (error === 'deleted_client') { return 'gone'; }
  if (error === 'invalid_client') { return /not found/iu.test(description) ? 'bad-id' : 'bad-secret'; }
  if (error === 'unauthorized_client') { return 'refused'; }
  return undefined;
};

/** Ask Google whether it knows the client; a kept secret is the saved one (`saved`), when there is one. */
export async function checkGoogleClient(
  input: { readonly clientId: string; readonly clientSecret: string },
  saved: () => string | undefined,
  options: { readonly fetch: typeof fetch; readonly url?: string; readonly timeout?: number },
): Promise<ClientCheckValue> {
  const secret = input.clientSecret === SECRET_KEPT ? saved() : input.clientSecret;
  if (secret === undefined) { return { verdict: 'bad-secret' satisfies ClientVerdict, detail: 'No secret is saved yet: paste the client secret.' }; }
  return checkOAuthClient({
    fetch: options.fetch, url: options.url ?? GOOGLE_ENDPOINTS.token, service: 'Google', verdictOf: googleVerdict,
    fields: { client_id: input.clientId.trim(), client_secret: secret.trim() },
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
  });
}

/** The machine's tunables, for the page (read only there: they are set where the system runs). */
export function machineSettings(s: CalendarSettings): MachineSettingsValue {
  return {
    settings: [
      { env: 'CALENDAR_TIMEOUT', label: 'One call to Google may take', value: s.CALENDAR_TIMEOUT, kind: 'duration' },
      { env: 'CALENDAR_RETRIES', label: 'Tries again when Google is busy', value: s.CALENDAR_RETRIES, kind: 'count' },
      { env: 'CALENDAR_RETRY_WAIT', label: 'Longest wait before trying again', value: s.CALENDAR_RETRY_WAIT, kind: 'duration' },
      { env: 'CALENDAR_REFRESH_SKEW', label: 'Refreshes a sign-in before it runs out by', value: s.CALENDAR_REFRESH_SKEW, kind: 'duration' },
      { env: 'CALENDAR_LIMIT', label: 'Events a list gives', value: s.CALENDAR_LIMIT, kind: 'count' },
      { env: 'CALENDAR_LIST_AHEAD', label: 'A list looks ahead', value: s.CALENDAR_LIST_AHEAD, kind: 'duration' },
      { env: 'CALENDAR_SEARCH_BACK', label: 'A search looks back', value: s.CALENDAR_SEARCH_BACK, kind: 'duration' },
      { env: 'CALENDAR_SEARCH_AHEAD', label: 'A search looks ahead', value: s.CALENDAR_SEARCH_AHEAD, kind: 'duration' },
      { env: 'CALENDAR_FREE_AHEAD', label: 'Free time looks ahead', value: s.CALENDAR_FREE_AHEAD, kind: 'duration' },
    ],
  };
}
