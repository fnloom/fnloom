/**
 * Microsoft's identity platform and Microsoft Graph, behind `GraphApi`: `FetchGraphApi` calls the real endpoints with a
 * `fetch` (the OAuth 2 code flow with `offline_access`, token refresh, the account's calendars, `calendarView` pages
 * followed through `@odata.nextLink`, one event, and creating, changing and deleting events), asking Graph for times in
 * the person's zone and for plain-text bodies (`Prefer` headers), a series' occurrences, cancelling with a message,
 * answering invitations, other people's free/busy (`getSchedule`) and meeting times (`findMeetingTimes`), and waiting
 * out a busy Graph (429 or a 5xx: `Retry-After`, else backing off, as google-calendar does, with the calendar kit's
 * `sendRetrying`).
 * Tests run it against `FakeGraph` (`fake.ts`), a fake of these endpoints. Every answer is checked with the zod schemas
 * here, and every failure is a `GraphProblem` with a code the fns can act on.
 */
import { DEFAULT_RETRY, sendRetrying, sleep, type RetryPolicy } from '@fnloom/calendar-kit/retry';
import type { GraphRecurrence } from '@fnloom/calendar-kit/rrule';
import { SyncExpired } from '@fnloom/sdk/server/sync';
import { z } from 'zod';
import { CALENDAR_SCOPES } from '../shared/index.ts';

export type { RetryPolicy };

/** What can go wrong talking to Microsoft. */
export type GraphProblemCode = 'unauthorized' | 'expired' | 'forbidden' | 'scope' | 'not-found' | 'invalid' | 'busy' | 'network' | 'garbled';

/** A failed Microsoft call. */
export class GraphProblem extends Error {
  override readonly name = 'GraphProblem';
  readonly code: GraphProblemCode;
  /** Microsoft's HTTP status, when it answered with one. */
  readonly status: number | undefined;
  constructor(code: GraphProblemCode, message: string, options?: { cause?: unknown; status?: number }) {
    super(message, options);
    this.code = code;
    this.status = options?.status;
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
  hexColor: z.string().nullish(),
});
export type GraphCalendar = z.infer<typeof GraphCalendar>;

/** An event's start or end: a wall clock and the zone it is in (Graph's `dateTimeTimeZone`). */
export const GraphTime = z.object({ dateTime: z.string(), timeZone: z.string().nullish() });
export type GraphTime = z.infer<typeof GraphTime>;

/** Graph's recurrence (`patternedRecurrence`), as the calendar kit reads it. */
export const GraphRecurrenceSchema = z.object({
  pattern: z.looseObject({ type: z.string(), interval: z.number().optional(), daysOfWeek: z.array(z.string()).nullish(), dayOfMonth: z.number().nullish(), month: z.number().nullish(), index: z.string().nullish(), firstDayOfWeek: z.string().nullish() }),
  range: z.looseObject({ type: z.string(), startDate: z.string(), endDate: z.string().nullish(), numberOfOccurrences: z.number().nullish(), recurrenceTimeZone: z.string().nullish() }),
});

/** A guest of an event, with their answer (`none`, `organizer`, `tentativelyAccepted`, `accepted`, `declined`, `notResponded`). */
export const GraphAttendee = z.object({
  emailAddress: GraphEmail.nullish(),
  /** `required`, `optional` or `resource`. */
  type: z.string().nullish(),
  status: z.object({ response: z.string().nullish() }).nullish(),
});
export type GraphAttendee = z.infer<typeof GraphAttendee>;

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
  isOrganizer: z.boolean().nullish(),
  location: z.object({ displayName: z.string().nullish() }).nullish(),
  attendees: z.array(GraphAttendee).nullish(),
  organizer: z.object({ emailAddress: GraphEmail.nullish() }).nullish(),
  /** The person's own answer. */
  responseStatus: z.object({ response: z.string().nullish() }).nullish(),
  webLink: z.string().nullish(),
  /** `singleInstance`, `occurrence`, `exception` (a changed occurrence) or `seriesMaster`. */
  type: z.string().nullish(),
  seriesMasterId: z.string().nullish(),
  /** When an occurrence was due before it was moved. */
  originalStart: z.string().nullish(),
  recurrence: GraphRecurrenceSchema.nullish(),
  /** `free`, `tentative`, `busy`, `oof`, `workingElsewhere`. */
  showAs: z.string().nullish(),
  isReminderOn: z.boolean().nullish(),
  reminderMinutesBeforeStart: z.number().nullish(),
  onlineMeeting: z.object({ joinUrl: z.string().nullish() }).nullish(),
  onlineMeetingProvider: z.string().nullish(),
  onlineMeetingUrl: z.string().nullish(),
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
  recurrence: GraphRecurrenceSchema.nullable(),
  isReminderOn: z.boolean(),
  reminderMinutesBeforeStart: z.number(),
}).partial();
export type EventWrite = Omit<z.infer<typeof EventWrite>, 'recurrence'> & { recurrence?: GraphRecurrence | null };

/** How a person answers an invitation, as Graph's action is named. */
export type GraphAnswer = 'accept' | 'decline' | 'tentativelyAccept';

/** One person's busy times (`getSchedule`), or why they can't be seen. */
export const ScheduleInfo = z.object({
  scheduleId: z.string(),
  scheduleItems: z.array(z.object({ status: z.string().nullish(), start: GraphTime, end: GraphTime })).nullish(),
  error: z.object({ message: z.string().nullish(), responseCode: z.string().nullish() }).nullish(),
});
export type ScheduleInfo = z.infer<typeof ScheduleInfo>;

/** Meeting times Graph suggests (`findMeetingTimes`). */
export const MeetingTimes = z.object({
  meetingTimeSuggestions: z.array(z.object({
    confidence: z.number().nullish(),
    meetingTimeSlot: z.object({ start: GraphTime, end: GraphTime }),
    attendeeAvailability: z.array(z.object({ attendee: z.object({ emailAddress: GraphEmail.nullish() }).nullish(), availability: z.string().nullish() })).nullish(),
  })).default([]),
  emptySuggestionsReason: z.string().nullish(),
});
export type MeetingTimes = z.infer<typeof MeetingTimes>;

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
  /** A series' occurrences in a range, earliest first. */
  instances(accessToken: string, calendar: string, id: string, query: { start: string; end: string; timeZone: string }): Promise<GraphEvent[]>;
  /** Cancel a meeting the person organizes, sending its guests the cancellation with a comment. */
  cancel(accessToken: string, calendar: string, id: string, comment: string | undefined): Promise<void>;
  /** Answer an invitation; `send`: tell the organizer. */
  respond(accessToken: string, calendar: string, id: string, answer: GraphAnswer, comment: string | undefined, send: boolean): Promise<void>;
  /** People's busy times in a range (`getSchedule`). */
  schedule(accessToken: string, query: { people: readonly string[]; start: string; end: string; timeZone: string }): Promise<ScheduleInfo[]>;
  /** Meeting times for people (`findMeetingTimes`) in the given slots. */
  meetingTimes(accessToken: string, query: { people: readonly string[]; slots: ReadonlyArray<{ start: string; end: string }>; minutes: number; timeZone: string; max: number }): Promise<MeetingTimes>;
  /**
   * A page of a calendar's `calendarView/delta` for sync: from a window (`start`/`end`), or from a link it gave
   * (`link`: a next page or the delta link). A delta link Microsoft no longer knows (410) throws `SyncExpired`.
   */
  changes(accessToken: string, calendar: string, query: { readonly link?: string | undefined; readonly start?: string | undefined; readonly end?: string | undefined; readonly timeZone: string }): Promise<ChangesPage>;
}

/** A page of a calendar's delta for sync: events, the ids gone, and where it goes on (`next`) or the cursor (`delta`). */
export interface ChangesPage {
  readonly items: GraphEvent[];
  readonly removed: string[];
  readonly next?: string;
  readonly delta?: string;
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
 * The delegated permissions the system's own (older) sign-in asks for: the calendar ones (`CALENDAR_SCOPES`), and a
 * refresh token to keep working without the person. The account's name comes from its main calendar's owner, so no
 * profile permission is needed.
 */
export const GRAPH_SCOPES = ['offline_access', ...CALENDAR_SCOPES.map((scope) => `https://graph.microsoft.com/${scope}`)] as const;

/** The calendar `primary` means: the account's main one. */
export const PRIMARY = 'primary';

/** The event fields read. */
const SELECT = 'id,subject,body,bodyPreview,start,end,isAllDay,isCancelled,isOrganizer,location,attendees,organizer,responseStatus,webLink,type,seriesMasterId,originalStart,recurrence,showAs,isReminderOn,reminderMinutesBeforeStart,onlineMeeting,onlineMeetingProvider,onlineMeetingUrl';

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
  if (status === 403 && /ErrorAccessDenied.*scope|insufficient privileges|Authorization_RequestDenied/i.test(text)) { return new GraphProblem('scope', 'Your Microsoft sign-in doesn\'t allow this yet: sign in again on the Outlook Calendar page to allow free/busy (other people\'s free/busy and meeting times need a work or school account).'); }
  if (status === 403) { return new GraphProblem('forbidden', `Microsoft refused: ${detail}`); }
  if (status === 404 || status === 410) { return new GraphProblem('not-found', 'Outlook has no such event or calendar.', { status }); }
  if (status === 429 || status >= 500) { return new GraphProblem('busy', `Outlook is busy (${status}); try again shortly.`); }
  return new GraphProblem('invalid', `Microsoft refused the request (${status}): ${detail}`);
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
    this.#retry = options.retry ?? DEFAULT_RETRY;
    this.#sleep = options.sleep ?? sleep;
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

  async instances(accessToken: string, calendar: string, id: string, query: { start: string; end: string; timeZone: string }): Promise<GraphEvent[]> {
    const url = new URL(`${this.#eventUrl(calendar, id)}/instances`);
    for (const [key, value] of Object.entries({ startDateTime: query.start, endDateTime: query.end, $select: SELECT, $top: '100' })) { url.searchParams.set(key, value); }
    const items: GraphEvent[] = [];
    let next: string | undefined = url.href;
    while (next !== undefined) {
      const page = pageOf(GraphEvent).parse(await this.#json('GET', next, accessToken, undefined, query.timeZone));
      items.push(...page.value);
      next = this.#nextOf(page['@odata.nextLink']);
    }
    return items;
  }

  async cancel(accessToken: string, calendar: string, id: string, comment: string | undefined): Promise<void> {
    await this.#json('POST', `${this.#eventUrl(calendar, id)}/cancel`, accessToken, comment === undefined ? {} : { comment });
  }

  async respond(accessToken: string, calendar: string, id: string, answer: GraphAnswer, comment: string | undefined, send: boolean): Promise<void> {
    await this.#json('POST', `${this.#eventUrl(calendar, id)}/${answer}`, accessToken, { sendResponse: send, ...(comment === undefined ? {} : { comment }) });
  }

  async schedule(accessToken: string, query: { people: readonly string[]; start: string; end: string; timeZone: string }): Promise<ScheduleInfo[]> {
    const body = { schedules: query.people, startTime: { dateTime: query.start, timeZone: query.timeZone }, endTime: { dateTime: query.end, timeZone: query.timeZone }, availabilityViewInterval: 15 };
    return z.object({ value: z.array(ScheduleInfo).default([]) }).parse(await this.#json('POST', `${this.#endpoints.graph}/me/calendar/getSchedule`, accessToken, body, query.timeZone)).value;
  }

  async meetingTimes(accessToken: string, query: { people: readonly string[]; slots: ReadonlyArray<{ start: string; end: string }>; minutes: number; timeZone: string; max: number }): Promise<MeetingTimes> {
    const body = {
      attendees: query.people.map((address) => ({ type: 'required', emailAddress: { address } })),
      timeConstraint: { activityDomain: 'unrestricted', timeSlots: query.slots.map((slot) => ({ start: { dateTime: slot.start, timeZone: query.timeZone }, end: { dateTime: slot.end, timeZone: query.timeZone } })) },
      meetingDuration: `PT${query.minutes}M`,
      maxCandidates: query.max,
      isOrganizerOptional: false,
      returnSuggestionReasons: true,
      minimumAttendeePercentage: 0,
    };
    return MeetingTimes.parse(await this.#json('POST', `${this.#endpoints.graph}/me/findMeetingTimes`, accessToken, body, query.timeZone));
  }

  #authority(client: OAuthClient, what: 'authorize' | 'token'): string {
    return `${this.#endpoints.login}/${encodeURIComponent(client.tenant ?? 'common')}/oauth2/v2.0/${what}`;
  }

  /** The account's main calendar is `/me/calendar`; another is `/me/calendars/<id>`. */
  async changes(accessToken: string, calendar: string, query: { readonly link?: string | undefined; readonly start?: string | undefined; readonly end?: string | undefined; readonly timeZone: string }): Promise<ChangesPage> {
    let url = query.link === undefined ? undefined : this.#nextOf(query.link);
    if (url === undefined) {
      const view = new URL(`${this.#calendarPath(calendar)}/calendarView/delta`);
      view.searchParams.set('startDateTime', query.start ?? new Date(0).toISOString());
      view.searchParams.set('endDateTime', query.end ?? new Date(Date.UTC(2100, 0, 1)).toISOString());
      url = view.href;
    }
    let answer: unknown;
    try {
      answer = await this.#json('GET', url, accessToken, undefined, query.timeZone);
    } catch (error) {
      if (error instanceof GraphProblem && error.status === 410) { throw new SyncExpired('Outlook no longer has the changes since the last sync.'); }
      throw error;
    }
    const page = z.object({ value: z.array(z.record(z.string(), z.unknown())).default([]), '@odata.nextLink': z.string().optional(), '@odata.deltaLink': z.string().optional() }).parse(answer);
    const items: GraphEvent[] = [];
    const removed: string[] = [];
    for (const raw of page.value) {
      if ('@removed' in raw) { if (typeof raw['id'] === 'string') { removed.push(raw['id']); } continue; }
      items.push(GraphEvent.parse(raw));
    }
    const next = this.#nextOf(page['@odata.nextLink']);
    const delta = this.#nextOf(page['@odata.deltaLink']);
    return { items, removed, ...(next === undefined ? {} : { next }), ...(delta === undefined ? {} : { delta }) };
  }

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
    const send = async (): Promise<Response> => {
      try {
        return await this.#fetch(url, { ...init, signal: AbortSignal.timeout(this.#timeout) });
      } catch (error) {
        throw new GraphProblem('network', `Couldn't reach Microsoft: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    };
    // throttled or briefly unavailable (429, a 5xx): wait as long as asked, or back off, a few times, then fail as busy
    const { response, text } = await sendRetrying(send, {
      policy: this.#retry, sleep: this.#sleep, now: () => Date.now(), busy: (status) => status === 429 || status >= 500,
      gaveUp: (status, wait) => new GraphProblem('busy', `Outlook is busy (${status}); try again in ${Math.max(1, Math.ceil(wait / 1_000))} seconds.`),
    });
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
