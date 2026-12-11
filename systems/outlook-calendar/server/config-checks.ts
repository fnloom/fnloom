/**
 * The config page's checks (the contract's `configComponent.actions`), sent by an admin before there is a config:
 * whether Microsoft knows an Entra app and its secret in a tenant (`check_client`), and the tunables set on this
 * machine (`machine`). They check the value the page sends, never the saved config, but for a secret the page sends
 * as the hub's kept marker: that one is the saved secret.
 */
import { checkOAuthClient, type ClientCheckValue, type MachineSettingsValue, type VerdictOf } from '@fnloom/calendar-kit/config';
import { SECRET_KEPT } from '@fnloom/core';
import type { OutlookSettings } from './env.ts';
import { GRAPH_ENDPOINTS } from './graph.ts';

/** What the identity platform says of an app it doesn't take, by its AADSTS code (`invalid_grant`, the app is fine, is read before). */
export const microsoftVerdict: VerdictOf = ({ description }) => {
  const code = /AADSTS(\d+)/u.exec(description)?.[1];
  if (code === '700016') { return 'bad-id'; }
  if (code === '7000215' || code === '7000222' || code === '7000218') { return 'bad-secret'; }
  if (code === '7000112') { return 'gone'; }
  if (code === '90002' || code === '900023' || code === '90013') { return 'bad-tenant'; }
  return undefined;
};

/** Ask Microsoft whether it knows the app in the tenant (`common` when none); a kept secret is the saved one. */
export async function checkOutlookClient(
  input: { readonly clientId: string; readonly clientSecret: string; readonly tenant?: string | undefined },
  saved: () => string | undefined,
  options: { readonly fetch: typeof fetch; readonly login?: string; readonly timeout?: number },
): Promise<ClientCheckValue> {
  const secret = input.clientSecret === SECRET_KEPT ? saved() : input.clientSecret;
  if (secret === undefined) { return { verdict: 'bad-secret', detail: 'No secret is saved yet: paste the client secret.' }; }
  const tenant = input.tenant?.trim() || 'common';
  return checkOAuthClient({
    fetch: options.fetch, url: `${options.login ?? GRAPH_ENDPOINTS.login}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, service: 'Microsoft', verdictOf: microsoftVerdict,
    fields: { client_id: input.clientId.trim(), client_secret: secret.trim(), scope: 'offline_access https://graph.microsoft.com/Calendars.ReadWrite' },
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
  });
}

/** The machine's tunables, for the page (read only there: they are set where the system runs). */
export function machineSettings(s: OutlookSettings): MachineSettingsValue {
  return {
    settings: [
      { env: 'OUTLOOK_TIMEOUT', label: 'One call to Microsoft may take', value: s.OUTLOOK_TIMEOUT, kind: 'duration' },
      { env: 'OUTLOOK_RETRIES', label: 'Tries again when Microsoft is busy', value: s.OUTLOOK_RETRIES, kind: 'count' },
      { env: 'OUTLOOK_RETRY_WAIT', label: 'Longest wait before trying again', value: s.OUTLOOK_RETRY_WAIT, kind: 'duration' },
      { env: 'OUTLOOK_REFRESH_SKEW', label: 'Refreshes a sign-in before it runs out by', value: s.OUTLOOK_REFRESH_SKEW, kind: 'duration' },
      { env: 'OUTLOOK_LIMIT', label: 'Events a list gives', value: s.OUTLOOK_LIMIT, kind: 'count' },
      { env: 'OUTLOOK_LIST_AHEAD', label: 'A list looks ahead', value: s.OUTLOOK_LIST_AHEAD, kind: 'duration' },
      { env: 'OUTLOOK_SEARCH_BACK', label: 'A search looks back', value: s.OUTLOOK_SEARCH_BACK, kind: 'duration' },
      { env: 'OUTLOOK_SEARCH_AHEAD', label: 'A search looks ahead', value: s.OUTLOOK_SEARCH_AHEAD, kind: 'duration' },
      { env: 'OUTLOOK_SEARCH_PAGE', label: 'Events a search reads a page', value: s.OUTLOOK_SEARCH_PAGE, kind: 'count' },
      { env: 'OUTLOOK_SEARCH_PAGES', label: 'Pages a search reads at most', value: s.OUTLOOK_SEARCH_PAGES, kind: 'count' },
      { env: 'OUTLOOK_FREE_AHEAD', label: 'Free time looks ahead', value: s.OUTLOOK_FREE_AHEAD, kind: 'duration' },
    ],
  };
}
