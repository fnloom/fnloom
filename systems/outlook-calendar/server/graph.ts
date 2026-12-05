/**
 * Microsoft's identity platform and Microsoft Graph, behind `GraphApi`: `FetchGraphApi` calls the real endpoints with a
 * `fetch` (the OAuth 2 code flow with `offline_access`, token refresh, the account's calendars, `calendarView` pages
 * followed through `@odata.nextLink`, one event, and creating, changing and deleting events), asking Graph for times in
 * the person's zone and for plain-text bodies (`Prefer` headers), and waiting out throttling (`429` and `Retry-After`).
 * Tests run it against `FakeGraph` (`fake.ts`), a fake of these endpoints. Every answer is checked with the zod schemas
 * here, and every failure is a `GraphProblem` with a code the fns can act on.
 */
import { z } from 'zod';

/** What can go wrong talking to Microsoft. */
export type GraphProblemCode = 'unauthorized' | 'expired' | 'forbidden' | 'not-found' | 'invalid' | 'busy' | 'network' | 'garbled';

/** A failed Microsoft call. */
export class GraphProblem extends Error {
  override readonly name = 'GraphProblem';
  readonly code: GraphProblemCode;
  constructor(code: GraphProblemCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/** The Microsoft Entra app an admin configured. `tenant` defaults to `common`. */
export interface OAuthClient {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly tenant?: string | undefined;
}

/** Tokens from the token endpoint. Microsoft sends a new refresh token with each one; keep the newest. */
export const TokenAnswer = z.object({
  access_token: z.string().min(1),
  expires_in: z.coerce.number(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
});
export type TokenAnswer = z.infer<typeof TokenAnswer>;

/** A name and address (Graph's `emailAddress`). */
export const GraphEmail = z.object({ name: z.string().nullish(), address: z.string().nullish() });

/** One of the account's calendars. */
export const GraphCalendar = z.object({
  id: z.string(),
  name: z.string().nullish(),
  isDefaultCalendar: z.boolean().nullish(),
  canEdit: z.boolean().nullish(),
  owner: GraphEmail.nullish(),
});
export type GraphCalendar = z.infer<typeof GraphCalendar>;

/** An event's start or end: a wall clock and the zone it is in (Graph's `dateTimeTimeZone`). */
export const GraphTime = z.object({ dateTime: z.string(), timeZone: z.string().nullish() });
export type GraphTime = z.infer<typeof GraphTime>;

/** A Graph event (the fields this system reads). */
export const GraphEvent = z.object({
  id: z.string(),
  subject: z.string().nullish(),
  body: z.object({ contentType: z.string().nullish(), content: z.string().nullish() }).nullish(),
  bodyPreview: z.string().nullish(),
  start: GraphTime.nullish(),
  end: GraphTime.nullish(),
  isAllDay: z.boolean().nullish(),
  isCancelled: z.boolean().nullish(),
  location: z.object({ displayName: z.string().nullish() }).nullish(),
  attendees: z.array(z.object({ emailAddress: GraphEmail.nullish(), type: z.string().nullish() })).nullish(),
  organizer: z.object({ emailAddress: GraphEmail.nullish() }).nullish(),
  webLink: z.string().nullish(),
  /** `singleInstance`, `occurrence`, `exception` (a changed occurrence) or `seriesMaster`. */
  type: z.string().nullish(),
  seriesMasterId: z.string().nullish(),
});
export type GraphEvent = z.infer<typeof GraphEvent>;

/** What an event is made or changed with (Graph's own field names). */
export const EventWrite = z.object({
  subject: z.string(),
  body: z.object({ contentType: z.enum(['text', 'html']), content: z.string() }),
  start: z.object({ dateTime: z.string(), timeZone: z.string() }),
  end: z.object({ dateTime: z.string(), timeZone: z.string() }),
  isAllDay: z.boolean(),
  location: z.object({ displayName: z.string() }),
  attendees: z.array(z.object({ emailAddress: z.object({ address: z.string(), name: z.string().optional() }), type: z.enum(['required', 'optional', 'resource']) })),
}).partial();
export type EventWrite = z.infer<typeof EventWrite>;

/** A page of a collection: its items and the link to the next page. */
export const pageOf = <T extends z.ZodType>(item: T) => z.object({ value: z.array(item).default([]), '@odata.nextLink': z.string().optional() });

/** How events are looked up in a calendar's view (every occurrence of a repeating event in the range, one each). */
export interface EventQuery {
  /** The range, as ISO instants. */
  readonly start: string;
  readonly end: string;
  /** The zone the times come back in. */
  readonly timeZone: string;
  /** How many events to give; `more` says there were others. */
  readonly limit: number;
  /** Keep only the events this says yes to (a search), reading page after page for them. */
  readonly match?: (event: GraphEvent) => boolean;
  /** Read at most this many pages (a search's bound): `more` is then true when pages were left. */
  readonly maxPages?: number;
  /** Events per page asked for; the limit when absent. */
  readonly pageSize?: number;
}

/** Microsoft, as this system uses it. */
export interface GraphApi {
  /** Where to send the person to sign in and consent. */
  authUrl(client: OAuthClient, redirect: string, state: string): string;
  /** Trade the code from the redirect for tokens. */
  exchange(client: OAuthClient, code: string, redirect: string): Promise<TokenAnswer>;
  /** New tokens from a refresh token; `expired` when Microsoft refuses it. */
  refresh(client: OAuthClient, refreshToken: string): Promise<TokenAnswer>;
  /** Every calendar of the account (every page). */
  calendars(accessToken: string): Promise<GraphCalendar[]>;
  /** Events in a range, earliest first; `more` when there were more than the limit. */
  events(accessToken: string, calendar: string, query: EventQuery): Promise<{ items: GraphEvent[]; more: boolean }>;
  event(accessToken: string, calendar: string, id: string, timeZone: string): Promise<GraphEvent>;
  create(accessToken: string, calendar: string, event: EventWrite, timeZone: string): Promise<GraphEvent>;
  update(accessToken: string, calendar: string, id: string, changes: EventWrite, timeZone: string): Promise<GraphEvent>;
  remove(accessToken: string, calendar: string, id: string): Promise<void>;
}

/** Microsoft's addresses (tests point them at a fake). */
export interface GraphEndpoints {
  /** The identity platform: `<login>/<tenant>/oauth2/v2.0/authorize` and `/token`. */
  readonly login: string;
  /** Microsoft Graph's v1.0 root. */
  readonly graph: string;
}

/** The real addresses. */
export const GRAPH_ENDPOINTS: GraphEndpoints = {
  login: 'https://login.microsoftonline.com',
  graph: 'https://graph.microsoft.com/v1.0',
};

/**
 * The delegated permissions asked for: read and write the person's calendars, and a refresh token to keep working
 * without them. The account's name comes from its main calendar's owner, so no profile permission is needed.
 */
export const GRAPH_SCOPES = ['offline_access', 'https://graph.microsoft.com/Calendars.ReadWrite'] as const;

/** The calendar `primary` means: the account's main one. */
export const PRIMARY = 'primary';

/** The event fields read. */
const SELECT = 'id,subject,body,bodyPreview,start,end,isAllDay,isCancelled,location,attendees,organizer,webLink,type,seriesMasterId';

/** How throttling is waited out. */
export interface RetryPolicy {
  /** Tries after the first. */
  readonly retries: number;
  /** The longest wait asked for (`Retry-After`) that is waited out; a longer one fails as busy. */
  readonly maxWait: number;
}

/** What Microsoft said went wrong, from its error body (Graph's `error.message`, the token endpoint's `error_description`). */
function detailOf(text: string): string {
  try {
    const parsed = z.object({
      error: z.union([z.string(), z.object({ code: z.string().optional(), message: z.string().optional() })]).optional(),
      error_description: z.string().optional(),
    }).parse(JSON.parse(text));
    if (parsed.error_description !== undefined) { return parsed.error_description.split(/\r?\n/)[0] ?? ''; }
    if (typeof parsed.error === 'string') { return parsed.error; }
    return parsed.error?.message ?? parsed.error?.code ?? text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

/** The problem for a failed status. */
function problemFor(status: number, text: string): GraphProblem {
  const detail = detailOf(text);
  if (status === 401) { return new GraphProblem('unauthorized', `Microsoft refused the access token: ${detail}`); }
  if (status === 403) { return new GraphProblem('forbidden', `Microsoft refused: ${detail}`); }
  if (status === 404 || status === 410) { return new GraphProblem('not-found', 'Outlook has no such event or calendar.'); }
  if (status === 429 || status >= 500) { return new GraphProblem('busy', `Outlook is busy (${status}); try again shortly.`); }
  return new GraphProblem('invalid', `Microsoft refused the request (${status}): ${detail}`);
}

/** The wait a throttled answer asks for, in ms: `Retry-After` in seconds or as a date. */
function retryAfter(response: Response, now: number): number | undefined {
  const header = response.headers.get('retry-after');
  if (header === null) { return undefined; }
  const seconds = Number(header);
  if (Number.isFinite(seconds)) { return Math.max(0, seconds * 1_000); }
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** `GraphApi` over `fetch`. */
export class FetchGraphApi implements GraphApi {
  readonly #fetch: typeof fetch;
  readonly #endpoints: GraphEndpoints;
  readonly #timeout: number;
  readonly #retry: RetryPolicy;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: { fetch: typeof fetch; endpoints?: GraphEndpoints; timeout: number; retry?: RetryPolicy; sleep?: (ms: number) => Promise<void> }) {
    this.#fetch = options.fetch;
    this.#endpoints = options.endpoints ?? GRAPH_ENDPOINTS;
    this.#timeout = options.timeout;
    this.#retry = options.retry ?? { retries: 2, maxWait: 10_000 };
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  }

  authUrl(client: OAuthClient, redirect: string, state: string): string {
    const url = new URL(this.#authority(client, 'authorize'));
    const params = { client_id: client.clientId, response_type: 'code', redirect_uri: redirect, response_mode: 'query', scope: GRAPH_SCOPES.join(' '), prompt: 'select_account', state };
    for (const [key, value] of Object.entries(params)) { url.searchParams.set(key, value); }
    return url.href;
  }

  async exchange(client: OAuthClient, code: string, redirect: string): Promise<TokenAnswer> {
    try {
      return TokenAnswer.parse(await this.#form(this.#authority(client, 'token'), {
        client_id: client.clientId, client_secret: client.clientSecret, code, redirect_uri: redirect, grant_type: 'authorization_code', scope: GRAPH_SCOPES.join(' '),
      }));
    } catch (error) {
      // 401 here is the app's own id or secret, which only an admin can fix
      if (error instanceof GraphProblem && error.code === 'unauthorized') { throw new GraphProblem('invalid', `Microsoft refused this app's client id or secret; an admin must check the Outlook Calendar system's config (${error.message.replace(/^[^:]*: /, '')}).`, { cause: error }); }
      throw error;
    }
  }

  async refresh(client: OAuthClient, refreshToken: string): Promise<TokenAnswer> {
    try {
      return TokenAnswer.parse(await this.#form(this.#authority(client, 'token'), {
        client_id: client.clientId, client_secret: client.clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token', scope: GRAPH_SCOPES.join(' '),
      }));
    } catch (error) {
      // a refused refresh token (revoked, expired, consent withdrawn, the app changed) can only be fixed by connecting again
      if (error instanceof GraphProblem && (error.code === 'invalid' || error.code === 'unauthorized')) { throw new GraphProblem('expired', 'Microsoft no longer accepts this connection; connect your Outlook calendar again.', { cause: error }); }
      throw error;
    }
  }

  async calendars(accessToken: string): Promise<GraphCalendar[]> {
    const calendars: GraphCalendar[] = [];
    let next: string | undefined = `${this.#endpoints.graph}/me/calendars?$select=id,name,isDefaultCalendar,canEdit,owner&$top=100`;
    while (next !== undefined) {
      const page = pageOf(GraphCalendar).parse(await this.#json('GET', next, accessToken));
      calendars.push(...page.value);
      next = this.#nextOf(page['@odata.nextLink']);
    }
    return calendars;
  }

  async events(accessToken: string, calendar: string, query: EventQuery): Promise<{ items: GraphEvent[]; more: boolean }> {
    const url = new URL(`${this.#calendarPath(calendar)}/calendarView`);
    const params = { startDateTime: query.start, endDateTime: query.end, $orderby: 'start/dateTime', $top: String(query.pageSize ?? query.limit), $select: SELECT };
    for (const [key, value] of Object.entries(params)) { url.searchParams.set(key, value); }
    const items: GraphEvent[] = [];
    let next: string | undefined = url.href;
    let pages = 0;
    while (next !== undefined) {
      const page = pageOf(GraphEvent).parse(await this.#json('GET', next, accessToken, undefined, query.timeZone));
      pages += 1;
      for (const event of page.value) {
        if (query.match !== undefined && !query.match(event)) { continue; }
        items.push(event);
        if (items.length > query.limit) { return { items: items.slice(0, query.limit), more: true }; }
      }
      next = this.#nextOf(page['@odata.nextLink']);
      if (next !== undefined && query.maxPages !== undefined && pages >= query.maxPages) { return { items, more: true }; }
    }
    return { items, more: false };
  }

  async event(accessToken: string, calendar: string, id: string, timeZone: string): Promise<GraphEvent> {
    return GraphEvent.parse(await this.#json('GET', `${this.#eventUrl(calendar, id)}?$select=${SELECT}`, accessToken, undefined, timeZone));
  }

  async create(accessToken: string, calendar: string, event: EventWrite, timeZone: string): Promise<GraphEvent> {
    return GraphEvent.parse(await this.#json('POST', `${this.#calendarPath(calendar)}/events`, accessToken, event, timeZone));
  }

  async update(accessToken: string, calendar: string, id: string, changes: EventWrite, timeZone: string): Promise<GraphEvent> {
    return GraphEvent.parse(await this.#json('PATCH', this.#eventUrl(calendar, id), accessToken, changes, timeZone));
  }

  async remove(accessToken: string, calendar: string, id: string): Promise<void> {
    await this.#json('DELETE', this.#eventUrl(calendar, id), accessToken);
  }

  #authority(client: OAuthClient, what: 'authorize' | 'token'): string {
    return `${this.#endpoints.login}/${encodeURIComponent(client.tenant ?? 'common')}/oauth2/v2.0/${what}`;
  }

  /** The account's main calendar is `/me/calendar`; another is `/me/calendars/<id>`. */
  #calendarPath(calendar: string): string {
    return calendar === PRIMARY ? `${this.#endpoints.graph}/me/calendar` : `${this.#endpoints.graph}/me/calendars/${encodeURIComponent(calendar)}`;
  }

  #eventUrl(calendar: string, id: string): string {
    return `${this.#calendarPath(calendar)}/events/${encodeURIComponent(id)}`;
  }

  /** The next page's address, only when it is Graph's own (the bearer token never goes anywhere else). */
  #nextOf(link: string | undefined): string | undefined {
    if (link === undefined) { return undefined; }
    if (!link.startsWith(`${this.#endpoints.graph}/`)) { throw new GraphProblem('garbled', 'Microsoft Graph sent a next page somewhere else.'); }
    return link;
  }

  #form(url: string, fields: Record<string, string>): Promise<unknown> {
    return this.#send(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  }

  #json(method: string, url: string, accessToken: string, body?: unknown, timeZone?: string): Promise<unknown> {
    return this.#send(url, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        // times in the person's zone, and bodies as plain text, not HTML
        ...(timeZone === undefined ? {} : { prefer: `outlook.timezone="${timeZone}", outlook.body-content-type="text"` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async #send(url: string, init: RequestInit): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.#fetch(url, { ...init, signal: AbortSignal.timeout(this.#timeout) });
      } catch (error) {
        throw new GraphProblem('network', `Couldn't reach Microsoft: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      const text = await response.text();
      // throttled (or briefly unavailable): wait as long as asked, when that is short enough, and try again
      if ([429, 503, 504].includes(response.status)) {
        const wait = retryAfter(response, Date.now()) ?? 1_000 * 2 ** attempt;
        if (attempt < this.#retry.retries && wait <= this.#retry.maxWait) {
          await this.#sleep(wait);
          continue;
        }
        throw new GraphProblem('busy', `Outlook is busy (${response.status}); try again in ${Math.max(1, Math.ceil(wait / 1_000))} seconds.`);
      }
      if (!response.ok) { throw problemFor(response.status, text); }
      if (text.trim() === '') { return {}; }
      try {
        const parsed: unknown = JSON.parse(text);
        return parsed;
      } catch (error) {
        throw new GraphProblem('garbled', 'Microsoft answered with something that is not JSON.', { cause: error });
      }
    }
  }
}
