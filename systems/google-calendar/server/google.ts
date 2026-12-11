/**
 * Google's OAuth and Calendar APIs, behind `GoogleApi`: `FetchGoogleApi` calls the real endpoints with a `fetch`
 * (OAuth 2 code flow with offline access, token refresh and revoke, the account's email, calendars, events, a series'
 * occurrences and free/busy), telling guests or not (`sendUpdates`), and waiting out a busy Google (429, a 5xx, a
 * rate-limit 403: `Retry-After`, else backing off, as outlook-calendar does, with the calendar kit's `sendRetrying`).
 * Tests use `FakeGoogleApi` (`fake.ts`). Every answer is checked with the zod schemas here, and every failure is a
 * `GoogleProblem` with a code the fns can act on.
 */
import { DEFAULT_RETRY, sendRetrying, sleep, type RetryPolicy } from '@fnloom/calendar-kit/retry';
import { SyncExpired } from '@fnloom/sdk/server/sync';
import { z } from 'zod';
import { CALENDAR_SCOPES } from '../shared/index.ts';

/** What can go wrong talking to Google. */
export type GoogleProblemCode = 'unauthorized' | 'expired' | 'forbidden' | 'scope' | 'not-found' | 'invalid' | 'busy' | 'network' | 'garbled';

/** A failed Google call. */
export class GoogleProblem extends Error {
  override readonly name = 'GoogleProblem';
  readonly code: GoogleProblemCode;
  /** Google's HTTP status, when it answered with one. */
  readonly status: number | undefined;
  constructor(code: GoogleProblemCode, message: string, options?: { cause?: unknown; status?: number }) {
    super(message, options);
    this.code = code;
    this.status = options?.status;
  }
}

/** The OAuth client an admin configured. */
export interface OAuthClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** Tokens from Google's token endpoint. `refreshToken` comes only with the first consent. */
export const TokenAnswer = z.object({
  access_token: z.string().min(1),
  expires_in: z.number(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
});
export type TokenAnswer = z.infer<typeof TokenAnswer>;

/** The signed-in account. */
export const Account = z.object({ email: z.string(), name: z.string().optional() });
export type Account = z.infer<typeof Account>;

/** One of the account's calendars. */
export const GoogleCalendarEntry = z.object({ id: z.string(), summary: z.string().optional(), primary: z.boolean().optional(), accessRole: z.string().optional(), backgroundColor: z.string().optional(), timeZone: z.string().optional() });
export type GoogleCalendarEntry = z.infer<typeof GoogleCalendarEntry>;

/** An event's start or end: a date-time, or a date for all day. */
export const EventTime = z.object({ dateTime: z.string().optional(), date: z.string().optional(), timeZone: z.string().optional() });
export type EventTime = z.infer<typeof EventTime>;

/** A guest of an event. `self`: the person whose calendar it is. */
export const GoogleAttendee = z.object({
  email: z.string().optional(),
  displayName: z.string().optional(),
  /** `needsAction`, `declined`, `tentative` or `accepted`. */
  responseStatus: z.string().optional(),
  optional: z.boolean().optional(),
  organizer: z.boolean().optional(),
  self: z.boolean().optional(),
  resource: z.boolean().optional(),
  comment: z.string().optional(),
});
export type GoogleAttendee = z.infer<typeof GoogleAttendee>;

/** A Google Calendar event (the fields this system reads). */
export const GoogleEvent = z.object({
  id: z.string(),
  status: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  htmlLink: z.string().optional(),
  start: EventTime.optional(),
  end: EventTime.optional(),
  attendees: z.array(GoogleAttendee).optional(),
  organizer: z.object({ email: z.string().optional(), displayName: z.string().optional(), self: z.boolean().optional() }).optional(),
  /** A series' RRULE, EXDATE and RDATE lines (on the series itself). */
  recurrence: z.array(z.string()).optional(),
  /** An occurrence's series. */
  recurringEventId: z.string().optional(),
  /** When an occurrence was due before it was moved. */
  originalStartTime: EventTime.optional(),
  /** `transparent`: it doesn't block time (shown as free). */
  transparency: z.string().optional(),
  reminders: z.object({ useDefault: z.boolean().optional(), overrides: z.array(z.object({ method: z.string().optional(), minutes: z.number() })).optional() }).optional(),
  hangoutLink: z.string().optional(),
  conferenceData: z.object({
    entryPoints: z.array(z.object({ entryPointType: z.string().optional(), uri: z.string().optional() })).optional(),
    conferenceSolution: z.object({ name: z.string().optional() }).optional(),
  }).optional(),
});
export type GoogleEvent = z.infer<typeof GoogleEvent>;

/** What an event is made or changed with (Google's own field names). */
export const EventWrite = GoogleEvent.pick({ summary: true, description: true, location: true, start: true, end: true, attendees: true, recurrence: true, reminders: true, transparency: true }).partial();
export type EventWrite = z.infer<typeof EventWrite>;

/** Whether Google tells the guests of a change: `all` of them, or `none`. */
export type SendUpdates = 'all' | 'none';

/** Busy times by calendar or person, from `freebusy.query`; `errors` when one can't be seen. */
export const FreeBusyAnswer = z.object({
  calendars: z.record(z.string(), z.object({
    busy: z.array(z.object({ start: z.string(), end: z.string() })).default([]),
    errors: z.array(z.object({ domain: z.string().optional(), reason: z.string().optional() })).optional(),
  })).default({}),
});
export type FreeBusyAnswer = z.infer<typeof FreeBusyAnswer>;

/** A page of events. */
export const EventPage = z.object({ items: z.array(GoogleEvent).default([]), nextPageToken: z.string().optional() });

/** How events are looked up. */
export interface EventQuery {
  readonly timeMin?: string;
  readonly timeMax?: string;
  readonly q?: string;
  readonly maxResults: number;
  /** The zone Google gives event times in (else each calendar's own): the person's. */
  readonly timeZone?: string;
}

/** Google, as this system uses it. */
export interface GoogleApi {
  /** Where to send the person to consent. */
  authUrl(client: OAuthClient, redirect: string, state: string): string;
  /** Trade the code from the redirect for tokens. */
  exchange(client: OAuthClient, code: string, redirect: string): Promise<TokenAnswer>;
  /** New access token from a refresh token; `expired` when Google refuses it. */
  refresh(client: OAuthClient, refreshToken: string): Promise<TokenAnswer>;
  /** Revoke a token (best effort). */
  revoke(token: string): Promise<void>;
  account(accessToken: string): Promise<Account>;
  calendars(accessToken: string): Promise<GoogleCalendarEntry[]>;
  /** Events in a range (each occurrence of a series), earliest first; `more` when there were more than `maxResults`. */
  events(accessToken: string, calendar: string, query: EventQuery): Promise<{ items: GoogleEvent[]; more: boolean }>;
  /** A series' occurrences, earliest first (`events.instances`). */
  instances(accessToken: string, calendar: string, id: string, query: EventQuery): Promise<{ items: GoogleEvent[]; more: boolean }>;
  event(accessToken: string, calendar: string, id: string): Promise<GoogleEvent>;
  /** Add an event; `sendUpdates` says whether Google emails its guests. */
  insert(accessToken: string, calendar: string, event: EventWrite, sendUpdates: SendUpdates): Promise<GoogleEvent>;
  patch(accessToken: string, calendar: string, id: string, changes: EventWrite, sendUpdates: SendUpdates): Promise<GoogleEvent>;
  remove(accessToken: string, calendar: string, id: string, sendUpdates: SendUpdates): Promise<void>;
  /** Busy times of calendars or people (by email) in a range (`freebusy.query`). */
  freebusy(accessToken: string, query: { timeMin: string; timeMax: string; items: readonly string[] }): Promise<FreeBusyAnswer>;
  /**
   * A page of a calendar's events for sync (`events.list` with `singleEvents` and `showDeleted`): a window's events
   * (`timeMin`/`timeMax`), or the changes since a `syncToken`; deleted ones come with `status: 'cancelled'`. The last
   * page gives `nextSyncToken`. A sync token Google no longer knows (410) throws `SyncExpired`.
   */
  changes(accessToken: string, calendar: string, query: ChangesQuery): Promise<ChangesPage>;
}

/** What a sync page asks for. */
export interface ChangesQuery {
  readonly syncToken?: string | undefined;
  readonly pageToken?: string | undefined;
  readonly timeMin?: string | undefined;
  readonly timeMax?: string | undefined;
  readonly maxResults: number;
  /** The zone Google gives event times in (else each calendar's own): the person's. */
  readonly timeZone?: string | undefined;
}

/** A sync page. */
export const ChangesPage = z.object({ items: z.array(GoogleEvent).default([]), nextPageToken: z.string().optional(), nextSyncToken: z.string().optional() });
export type ChangesPage = z.infer<typeof ChangesPage>;

/** Google's addresses (tests point them at a fake server). */
export interface GoogleEndpoints {
  readonly auth: string;
  readonly token: string;
  readonly revoke: string;
  readonly userinfo: string;
  readonly calendar: string;
}

/** The real addresses. */
export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
  calendar: 'https://www.googleapis.com/calendar/v3',
};

/** The scopes the system's own (older) sign-in asks for: who the person is, and the calendar scopes (`CALENDAR_SCOPES`). */
export const GOOGLE_SCOPES = ['openid', 'email', ...CALENDAR_SCOPES] as const;

/** The problem for a failed status. */
function problemFor(status: number, text: string): GoogleProblem {
  const detail = text.slice(0, 300);
  if (status === 401) { return new GoogleProblem('unauthorized', `Google refused the access token: ${detail}`); }
  if (status === 403 && /insufficient|ACCESS_TOKEN_SCOPE/i.test(text)) { return new GoogleProblem('scope', 'Your Google sign-in doesn\'t allow this yet: sign in again on the Calendar page to allow free/busy.'); }
  if (status === 403) { return new GoogleProblem(/rate|quota/i.test(text) ? 'busy' : 'forbidden', `Google refused: ${detail}`); }
  if (status === 404 || status === 410) { return new GoogleProblem('not-found', 'Google has no such event or calendar.', { status }); }
  if (status === 429 || status >= 500) { return new GoogleProblem('busy', `Google is busy (${status}).`); }
  return new GoogleProblem('invalid', `Google refused the request (${status}): ${detail}`);
}

/** Whether an answer means Google is busy: try again later (429, a 5xx, a rate-limit or quota 403). */
export function googleBusy(status: number, text: string): boolean {
  return status === 429 || status >= 500 || (status === 403 && /rateLimitExceeded|userRateLimitExceeded|quotaExceeded/i.test(text));
}

/** `GoogleApi` over `fetch`, waiting out a busy Google (`Retry-After`, else backing off) as `retry` says. */
export class FetchGoogleApi implements GoogleApi {
  readonly #fetch: typeof fetch;
  readonly #endpoints: GoogleEndpoints;
  readonly #timeout: number;
  readonly #retry: RetryPolicy;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: { fetch: typeof fetch; endpoints?: GoogleEndpoints; timeout: number; retry?: RetryPolicy; sleep?: (ms: number) => Promise<void> }) {
    this.#fetch = options.fetch;
    this.#endpoints = options.endpoints ?? GOOGLE_ENDPOINTS;
    this.#timeout = options.timeout;
    this.#retry = options.retry ?? DEFAULT_RETRY;
    this.#sleep = options.sleep ?? sleep;
  }

  authUrl(client: OAuthClient, redirect: string, state: string): string {
    const url = new URL(this.#endpoints.auth);
    const params = { client_id: client.clientId, redirect_uri: redirect, response_type: 'code', scope: GOOGLE_SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state };
    for (const [key, value] of Object.entries(params)) { url.searchParams.set(key, value); }
    return url.href;
  }

  async exchange(client: OAuthClient, code: string, redirect: string): Promise<TokenAnswer> {
    return TokenAnswer.parse(await this.#form(this.#endpoints.token, { code, client_id: client.clientId, client_secret: client.clientSecret, redirect_uri: redirect, grant_type: 'authorization_code' }));
  }

  async refresh(client: OAuthClient, refreshToken: string): Promise<TokenAnswer> {
    try {
      return TokenAnswer.parse(await this.#form(this.#endpoints.token, { refresh_token: refreshToken, client_id: client.clientId, client_secret: client.clientSecret, grant_type: 'refresh_token' }));
    } catch (error) {
      // a refused refresh token (revoked, expired, the client changed) can only be fixed by connecting again
      if (error instanceof GoogleProblem && (error.code === 'invalid' || error.code === 'unauthorized')) { throw new GoogleProblem('expired', 'Google no longer accepts this connection; connect your calendar again.', { cause: error }); }
      throw error;
    }
  }

  async revoke(token: string): Promise<void> {
    await this.#form(this.#endpoints.revoke, { token });
  }

  async account(accessToken: string): Promise<Account> {
    return Account.parse(await this.#json('GET', this.#endpoints.userinfo, accessToken));
  }

  async calendars(accessToken: string): Promise<GoogleCalendarEntry[]> {
    const page = z.object({ items: z.array(GoogleCalendarEntry).default([]) }).parse(await this.#json('GET', `${this.#endpoints.calendar}/users/me/calendarList?maxResults=250`, accessToken));
    return page.items;
  }

  async events(accessToken: string, calendar: string, query: EventQuery): Promise<{ items: GoogleEvent[]; more: boolean }> {
    return this.#page(accessToken, `${this.#endpoints.calendar}/calendars/${encodeURIComponent(calendar)}/events`, { ...this.#query(query), singleEvents: 'true', orderBy: 'startTime', ...(query.q === undefined ? {} : { q: query.q }) });
  }

  async instances(accessToken: string, calendar: string, id: string, query: EventQuery): Promise<{ items: GoogleEvent[]; more: boolean }> {
    return this.#page(accessToken, `${this.#eventUrl(calendar, id)}/instances`, this.#query(query));
  }

  async event(accessToken: string, calendar: string, id: string): Promise<GoogleEvent> {
    return GoogleEvent.parse(await this.#json('GET', this.#eventUrl(calendar, id), accessToken));
  }

  async insert(accessToken: string, calendar: string, event: EventWrite, sendUpdates: SendUpdates): Promise<GoogleEvent> {
    return GoogleEvent.parse(await this.#json('POST', `${this.#endpoints.calendar}/calendars/${encodeURIComponent(calendar)}/events?sendUpdates=${sendUpdates}`, accessToken, event));
  }

  async patch(accessToken: string, calendar: string, id: string, changes: EventWrite, sendUpdates: SendUpdates): Promise<GoogleEvent> {
    return GoogleEvent.parse(await this.#json('PATCH', `${this.#eventUrl(calendar, id)}?sendUpdates=${sendUpdates}`, accessToken, changes));
  }

  async remove(accessToken: string, calendar: string, id: string, sendUpdates: SendUpdates): Promise<void> {
    await this.#json('DELETE', `${this.#eventUrl(calendar, id)}?sendUpdates=${sendUpdates}`, accessToken);
  }

  async freebusy(accessToken: string, query: { timeMin: string; timeMax: string; items: readonly string[] }): Promise<FreeBusyAnswer> {
    return FreeBusyAnswer.parse(await this.#json('POST', `${this.#endpoints.calendar}/freeBusy`, accessToken, { timeMin: query.timeMin, timeMax: query.timeMax, items: query.items.map((id) => ({ id })) }));
  }

  async changes(accessToken: string, calendar: string, query: ChangesQuery): Promise<ChangesPage> {
    const url = new URL(`${this.#endpoints.calendar}/calendars/${encodeURIComponent(calendar)}/events`);
    const params: Record<string, string | undefined> = {
      singleEvents: 'true', showDeleted: 'true', maxResults: String(query.maxResults), pageToken: query.pageToken, timeZone: query.timeZone,
      // Google takes the window only without a sync token
      ...(query.syncToken === undefined ? { timeMin: query.timeMin, timeMax: query.timeMax } : { syncToken: query.syncToken }),
    };
    for (const [key, value] of Object.entries(params)) { if (value !== undefined) { url.searchParams.set(key, value); } }
    try {
      return ChangesPage.parse(await this.#json('GET', url.href, accessToken));
    } catch (error) {
      if (error instanceof GoogleProblem && error.status === 410) { throw new SyncExpired('Google no longer has the changes since the last sync.'); }
      throw error;
    }
  }

  #query(query: EventQuery): Record<string, string> {
    return {
      maxResults: String(query.maxResults), ...(query.timeMin === undefined ? {} : { timeMin: query.timeMin }), ...(query.timeMax === undefined ? {} : { timeMax: query.timeMax }),
      ...(query.timeZone === undefined ? {} : { timeZone: query.timeZone }),
    };
  }

  async #page(accessToken: string, address: string, params: Record<string, string>): Promise<{ items: GoogleEvent[]; more: boolean }> {
    const url = new URL(address);
    for (const [key, value] of Object.entries(params)) { url.searchParams.set(key, value); }
    const page = EventPage.parse(await this.#json('GET', url.href, accessToken));
    return { items: page.items, more: page.nextPageToken !== undefined };
  }

  #eventUrl(calendar: string, id: string): string {
    return `${this.#endpoints.calendar}/calendars/${encodeURIComponent(calendar)}/events/${encodeURIComponent(id)}`;
  }

  #form(url: string, fields: Record<string, string>): Promise<unknown> {
    return this.#send(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  }

  #json(method: string, url: string, accessToken: string, body?: unknown): Promise<unknown> {
    return this.#send(url, {
      method,
      headers: { authorization: `Bearer ${accessToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async #send(url: string, init: RequestInit): Promise<unknown> {
    const send = async (): Promise<Response> => {
      try {
        return await this.#fetch(url, { ...init, signal: AbortSignal.timeout(this.#timeout) });
      } catch (error) {
        throw new GoogleProblem('network', `Couldn't reach Google: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    };
    // busy (429, a 5xx, a rate-limit 403): wait as long as asked, or back off, a few times, then fail as busy
    const { response, text } = await sendRetrying(send, {
      policy: this.#retry, sleep: this.#sleep, now: () => Date.now(), busy: googleBusy,
      gaveUp: (status, wait) => new GoogleProblem('busy', `Google is busy (${status}); try again in ${Math.max(1, Math.ceil(wait / 1_000))} seconds.`),
    });
    if (!response.ok) { throw problemFor(response.status, text); }
    if (text.trim() === '') { return {}; }
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed;
    } catch (error) {
      throw new GoogleProblem('garbled', 'Google answered with something that is not JSON.', { cause: error });
    }
  }
}
