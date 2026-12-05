/**
 * Connecting a person's Microsoft account, as the hub's connect flow asks (`connectStart`, `connectFinish`,
 * `disconnect`): Microsoft's sign-in page with the hub's signed `state`, the code from the redirect traded for tokens,
 * and the account named by its main calendar's owner (so no profile permission is asked for). Microsoft has no way
 * for an app to revoke one person's grant, so disconnecting drops the tokens (the hub deletes them); the person can
 * also remove the app from their Microsoft account.
 */
import { Json, type ConnectFinish, type ConnectionAccount, type ConnectResult, type ConnectStart, type PickOption } from '@fnloom/core';
import { credentialsOf } from './calendar.ts';
import { GraphProblem, PRIMARY, type GraphApi, type GraphCalendar, type OAuthClient } from './graph.ts';

/** The value a calendar is picked by: `primary` for the main one, so it matches the default when nothing is picked. */
const valueOf = (entry: GraphCalendar): string => (entry.isDefaultCalendar === true ? PRIMARY : entry.id);

/** One calendar as a settings choice: its name, and whether it is the main one. */
const calendarOption = (entry: GraphCalendar): PickOption => ({
  value: valueOf(entry), label: entry.name ?? entry.id, ...(entry.isDefaultCalendar === true ? { hint: 'Main' } : {}), icon: 'calendar',
});

/** The settings choices an account offers: every calendar to read, and the ones it may add events to as the default. */
export function calendarChoices(entries: readonly GraphCalendar[]): NonNullable<ConnectionAccount['choices']> {
  return {
    calendars: entries.map(calendarOption),
    defaultCalendar: entries.filter((entry) => entry.canEdit !== false).map(calendarOption),
  };
}

/** Why Microsoft sent the person back without a code, in plain words. */
function refusal(error: string, description: string | undefined): string {
  if (error === 'access_denied') { return 'You didn\'t allow access to your Outlook calendar.'; }
  if (error === 'consent_required' || error === 'interaction_required') { return 'Your organization must approve this app before you can connect; ask its Microsoft 365 admin.'; }
  const detail = description?.split(/\r?\n/)[0];
  return `Microsoft said: ${error}${detail === undefined || detail === '' ? '' : ` (${detail})`}.`;
}

/** The connect flow over a `GraphApi`. */
export class CalendarConnector {
  readonly #api: GraphApi;
  readonly #now: () => number;

  constructor(api: GraphApi, now: () => number) {
    this.#api = api;
    this.#now = now;
  }

  /**
   * The account a sign-in the hub made is to, read with its fresh token: named by its main calendar's owner, with the
   * calendars as the settings pickers.
   */
  async account(accessToken: string): Promise<ConnectionAccount> {
    const entries = await this.#api.calendars(accessToken);
    const owner = entries.find((entry) => entry.isDefaultCalendar === true)?.owner ?? entries[0]?.owner;
    const address = owner?.address ?? undefined;
    const name = owner?.name ?? undefined;
    return { label: address ?? name ?? 'Microsoft account', ...(address !== undefined && name !== undefined && name !== address ? { detail: name } : {}), choices: calendarChoices(entries) };
  }

  /** Where to send the person: Microsoft's sign-in and consent page, coming back to the hub's redirect with `state`. */
  start(client: OAuthClient, request: ConnectStart): { url: string } {
    return { url: this.#api.authUrl(client, request.redirect, request.state) };
  }

  /** The account and tokens for the code the redirect brought, or the problem in words. */
  async finish(client: OAuthClient, request: ConnectFinish): Promise<ConnectResult> {
    if (!('params' in request.answer)) { return { problem: 'Outlook Calendar connects through Microsoft\'s sign-in page, not a form.' }; }
    const { error, error_description: description, code } = request.answer.params;
    if (error !== undefined) { return { problem: refusal(error, description) }; }
    if (code === undefined || code === '') { return { problem: 'Microsoft sent no code back; try connecting again.' }; }
    try {
      const tokens = await this.#api.exchange(client, code, request.redirect);
      if (tokens.refresh_token === undefined) { return { problem: 'Microsoft didn\'t grant lasting access (offline_access); check the app\'s permissions and connect again.' }; }
      const credentials = credentialsOf(tokens, this.#now(), tokens.refresh_token);
      // the calendars name the account (its main calendar's owner) and make the settings pickers
      const entries = await this.#api.calendars(tokens.access_token);
      const owner = entries.find((entry) => entry.isDefaultCalendar === true)?.owner ?? entries[0]?.owner;
      const address = owner?.address ?? undefined;
      const name = owner?.name ?? undefined;
      return {
        account: { label: address ?? name ?? 'Microsoft account', ...(address !== undefined && name !== undefined && name !== address ? { detail: name } : {}), choices: calendarChoices(entries) },
        credentials: Json.parse(credentials),
        expiresAt: credentials.expiresAt,
      };
    } catch (error) {
      if (error instanceof GraphProblem) { return { problem: error.message }; }
      throw error;
    }
  }
}
