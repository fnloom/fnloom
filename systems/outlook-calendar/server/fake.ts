/**
 * A fake of Microsoft's identity platform and Microsoft Graph's calendar endpoints, as a `fetch`, so tests run the
 * real `FetchGraphApi` against it. It keeps one account's calendars and events in memory and answers as Graph does:
 *
 * - **Tokens:** the code flow (`good-code`) and refresh tokens (each refresh issues a new one), a wrong client secret
 *   refused, an access token that can be made to expire (401), and `offline_access` needed for a refresh token.
 * - **Paging:** `$top` and `$skip`, with `@odata.nextLink` while there is more; pages never exceed `maxPageSize`.
 * - **Time zones:** events keep the zone they were written in; answers give wall clocks in the zone the `Prefer:
 *   outlook.timezone` header asks for (UTC without one), and bodies as text or HTML (`outlook.body-content-type`).
 * - **Repeating events:** a series (`recurrence`: daily, weekly or monthly on a day, until a date, a count or no end;
 *   the calendar kit expands it) is expanded by `calendarView` and `/instances` into occurrences, each with its own
 *   id and `seriesMasterId`; an occurrence can be changed (it becomes an `exception`) or deleted alone, and the
 *   series as a whole by its id (its recurrence too).
 * - **Meetings:** the person organizes what they create (`isOrganizer`); others' meetings are added with an
 *   organizer; `/cancel` (organizer only, with its comment), `/accept`, `/decline` and `/tentativelyAccept` (with
 *   a comment and `sendResponse`) are recorded in `cancellations` and `answers`.
 * - **Free/busy:** `getSchedule` and `findMeetingTimes` from `people` (other people's busy times) and the person's
 *   own events; someone missing can't be seen.
 * - **All-day events:** `isAllDay` with midnight starts and ends, refused otherwise.
 * - **Throttling:** `throttle(n, seconds)` answers the next n Graph calls with 429 and `Retry-After`.
 *
 * Every request is recorded. Used by the `*.test.ts` files only.
 */
import { suggestTimes } from '@fnloom/calendar-kit/free';
import { ruleDates, ruleOfGraph } from '@fnloom/calendar-kit/rrule';
import { z } from 'zod';
import { EventWrite, GraphRecurrenceSchema, type GraphEndpoints } from './graph.ts';
import { addDays, instantOfWall, knownZone, wallAt } from './zones.ts';

/** The fake account's owner, as its calendars name it. */
export const FAKE_OWNER = { name: 'Tess Tester', address: 'tess@example.com' };
/** The fake's addresses. */
export const FAKE_ENDPOINTS: GraphEndpoints = { login: 'https://login.fake.test', graph: 'https://graph.fake.test/v1.0' };
/** The client the fake's token endpoint accepts. */
export const FAKE_CLIENT = { clientId: 'client-1', clientSecret: 'shh' };
/** The main calendar's id, and the others'. */
export const MAIN = 'AAMkCal-main';
export const WORK = 'AAMkCal-work';
export const HOLIDAYS = 'AAMkCal-holidays';

/** A series' pattern and range, as Graph's `patternedRecurrence`. */
export const Recurrence = GraphRecurrenceSchema;
export type Recurrence = z.infer<typeof Recurrence>;

type Time = { dateTime: string; timeZone: string };
type Person = { address: string; name?: string | undefined };

interface Fields {
  subject: string;
  body: { contentType: 'text' | 'html'; content: string };
  location: string;
  attendees: Array<{ emailAddress: Person; type: string }>;
  isAllDay: boolean;
  start: Time;
  end: Time;
  /** The person's own answer to someone else's meeting. */
  answer: string;
}

interface Stored extends Fields {
  id: string;
  calendar: string;
  organizer: Person;
  isCancelled: boolean;
  recurrence?: Recurrence;
  /** A series' changed occurrences, by date. */
  exceptions: Map<string, Partial<Fields>>;
  /** A series' deleted occurrences, by date. */
  cancelled: Set<string>;
}

/** An event as one answer sees it: a single event, a series, or one occurrence of a series. */
interface Resolved extends Fields {
  id: string;
  calendar: string;
  organizer: Person;
  isCancelled: boolean;
  type: 'singleInstance' | 'seriesMaster' | 'occurrence' | 'exception';
  seriesMasterId?: string;
  recurrence?: Recurrence;
}

/** A recorded request. */
export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly prefer?: string;
}

const daysBetween = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** A Graph error answer. */
function graphError(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error: { code, message } }, { status, headers });
}

/** The fake. `fetch` is what `FetchGraphApi` is given. */
export class FakeGraph {
  readonly requests: FakeRequest[] = [];
  readonly calendars = [
    { id: MAIN, name: 'Calendar', isDefaultCalendar: true, canEdit: true, owner: FAKE_OWNER, hexColor: '#e74856' },
    { id: WORK, name: 'Work', isDefaultCalendar: false, canEdit: true, owner: FAKE_OWNER },
    { id: HOLIDAYS, name: 'United States holidays', isDefaultCalendar: false, canEdit: false, owner: FAKE_OWNER },
  ];
  readonly events: Stored[] = [];
  /** Other people's busy times by email (as instants); one missing is a calendar Outlook can't see. */
  readonly people = new Map<string, Array<{ start: number; end: number }>>();
  /** Meetings cancelled with `/cancel`, with their comment. */
  readonly cancellations: Array<{ id: string; comment: string | undefined }> = [];
  /** Invitations answered, with the comment and whether the organizer was told. */
  readonly answers: Array<{ id: string; action: string; comment: string | undefined; sendResponse: boolean }> = [];
  readonly live = new Set<string>();
  readonly refreshTokens = new Set<string>();
  /** Whether tokens come with a refresh token (when `offline_access` is asked for). */
  grantRefresh = true;
  /** Most items a page holds, whatever `$top` asks. */
  maxPageSize = 1_000;
  #throttled = 0;
  #retryAfter = 1;
  #issued = 0;
  #ids = 0;
  /** Each delta token's window and what it held then. */
  readonly #deltaTokens = new Map<string, { from: number; to: number; events: Map<string, string> }>();
  #deltaCount = 0;

  /** Answer the next `times` Graph calls with 429 and `Retry-After: seconds`. */
  throttle(times: number, seconds: number): void {
    this.#throttled = times;
    this.#retryAfter = seconds;
  }

  /** Make an access token stop working, as an expired one does. */
  expire(accessToken: string): void {
    this.live.delete(accessToken);
  }

  /** Put an event straight in a calendar (a series with `recurrence`); gives its id. */
  add(calendar: string, event: { subject: string; start: Time; end: Time; isAllDay?: boolean; recurrence?: Recurrence; location?: string; body?: string; attendees?: string[]; organizer?: Person; answer?: string }): string {
    const stored: Stored = {
      id: this.#newId(), calendar, subject: event.subject, body: { contentType: 'html', content: event.body === undefined ? '' : `<html><body><p>${event.body}</p></body></html>` },
      location: event.location ?? '', attendees: (event.attendees ?? []).map((address) => ({ emailAddress: { address }, type: 'required' })),
      isAllDay: event.isAllDay ?? false, start: event.start, end: event.end, organizer: event.organizer ?? FAKE_OWNER, isCancelled: false, answer: event.answer ?? 'notResponded',
      ...(event.recurrence === undefined ? {} : { recurrence: Recurrence.parse(event.recurrence) }),
      exceptions: new Map(), cancelled: new Set(),
    };
    this.events.push(stored);
    return stored.id;
  }

  /** The fetch Graph and the token endpoint answer through. */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    const prefer = headers.get('prefer') ?? undefined;
    this.requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), ...(prefer === undefined ? {} : { prefer }) });
    await Promise.resolve();
    if (url.origin === new URL(FAKE_ENDPOINTS.login).origin) { return this.#token(url, method, body); }
    if (url.origin !== new URL(FAKE_ENDPOINTS.graph).origin) { return new Response('no such host', { status: 502 }); }
    if (this.#throttled > 0) {
      this.#throttled -= 1;
      return graphError(429, 'TooManyRequests', 'Too many requests; please try again later.', { 'retry-after': String(this.#retryAfter) });
    }
    const token = /^Bearer (.+)$/.exec(headers.get('authorization') ?? '')?.[1];
    if (token === undefined || !this.live.has(token)) { return graphError(401, 'InvalidAuthenticationToken', 'Access token has expired or is not yet valid.'); }
    return this.#graph(url, method, body, prefer);
  };

  // ─── tokens ─────────────────────────────────────────────────────────────────

  #token(url: URL, method: string, body: string): Response {
    if (method !== 'POST' || !/^\/[^/]+\/oauth2\/v2\.0\/token$/.test(url.pathname)) { return new Response('not found', { status: 404 }); }
    const form = new URLSearchParams(body);
    if (form.get('client_id') !== FAKE_CLIENT.clientId || form.get('client_secret') !== FAKE_CLIENT.clientSecret) {
      return Response.json({ error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.\r\nTrace ID: 0' }, { status: 401 });
    }
    const offline = (form.get('scope') ?? '').split(' ').includes('offline_access');
    const refused = () => Response.json({ error: 'invalid_grant', error_description: 'AADSTS70008: The provided authorization code or refresh token has expired due to inactivity.\r\nTrace ID: 0' }, { status: 400 });
    if (form.get('grant_type') === 'authorization_code') {
      if (form.get('code') !== 'good-code') { return refused(); }
      return Response.json(this.#tokens(offline));
    }
    if (form.get('grant_type') === 'refresh_token') {
      if (!this.refreshTokens.has(form.get('refresh_token') ?? '')) { return refused(); }
      return Response.json(this.#tokens(offline));
    }
    return Response.json({ error: 'unsupported_grant_type', error_description: 'AADSTS70003: The app requested an unsupported grant type.' }, { status: 400 });
  }

  #tokens(offline: boolean): Record<string, unknown> {
    const access = `access-${(this.#issued += 1)}`;
    this.live.add(access);
    const answer: Record<string, unknown> = { token_type: 'Bearer', scope: 'https://graph.microsoft.com/Calendars.ReadWrite', expires_in: 3_599, ext_expires_in: 3_599, access_token: access };
    if (offline && this.grantRefresh) {
      const refresh = `refresh-${(this.#issued += 1)}`;
      this.refreshTokens.add(refresh);
      answer['refresh_token'] = refresh;
    }
    return answer;
  }

  // ─── Graph ──────────────────────────────────────────────────────────────────

  #graph(url: URL, method: string, body: string, prefer: string | undefined): Response {
    const path = url.pathname.slice(new URL(FAKE_ENDPOINTS.graph).pathname.length);
    if (path === '/me/calendars' && method === 'GET') { return this.#page(url, this.calendars, 10); }
    if (path === '/me/calendar/getSchedule' && method === 'POST') { return this.#schedule(body); }
    if (path === '/me/findMeetingTimes' && method === 'POST') { return this.#meetingTimes(body); }
    const delta = /^\/me\/(?:calendar|calendars\/([^/]+))\/calendarView\/delta$/.exec(path);
    if (delta !== null && method === 'GET') { return this.#delta(url, delta[1] === undefined ? MAIN : decodeURIComponent(delta[1]), prefer); }
    const action = /^(\/me\/(?:calendar|calendars\/[^/]+)\/events\/[^/]+)\/(instances|cancel|accept|decline|tentativelyAccept)$/.exec(path);
    if (action !== null) { return this.#action(url, action[1] ?? '', action[2] ?? '', method, body, prefer); }
    const match = /^\/me\/(?:calendar|calendars\/([^/]+))\/(calendarView|events)(?:\/([^/]+))?$/.exec(path);
    if (match === null) { return graphError(400, 'BadRequest', `Resource not found for the segment '${path}'.`); }
    const calendarId = match[1] === undefined ? MAIN : decodeURIComponent(match[1]);
    const calendar = this.calendars.find((entry) => entry.id === calendarId);
    if (calendar === undefined) { return graphError(404, 'ErrorItemNotFound', 'The specified object was not found in the store.'); }
    const zoneAsked = /outlook\.timezone="([^"]+)"/.exec(prefer ?? '')?.[1];
    const zone = zoneAsked !== undefined && knownZone(zoneAsked) ? zoneAsked : 'UTC';
    const text = /outlook\.body-content-type="text"/.test(prefer ?? '');
    const select = url.searchParams.get('$select')?.split(',');
    const show = (event: Resolved) => this.#render(event, zone, text, select);
    const id = match[3] === undefined ? undefined : decodeURIComponent(match[3]);

    if (match[2] === 'calendarView') {
      if (method !== 'GET' || id !== undefined) { return graphError(405, 'ErrorInvalidRequest', 'The OData request is not supported.'); }
      const from = Date.parse(url.searchParams.get('startDateTime') ?? '');
      const to = Date.parse(url.searchParams.get('endDateTime') ?? '');
      if (Number.isNaN(from) || Number.isNaN(to)) { return graphError(400, 'ErrorInvalidParameter', 'This request requires a time window specified by the query string parameters StartDateTime and EndDateTime.'); }
      const inView = this.#view(calendarId, from, to, zone);
      return this.#page(url, inView.map(show), 10);
    }
    if (id === undefined) {
      if (method !== 'POST') { return graphError(405, 'ErrorInvalidRequest', 'The OData request is not supported.'); }
      if (!calendar.canEdit) { return graphError(403, 'ErrorAccessDenied', 'Access is denied. Check credentials and try again.'); }
      const write = this.#write(body);
      if (typeof write === 'string') { return graphError(400, 'ErrorInvalidRequest', write); }
      const fields = { subject: '', body: { contentType: 'html' as const, content: '' }, location: '', attendees: [], isAllDay: false, answer: 'organizer', ...write };
      if (fields.start === undefined || fields.end === undefined) { return graphError(400, 'ErrorInvalidRequest', 'Your request can\'t be completed. The start and end times are required.'); }
      const problem = this.#timesProblem({ ...fields, start: fields.start, end: fields.end });
      if (problem !== undefined) { return graphError(400, 'ErrorInvalidRequest', problem); }
      const { recurrence, ...rest } = fields;
      const stored: Stored = { ...rest, start: fields.start, end: fields.end, id: this.#newId(), calendar: calendarId, organizer: FAKE_OWNER, isCancelled: false, exceptions: new Map(), cancelled: new Set(), ...(recurrence === undefined || recurrence === null ? {} : { recurrence }) };
      this.events.push(stored);
      return Response.json(show(this.#single(stored)), { status: 201 });
    }

    const found = this.#find(calendarId, id);
    if (found === undefined) { return graphError(404, 'ErrorItemNotFound', 'The specified object was not found in the store.'); }
    if (method === 'GET') { return Response.json(show(found.resolved)); }
    if (!calendar.canEdit) { return graphError(403, 'ErrorAccessDenied', 'Access is denied. Check credentials and try again.'); }
    if (method === 'DELETE') {
      if (found.date === undefined) { this.events.splice(this.events.indexOf(found.stored), 1); } else { found.stored.cancelled.add(found.date); }
      return new Response(null, { status: 204 });
    }
    if (method === 'PATCH') {
      const write = this.#write(body);
      if (typeof write === 'string') { return graphError(400, 'ErrorInvalidRequest', write); }
      const merged = { ...found.resolved, ...write };
      const problem = this.#timesProblem(merged);
      if (problem !== undefined) { return graphError(400, 'ErrorInvalidRequest', problem); }
      if (found.date === undefined) {
        const { recurrence, ...rest } = write;
        Object.assign(found.stored, rest);
        if (recurrence !== undefined) { if (recurrence === null) { delete found.stored.recurrence; } else { found.stored.recurrence = recurrence; } }
        // moving a whole series puts every occurrence back on the pattern
        if (write.start !== undefined || write.end !== undefined) { found.stored.exceptions.clear(); }
      } else {
        found.stored.exceptions.set(found.date, { ...found.stored.exceptions.get(found.date), ...write });
      }
      const again = this.#find(calendarId, id);
      return again === undefined ? graphError(404, 'ErrorItemNotFound', 'The specified object was not found in the store.') : Response.json(show(again.resolved));
    }
    return graphError(405, 'ErrorInvalidRequest', 'The OData request is not supported.');
  }

  /** A write's fields, or what is wrong with it. */
  #write(body: string): (Partial<Fields> & { recurrence?: Recurrence | null }) | string {
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { return 'Cannot read the request body.'; }
    const write = EventWrite.safeParse(parsed);
    if (!write.success) { return `Invalid event: ${write.error.issues.map((issue) => issue.path.join('.')).join(', ')}`; }
    const { subject, body: content, start, end, isAllDay, location, attendees, recurrence } = write.data;
    return {
      ...(subject === undefined ? {} : { subject }),
      ...(content === undefined ? {} : { body: content }),
      ...(start === undefined ? {} : { start }),
      ...(end === undefined ? {} : { end }),
      ...(isAllDay === undefined ? {} : { isAllDay }),
      ...(location === undefined ? {} : { location: location.displayName }),
      ...(attendees === undefined ? {} : { attendees: attendees.map((attendee) => ({ emailAddress: attendee.emailAddress, type: attendee.type })) }),
      ...(recurrence === undefined ? {} : { recurrence }),
    };
  }

  /** What is wrong with an event's times, as Graph says it. */
  #timesProblem(event: Pick<Fields, 'start' | 'end' | 'isAllDay'>): string | undefined {
    for (const time of [event.start, event.end]) {
      if (!knownZone(time.timeZone)) { return `A valid TimeZone value must be specified. The following TimeZone value is not supported: '${time.timeZone}'.`; }
    }
    const start = instantOfWall(event.start.dateTime, event.start.timeZone);
    const end = instantOfWall(event.end.dateTime, event.end.timeZone);
    if (start === undefined || end === undefined) { return 'Cannot convert the literal to the expected type \'Edm.DateTimeOffset\'.'; }
    if (event.isAllDay && (!event.start.dateTime.slice(11).startsWith('00:00:00') || !event.end.dateTime.slice(11).startsWith('00:00:00'))) {
      return 'Your request can\'t be completed. If the event is an all-day event, start and end times must be set to midnight and the time zones of the start and end must be the same.';
    }
    if (end < start) { return 'Your request can\'t be completed. The end time must be after the start time.'; }
    return undefined;
  }

  #newId(): string {
    return `AAMkEvt${String((this.#ids += 1)).padStart(4, '0')}=`;
  }

  /** A stored single event or series as itself. */
  #single(stored: Stored): Resolved {
    const { exceptions: _exceptions, cancelled: _cancelled, ...rest } = stored;
    return { ...rest, type: stored.recurrence === undefined ? 'singleInstance' : 'seriesMaster' };
  }

  /** One occurrence of a series on a date, with its changes. */
  #occurrence(stored: Stored, date: string): Resolved {
    const base = this.#single(stored);
    const zone = stored.start.timeZone;
    let start: Time;
    let end: Time;
    if (stored.isAllDay) {
      const days = daysBetween(stored.start.dateTime.slice(0, 10), stored.end.dateTime.slice(0, 10));
      start = { dateTime: `${date}T00:00:00`, timeZone: zone };
      end = { dateTime: `${addDays(date, days)}T00:00:00`, timeZone: stored.end.timeZone };
    } else {
      const length = (instantOfWall(stored.end.dateTime, stored.end.timeZone) ?? 0) - (instantOfWall(stored.start.dateTime, zone) ?? 0);
      const at = instantOfWall(`${date}T${stored.start.dateTime.slice(11, 19)}`, zone) ?? 0;
      start = { dateTime: wallAt(at, zone), timeZone: zone };
      end = { dateTime: wallAt(at + length, zone), timeZone: zone };
    }
    const changes = stored.exceptions.get(date);
    const { recurrence: _recurrence, ...occurrence } = { ...base, start, end, ...changes };
    return { ...occurrence, id: `${stored.id}_${date.replace(/-/g, '')}`, type: changes === undefined ? 'occurrence' : 'exception', seriesMasterId: stored.id };
  }

  /** The dates a series happens on (deleted ones left out), up to a bound. */
  *#dates(stored: Stored, until: string): Generator<string> {
    const rule = ruleOfGraph(stored.recurrence);
    if (rule === undefined || stored.recurrence === undefined) { return; }
    for (const date of ruleDates(rule, stored.recurrence.range.startDate, until)) {
      if (!stored.cancelled.has(date)) { yield date; }
    }
  }

  /** When an event starts and ends, as instants (an all-day one at midnight in the zone it is read in). */
  #span(event: Resolved, zone: string): { start: number; end: number } {
    if (event.isAllDay) {
      return { start: instantOfWall(`${event.start.dateTime.slice(0, 10)}T00:00:00`, zone) ?? 0, end: instantOfWall(`${event.end.dateTime.slice(0, 10)}T00:00:00`, zone) ?? 0 };
    }
    return { start: instantOfWall(event.start.dateTime, event.start.timeZone) ?? 0, end: instantOfWall(event.end.dateTime, event.end.timeZone) ?? 0 };
  }

  /** The calendar's view of a range: single events and occurrences that overlap it, earliest first. */
  #view(calendar: string, from: number, to: number, zone: string): Resolved[] {
    const until = new Date(to + 2 * 86_400_000).toISOString().slice(0, 10);
    const all = this.events.filter((event) => event.calendar === calendar).flatMap((stored) => (stored.recurrence === undefined ? [this.#single(stored)] : [...this.#dates(stored, until)].map((date) => this.#occurrence(stored, date))));
    return all
      .map((event) => ({ event, span: this.#span(event, zone) }))
      .filter(({ span }) => span.start < to && span.end > from)
      .sort((a, b) => a.span.start - b.span.start)
      .map(({ event }) => event);
  }

  /** An event in a calendar by id: a single event, a series, or an occurrence (`<series>_<yyyymmdd>`). */
  #find(calendar: string, id: string): { stored: Stored; resolved: Resolved; date?: string } | undefined {
    const direct = this.events.find((event) => event.calendar === calendar && event.id === id);
    if (direct !== undefined) { return { stored: direct, resolved: this.#single(direct) }; }
    const occurrence = /^(.+)_(\d{4})(\d{2})(\d{2})$/.exec(id);
    if (occurrence === null) { return undefined; }
    const stored = this.events.find((event) => event.calendar === calendar && event.id === occurrence[1] && event.recurrence !== undefined);
    const date = `${occurrence[2] ?? ''}-${occurrence[3] ?? ''}-${occurrence[4] ?? ''}`;
    if (stored === undefined || ![...this.#dates(stored, date)].includes(date)) { return undefined; }
    return { stored, resolved: this.#occurrence(stored, date), date };
  }

  /** An event as Graph's JSON, its times as wall clocks in `zone`, its body as text or HTML, cut to `$select`. */
  #render(event: Resolved, zone: string, text: boolean, select: string[] | undefined): Record<string, unknown> {
    const span = this.#span(event, zone);
    const time = (at: number, original: Time): Time => (event.isAllDay ? { dateTime: `${original.dateTime.slice(0, 10)}T00:00:00.0000000`, timeZone: zone } : { dateTime: `${wallAt(at, zone)}.0000000`, timeZone: zone });
    const plain = event.body.contentType === 'html' ? event.body.content.replace(/<[^>]*>/g, '').trim() : event.body.content;
    const full: Record<string, unknown> = {
      id: event.id,
      subject: event.subject,
      body: text ? { contentType: 'text', content: plain } : { contentType: 'html', content: event.body.contentType === 'html' ? event.body.content : `<html><body>${plain}</body></html>` },
      bodyPreview: plain.slice(0, 255),
      start: time(span.start, event.start),
      end: time(span.end, event.end),
      isAllDay: event.isAllDay,
      isCancelled: event.isCancelled,
      location: { displayName: event.location },
      attendees: event.attendees.map((attendee) => ({ type: attendee.type, status: { response: attendee.emailAddress.address === FAKE_OWNER.address ? event.answer : 'none' }, emailAddress: { name: attendee.emailAddress.name ?? attendee.emailAddress.address, address: attendee.emailAddress.address } })),
      isOrganizer: event.organizer.address === FAKE_OWNER.address,
      responseStatus: { response: event.organizer.address === FAKE_OWNER.address ? 'organizer' : event.answer },
      organizer: { emailAddress: { name: event.organizer.name ?? event.organizer.address, address: event.organizer.address } },
      webLink: `https://outlook.office365.com/owa/?itemid=${encodeURIComponent(event.id)}&exvsurl=1&path=/calendar/item`,
      type: event.type,
      seriesMasterId: event.seriesMasterId ?? null,
      ...(event.recurrence === undefined ? {} : { recurrence: event.recurrence }),
    };
    return select === undefined ? full : Object.fromEntries(Object.entries(full).filter(([key]) => key === 'id' || select.includes(key)));
  }

  /** An event's `/instances`, `/cancel` or answer. */
  #action(url: URL, eventPath: string, action: string, method: string, body: string, prefer: string | undefined): Response {
    const match = /^\/me\/(?:calendar|calendars\/([^/]+))\/events\/([^/]+)$/.exec(eventPath);
    const calendarId = match?.[1] === undefined ? MAIN : decodeURIComponent(match[1]);
    const found = this.#find(calendarId, decodeURIComponent(match?.[2] ?? ''));
    if (found === undefined) { return graphError(404, 'ErrorItemNotFound', 'The specified object was not found in the store.'); }
    if (action === 'instances') {
      if (method !== 'GET' || found.stored.recurrence === undefined || found.date !== undefined) { return graphError(400, 'ErrorInvalidRequest', 'The instances of a series master only.'); }
      const zoneAsked = /outlook\.timezone="([^"]+)"/.exec(prefer ?? '')?.[1];
      const zone = zoneAsked !== undefined && knownZone(zoneAsked) ? zoneAsked : 'UTC';
      const from = Date.parse(url.searchParams.get('startDateTime') ?? '');
      const to = Date.parse(url.searchParams.get('endDateTime') ?? '');
      const occurrences = this.#view(calendarId, from, to, zone).filter((event) => event.seriesMasterId === found.stored.id);
      return this.#page(url, occurrences.map((event) => this.#render(event, zone, true, undefined)), 100);
    }
    if (method !== 'POST') { return graphError(405, 'ErrorInvalidRequest', 'The OData request is not supported.'); }
    const read = z.object({ comment: z.string().optional(), sendResponse: z.boolean().optional() }).safeParse(body === '' ? {} : JSON.parse(body));
    if (!read.success) { return graphError(400, 'ErrorInvalidRequest', 'Invalid body.'); }
    const mine = found.stored.organizer.address === FAKE_OWNER.address;
    if (action === 'cancel') {
      if (!mine) { return graphError(400, 'ErrorAccessDenied', 'Your request can\'t be completed. You need to be an organizer to cancel a meeting.'); }
      this.cancellations.push({ id: found.resolved.id, comment: read.data.comment });
      if (found.date === undefined) { this.events.splice(this.events.indexOf(found.stored), 1); } else { found.stored.cancelled.add(found.date); }
      return new Response(null, { status: 202 });
    }
    if (mine) { return graphError(400, 'ErrorInvalidRequest', 'Your request can\'t be completed. You can\'t respond to this meeting because you\'re the meeting organizer.'); }
    const answer = action === 'accept' ? 'accepted' : action === 'decline' ? 'declined' : 'tentativelyAccepted';
    this.answers.push({ id: found.resolved.id, action, comment: read.data.comment, sendResponse: read.data.sendResponse ?? true });
    if (found.date === undefined) { found.stored.answer = answer; } else { found.stored.exceptions.set(found.date, { ...found.stored.exceptions.get(found.date), answer }); }
    return new Response(null, { status: 202 });
  }

  /** Busy spans of someone, as instants: the person's own events, or `people`; undefined for one that can't be seen. */
  #busyOf(address: string, from: number, to: number): Array<{ start: number; end: number }> | undefined {
    if (address.toLowerCase() === FAKE_OWNER.address) {
      return this.#view(MAIN, from, to, 'UTC').map((event) => this.#span(event, 'UTC')).filter((span) => span.end > from && span.start < to);
    }
    return this.people.get(address.toLowerCase())?.filter((span) => span.end > from && span.start < to);
  }

  /** `getSchedule`: each person's busy items in the window, or an error for one that can't be seen. */
  #schedule(body: string): Response {
    const read = z.object({ schedules: z.array(z.string()), startTime: z.object({ dateTime: z.string(), timeZone: z.string() }), endTime: z.object({ dateTime: z.string(), timeZone: z.string() }) }).safeParse(JSON.parse(body));
    if (!read.success) { return graphError(400, 'ErrorInvalidRequest', 'Invalid getSchedule body.'); }
    const zone = read.data.startTime.timeZone;
    const from = instantOfWall(read.data.startTime.dateTime, zone) ?? 0;
    const to = instantOfWall(read.data.endTime.dateTime, read.data.endTime.timeZone) ?? 0;
    return Response.json({ value: read.data.schedules.map((scheduleId) => {
      const busy = this.#busyOf(scheduleId, from, to);
      if (busy === undefined) { return { scheduleId, error: { message: 'The specified user could not be found.', responseCode: 'ErrorMailRecipientNotFound' } }; }
      return { scheduleId, scheduleItems: busy.map((span) => ({ status: 'busy', start: { dateTime: `${wallAt(span.start, zone)}.0000000`, timeZone: zone }, end: { dateTime: `${wallAt(span.end, zone)}.0000000`, timeZone: zone } })) };
    }) });
  }

  /** `findMeetingTimes`: slots of the duration in the time slots, everyone free first (the kit ranks them). */
  #meetingTimes(body: string): Response {
    const Time = z.object({ dateTime: z.string(), timeZone: z.string() });
    const read = z.object({
      attendees: z.array(z.object({ emailAddress: z.object({ address: z.string() }) })),
      timeConstraint: z.object({ timeSlots: z.array(z.object({ start: Time, end: Time })) }),
      meetingDuration: z.string(), maxCandidates: z.number().optional(),
    }).safeParse(JSON.parse(body));
    if (!read.success) { return graphError(400, 'ErrorInvalidRequest', 'Invalid findMeetingTimes body.'); }
    const minutes = Number(/^PT(\d+)M$/.exec(read.data.meetingDuration)?.[1] ?? '30');
    const windows = read.data.timeConstraint.timeSlots.map((slot) => ({ start: instantOfWall(slot.start.dateTime, slot.start.timeZone) ?? 0, end: instantOfWall(slot.end.dateTime, slot.end.timeZone) ?? 0 }));
    const zone = read.data.timeConstraint.timeSlots[0]?.start.timeZone ?? 'UTC';
    const from = Math.min(...windows.map((w) => w.start));
    const to = Math.max(...windows.map((w) => w.end));
    const people = new Map<string, Array<{ start: number; end: number }>>([[FAKE_OWNER.address, this.#busyOf(FAKE_OWNER.address, from, to) ?? []]]);
    const unseen = new Set<string>();
    for (const attendee of read.data.attendees) {
      const busy = this.#busyOf(attendee.emailAddress.address, from, to);
      if (busy === undefined) { unseen.add(attendee.emailAddress.address); } else { people.set(attendee.emailAddress.address, busy); }
    }
    // Graph never suggests a time the organizer is busy
    const slots = suggestTimes(windows, people, minutes, read.data.maxCandidates ?? 5).filter((slot) => !slot.busy.includes(FAKE_OWNER.address));
    return Response.json({
      emptySuggestionsReason: slots.length === 0 ? 'OrganizerUnavailable' : '',
      meetingTimeSuggestions: slots.map((slot) => ({
        confidence: slot.busy.length === 0 ? 100 : 50,
        meetingTimeSlot: { start: { dateTime: `${wallAt(slot.start, zone)}.0000000`, timeZone: zone }, end: { dateTime: `${wallAt(slot.end, zone)}.0000000`, timeZone: zone } },
        attendeeAvailability: read.data.attendees.map((attendee) => ({
          attendee: { type: 'required', emailAddress: { address: attendee.emailAddress.address } },
          availability: unseen.has(attendee.emailAddress.address) ? 'unknown' : slot.busy.includes(attendee.emailAddress.address) ? 'busy' : 'free',
        })),
      })),
    });
  }

  /** A page of a collection by `$top` and `$skip`, with the next page's link while there is more. */
  /**
   * A calendar's `calendarView/delta`: a window's occurrences 2 a page (`$skiptoken`), the last page with a delta link
   * whose token keeps a snapshot of the window; with `$deltatoken`, what changed since (changed or new, `@removed` for
   * what is gone). `expireDeltas` forgets every token (410).
   */
  #delta(url: URL, calendarId: string, prefer: string | undefined): Response {
    const zoneAsked = /outlook\.timezone="([^"]+)"/.exec(prefer ?? '')?.[1];
    const zone = zoneAsked !== undefined && knownZone(zoneAsked) ? zoneAsked : 'UTC';
    const text = /outlook\.body-content-type="text"/.test(prefer ?? '');
    const token = url.searchParams.get('$deltatoken');
    const kept = token === null ? undefined : this.#deltaTokens.get(token);
    if (token !== null && kept === undefined) { return graphError(410, 'SyncStateNotFound', 'The sync state generation is not found.'); }
    const from = kept?.from ?? Date.parse(url.searchParams.get('startDateTime') ?? '');
    const to = kept?.to ?? Date.parse(url.searchParams.get('endDateTime') ?? '');
    const now = this.#view(calendarId, from, to, zone).map((event) => this.#render(event, zone, text, undefined));
    const idOf = (event: Record<string, unknown>): string => String(event['id']);
    const all: unknown[] = kept === undefined ? now : [
      ...now.filter((event) => kept.events.get(idOf(event)) !== JSON.stringify(event)),
      ...[...kept.events.keys()].filter((id) => !now.some((event) => idOf(event) === id)).map((id) => ({ id, '@removed': { reason: 'deleted' } })),
    ];
    const skip = Number(url.searchParams.get('$skiptoken') ?? '0');
    const value = all.slice(skip, skip + 2);
    const base = `${FAKE_ENDPOINTS.graph}/me/calendars/${encodeURIComponent(calendarId)}/calendarView/delta`;
    if (skip + 2 < all.length) {
      const next = new URL(url.href);
      next.searchParams.set('$skiptoken', String(skip + 2));
      return Response.json({ value, '@odata.nextLink': next.href });
    }
    this.#deltaCount += 1;
    const made = `d${String(this.#deltaCount)}`;
    this.#deltaTokens.set(made, { from, to, events: new Map(now.map((event) => [idOf(event), JSON.stringify(event)])) });
    return Response.json({ value, '@odata.deltaLink': `${base}?$deltatoken=${made}` });
  }

  /** Forget every delta token, as Microsoft does after a while. */
  expireDeltas(): void {
    this.#deltaTokens.clear();
  }

  #page(url: URL, items: readonly unknown[], fallback: number): Response {
    const top = Math.min(Number(url.searchParams.get('$top') ?? fallback) || fallback, this.maxPageSize);
    const skip = Number(url.searchParams.get('$skip') ?? 0) || 0;
    const value = items.slice(skip, skip + top);
    const answer: Record<string, unknown> = { '@odata.context': `${FAKE_ENDPOINTS.graph}/$metadata`, value };
    if (skip + top < items.length) {
      const next = new URL(url.href);
      next.searchParams.set('$top', String(top));
      next.searchParams.set('$skip', String(skip + top));
      answer['@odata.nextLink'] = next.href;
    }
    return Response.json(answer);
  }
}
