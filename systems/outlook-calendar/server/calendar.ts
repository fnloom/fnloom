/**
 * A person's Outlook calendar for one run: their connection's tokens (refreshed when they are about to run out or
 * Microsoft refuses them, each refresh handed back to the hub: Microsoft sends a new refresh token every time), their
 * settings, and the conversions between Graph's events (wall clocks plus a zone) and this system's `Event` values and
 * the fns' args (ISO times with offsets, or dates for all day).
 */
import { Json, ProviderToken, type ActorId, type ConnectionUpdate, type RunConnection } from '@fnloom/core';
import { parseValue } from '@fnloom/sdk';
import { z } from 'zod';
import { ConnectionSettings, type ConnectionSettingsValue, type EventValue } from '../shared/index.ts';
import { GraphProblem, PRIMARY, type EventWrite, type GraphApi, type GraphEvent, type GraphTime, type OAuthClient, type TokenAnswer } from './graph.ts';
import { DATE, HAS_OFFSET, addDays, instantOfWall, isoIn, knownZone, plainWall, wallAt } from './zones.ts';

/** What the hub keeps as a connection's credentials. */
export const Credentials = z.object({ accessToken: z.string().min(1), refreshToken: z.string().min(1), expiresAt: z.number() });
export type Credentials = z.infer<typeof Credentials>;

/** New credentials from a token answer; a refresh keeps the refresh token it had when Microsoft sends none. */
export function credentialsOf(tokens: TokenAnswer, now: number, refreshToken: string): Credentials {
  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? refreshToken, expiresAt: now + tokens.expires_in * 1_000 };
}

/** A person's settings, with defaults for anything missing or unreadable. */
export function settingsOf(settings: Json): ConnectionSettingsValue {
  try {
    return parseValue(ConnectionSettings, settings);
  } catch {
    return {};
  }
}

/** An event's start or end from the args: a date (all day), or a wall clock in the person's zone. */
export type When = { readonly date: string } | { readonly dateTime: string; readonly timeZone: string };

/**
 * A start or end from a fn's text: a date for all day; a date-time with an offset as the wall clock it is in the
 * person's zone; one without an offset as the person's own wall clock. Undefined when it is neither.
 */
export function timeOf(text: string, timeZone: string): When | undefined {
  if (DATE.test(text)) { return Number.isNaN(Date.parse(text)) ? undefined : { date: text }; }
  if (HAS_OFFSET.test(text)) {
    const ms = Date.parse(text);
    return Number.isNaN(ms) ? undefined : { dateTime: wallAt(ms, timeZone), timeZone };
  }
  const wall = plainWall(text);
  return wall === undefined ? undefined : { dateTime: wall, timeZone };
}

/** The end of an event given only its start: the next day for all day, an hour later otherwise. */
export function endAfter(start: When): When {
  if ('date' in start) { return { date: addDays(start.date, 1) }; }
  const at = instantOfWall(start.dateTime, start.timeZone) ?? Date.parse(`${start.dateTime}Z`);
  return { dateTime: wallAt(at + 3_600_000, start.timeZone), timeZone: start.timeZone };
}

/** A start or end as Graph takes it: an all-day one at midnight in the person's zone. */
export function graphTime(when: When, timeZone: string): { dateTime: string; timeZone: string } {
  return 'date' in when ? { dateTime: `${when.date}T00:00:00`, timeZone } : { dateTime: when.dateTime, timeZone: when.timeZone };
}

/** A start and end as Graph's write: both, with whether it is all day. */
export function timesOf(start: When, end: When, timeZone: string): Pick<EventWrite, 'start' | 'end' | 'isAllDay'> {
  return { start: graphTime(start, timeZone), end: graphTime(end, timeZone), isAllDay: 'date' in start };
}

/** Graph's time as ISO with its offset, read in the zone Graph names (else the one asked for); its text when unreadable. */
export function isoOf(time: GraphTime | null | undefined, asked: string): string {
  if (time === null || time === undefined) { return ''; }
  const zone = time.timeZone !== null && time.timeZone !== undefined && knownZone(time.timeZone) ? time.timeZone : asked;
  const at = instantOfWall(time.dateTime, zone);
  return at === undefined ? time.dateTime : isoIn(at, zone);
}

/** Text with something in it, else undefined. */
const filled = (text: string | null | undefined): string | undefined => {
  const trimmed = text?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
};

/** An event's description: its body when Graph gave it as text, else its preview. */
function descriptionOf(event: GraphEvent): string | undefined {
  return event.body?.contentType?.toLowerCase() === 'text' ? filled(event.body.content) ?? filled(event.bodyPreview) : filled(event.bodyPreview);
}

/** Graph's event as this system's `Event`, its times in `timeZone` (the zone asked for). */
export function eventOf(event: GraphEvent, calendar: string, timeZone: string): EventValue {
  const allDay = event.isAllDay === true;
  // an all-day event is a run of whole days: its dates, whatever zone it is read in
  const dateOf = (time: GraphTime | null | undefined): string => time?.dateTime.slice(0, 10) ?? '';
  const description = descriptionOf(event);
  const location = filled(event.location?.displayName);
  const organizer = filled(event.organizer?.emailAddress?.address);
  const seriesId = event.type === 'seriesMaster' ? event.id : filled(event.seriesMasterId);
  return {
    id: event.id,
    calendar,
    title: filled(event.subject) ?? '(no title)',
    start: allDay ? dateOf(event.start) : isoOf(event.start, timeZone),
    end: allDay ? dateOf(event.end) : isoOf(event.end, timeZone),
    allDay,
    attendees: (event.attendees ?? []).flatMap((attendee) => { const address = filled(attendee.emailAddress?.address); return address === undefined ? [] : [address]; }),
    ...(location === undefined ? {} : { location }),
    ...(description === undefined ? {} : { description }),
    ...(organizer === undefined ? {} : { organizer }),
    ...(event.webLink === null || event.webLink === undefined ? {} : { link: event.webLink }),
    status: event.isCancelled === true ? 'cancelled' : 'confirmed',
    ...(seriesId === undefined ? {} : { seriesId }),
  };
}

/** Whether an event has every word of a search (in its title, description, location, attendees or organizer). */
export function matches(query: string): (event: GraphEvent) => boolean {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== '');
  return (event) => {
    const people = [...(event.attendees ?? []).map((attendee) => attendee.emailAddress), event.organizer?.emailAddress]
      .flatMap((person) => [person?.name ?? '', person?.address ?? '']);
    const text = [event.subject, event.body?.content, event.bodyPreview, event.location?.displayName, ...people].filter((part) => typeof part === 'string').join('\n').toLowerCase();
    return words.every((word) => text.includes(word));
  };
}

/** The fields of an event write that the args give. */
export function writeOf(args: { title?: string | undefined; description?: string | undefined; location?: string | undefined; attendees?: string[] | undefined }): EventWrite {
  return {
    ...(args.title === undefined ? {} : { subject: args.title }),
    ...(args.description === undefined ? {} : { body: { contentType: 'text', content: args.description } }),
    ...(args.location === undefined ? {} : { location: { displayName: args.location } }),
    ...(args.attendees === undefined ? {} : { attendees: args.attendees.map((address) => ({ emailAddress: { address }, type: 'required' as const })) }),
  };
}

/** What a calendar session is built from. */
export interface CalendarSessionDeps {
  readonly api: GraphApi;
  /** The admin's own Entra app, for connections made before the hub signed people in itself; absent: none. */
  readonly client: OAuthClient | undefined;
  readonly connection: RunConnection;
  /** The person the run is for: anyone but the connection's owner reaches only the calendars the owner chose. */
  readonly caller: ActorId;
  readonly now: () => number;
  /** Refresh this long before the access token runs out. */
  readonly skew: number;
  /** Hand refreshed credentials (or that the connection expired) to the hub. */
  readonly update: (update: ConnectionUpdate) => Promise<void>;
}

/** One person's Outlook calendar for one run. */
export class CalendarSession {
  readonly settings: ConnectionSettingsValue;
  readonly #deps: CalendarSessionDeps;
  #credentials: Credentials | { readonly accessToken: string; readonly expiresAt?: number | undefined; readonly refreshToken?: undefined };

  /**
   * Throws `GraphProblem` (`expired`) when the connection's credentials are neither a fresh token from the hub (a
   * sign-in the hub made: `ProviderToken`, refreshed by the hub) nor this system's own (an older connection).
   */
  constructor(deps: CalendarSessionDeps) {
    this.#deps = deps;
    const token = ProviderToken.safeParse(deps.connection.credentials);
    const credentials = Credentials.safeParse(deps.connection.credentials);
    if (token.success && token.data.provider === 'microsoft') {
      this.#credentials = { accessToken: token.data.token, expiresAt: token.data.expiresAt };
    } else if (credentials.success) {
      this.#credentials = credentials.data;
    } else {
      throw new GraphProblem('expired', 'This connection has no usable tokens; connect your Outlook calendar again.');
    }
    this.settings = settingsOf(deps.connection.settings);
  }

  /** The calendars to read: the one asked for, else the owner's chosen ones, else their main one. Throws `forbidden` for one the caller may not reach. */
  calendarsFor(asked: string | undefined): string[] {
    if (asked !== undefined) { return [this.#reachable(asked)]; }
    return this.#chosen();
  }

  /** The calendar an event is in or goes to: the one asked for, else the owner's default. Throws `forbidden` for one the caller may not reach. */
  calendarFor(asked: string | undefined): string {
    return this.#reachable(asked ?? this.#default());
  }

  #chosen(): string[] {
    const chosen = this.settings.calendars ?? [];
    return chosen.length > 0 ? chosen : [PRIMARY];
  }

  #default(): string {
    return this.settings.defaultCalendar ?? PRIMARY;
  }

  /**
   * A calendar the caller may reach: the owner reaches any their token does; someone the connection is shared with
   * reaches only the calendars the owner chose on the Outlook Calendar page and their default one.
   */
  #reachable(calendar: string): string {
    if (this.#deps.caller === this.#deps.connection.owner || calendar === this.#default() || this.#chosen().includes(calendar)) { return calendar; }
    throw new GraphProblem('forbidden', `The calendar ${calendar} isn't one its owner shares; use one of: ${[...new Set([...this.#chosen(), this.#default()])].join(', ')}.`);
  }

  /** Run a Graph call with a fresh token; a refused token is refreshed once and the call tried again. */
  async call<T>(work: (accessToken: string) => Promise<T>): Promise<T> {
    const expiresAt = this.#credentials.expiresAt;
    if (expiresAt !== undefined && expiresAt - this.#deps.skew <= this.#deps.now()) { await this.#refresh(); }
    try {
      return await work(this.#credentials.accessToken);
    } catch (error) {
      if (!(error instanceof GraphProblem) || error.code !== 'unauthorized') { throw error; }
      await this.#refresh();
      return work(this.#credentials.accessToken);
    }
  }

  async #refresh(): Promise<void> {
    const { api, client, connection, now, update } = this.#deps;
    const refreshToken = this.#credentials.refreshToken;
    // a token the hub handed over is the hub's to refresh: it gave one valid for minutes, so a refusal means connect again
    if (refreshToken === undefined || client === undefined) { throw new GraphProblem('expired', 'Microsoft no longer accepts this connection; connect your Outlook calendar again.'); }
    try {
      this.#credentials = credentialsOf(await api.refresh(client, refreshToken), now(), refreshToken);
    } catch (error) {
      if (error instanceof GraphProblem && error.code === 'expired') { await update({ connection: connection.id, update: { expired: error.message } }); }
      throw error;
    }
    await update({ connection: connection.id, update: { credentials: Json.parse(this.#credentials), expiresAt: this.#credentials.expiresAt } });
  }
}
