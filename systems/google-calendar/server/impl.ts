/**
 * The Google Calendar implementation: every fn acts as the person whose connection the run carries (the hub picks it:
 * the caller's own, else one shared with them, and leaves out fns the person switched off), and hands refreshed tokens
 * back with `ctx.updateConnection`. Every change asks first: its `preview` reads the event as the person (the hub
 * hands the preview the connection) and says, with the calendar kit's card, what changes and who Google will email.
 *
 * A change to a repeating event acts on the occurrences asked for: `this` (the occurrence's own id), `series` (the
 * series, its times moved by as much as the occurrence moves), or `following` (the series ends just before this
 * occurrence, and a new series, with the changes, starts at it). Its connect flow (`connect`) is what the hub's
 * connect page drives.
 */
import { changeProblem, cardFor, toldBy, type ChangeArgs, type ChangeFn, type ServiceTelling } from '@fnloom/calendar-kit/cards';
import { freeSpans, suggestTimes, workWindows, type Span, type Workday } from '@fnloom/calendar-kit/free';
import { RuleProblem, endBefore, formatRule, parseRule, restFrom, ruleLine, untilBefore } from '@fnloom/calendar-kit/rrule';
import { missingScopes, type Scope } from '@fnloom/calendar-kit/shapes';
import { instantOfWall, isoIn, knownZone, zoneOr } from '@fnloom/calendar-kit/zones';
import type { ActorId, ConnectionUpdate, FnError, PreviewAnswer, RunConnection } from '@fnloom/core';
import { accountWords, accountsOf, type Data, type EventEmits, type FnCtx, type FnTypes, type Outcome, type OwnOf, type PreviewCtx, type SystemImpl } from '@fnloom/sdk';
import { SyncEngine, syncFnImpls, syncKindImpl, syncLifecycle, type SyncClock, type SyncDb } from '@fnloom/sdk/server/sync';
import { calendarEmitter, startingScanner, type CalendarWho, type StartingScanner } from '@fnloom/calendar-kit/events';
import { CALENDAR_EXTRA_SCOPES, CALENDAR_SYNC_WORDS, googleCalendar, type CalendarConfigValue, type CalendarContract, type EventValue } from '../shared/index.ts';
import { CalendarSession, endAfter, eventOf, guestList, instantOf, responseOf, timeOf, writeOf } from './calendar.ts';
import type { CalendarSettings } from './env.ts';
import { CalendarConnector } from './connector.ts';
import { checkGoogleClient, machineSettings } from './config-checks.ts';
import { GoogleCalendarSync, type GoogleSyncClient } from './sync.ts';
import { GoogleProblem, type EventTime, type EventWrite, type GoogleApi, type GoogleEvent, type GoogleProblemCode, type OAuthClient, type SendUpdates } from './google.ts';

/** Everything the implementation is built from. */
export interface CalendarDeps {
  readonly settings: CalendarSettings;
  readonly api: GoogleApi;
  readonly now: () => number;
  /** What the config page's client check calls Google's token endpoint with; the real `fetch` by default. */
  readonly checkFetch?: typeof fetch;
  /** Calendar sync's timer: how often it looks for due syncs (ms; 0: never by itself, a test ticks it). */
  readonly syncTick?: number;
  /** The clock calendar sync reads (a test's fake one); `now` by default. */
  readonly syncClock?: SyncClock;
  /** How often the "starting soon" scan runs over synced events (ms; 0: never by itself, a test ticks it). Default a minute. */
  readonly startingTick?: number;
  /** Handed the "starting soon" scan once it is made (a test ticks it). */
  readonly onStartingScan?: (scan: Pick<StartingScanner<never>, 'tick'>) => void;
  /** Handed the sync engine once it is made (a test ticks its timer). */
  readonly onSyncEngine?: (engine: SyncEngine<GoogleSyncClient>) => void;
}

/** The admin's own OAuth client from the config, when both halves are set (older connections refresh with it). */
export function clientOf(config: CalendarConfigValue): OAuthClient | undefined {
  return config.clientId === undefined || config.clientSecret === undefined ? undefined : { clientId: config.clientId, clientSecret: config.clientSecret };
}

/** The saved client secret, when a config is saved (reading `ctx.config` throws before one is). */
function savedSecret(config: () => CalendarConfigValue): string | undefined {
  try { return config().clientSecret; } catch { return undefined; }
}

/** The error class each Google problem fails a run with. */
const PROBLEM_CLASS: Record<GoogleProblemCode, FnError['class']> = {
  unauthorized: 'fatal', expired: 'fatal', forbidden: 'caller', scope: 'caller', 'not-found': 'caller', invalid: 'caller', busy: 'retry', network: 'retry', garbled: 'retry',
};

/** How Google tells people, for the cards: it can always make a change quietly (`sendUpdates=none`). */
const TELLING: ServiceTelling = { name: 'Google', canStayQuiet: true };

/** A failure of a fn's own (not Google's), with its code. */
class Refused extends Error {
  override readonly name = 'Refused';
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** What the system's ctx holds of its own (its sync store and kind). */
type CalendarOwn = OwnOf<CalendarContract['defs'], SyncDb>;
type CalendarCtx<T extends FnTypes> = FnCtx<T, CalendarConfigValue, CalendarOwn>;

/** Whether Google tells the guests. */
const sendOf = (notify: boolean | undefined): SendUpdates => (notify === false ? 'none' : 'all');

/** When an event time is, as an instant (a date: its midnight in the zone). */
function instantOfTime(time: EventTime | undefined, zone: string): number {
  if (time?.date !== undefined) { return instantOfWall(`${time.date}T00:00:00`, zone) ?? Date.parse(time.date); }
  return Date.parse(time?.dateTime ?? '');
}

/** An event time moved by `delta` ms (a date by whole days). */
function shifted(time: EventTime | undefined, delta: number): EventTime | undefined {
  if (time === undefined || delta === 0) { return time; }
  if (time.date !== undefined) { return { date: new Date(Date.parse(`${time.date}T00:00:00Z`) + Math.round(delta / 86_400_000) * 86_400_000).toISOString().slice(0, 10) }; }
  return { dateTime: new Date(Date.parse(time.dateTime ?? '') + delta).toISOString(), ...(time.timeZone === undefined ? {} : { timeZone: time.timeZone }) };
}

/** The fields of an event that a new series copies from the old one. */
function copied(master: GoogleEvent): EventWrite {
  return {
    ...(master.summary === undefined ? {} : { summary: master.summary }),
    ...(master.description === undefined ? {} : { description: master.description }),
    ...(master.location === undefined ? {} : { location: master.location }),
    ...(master.attendees === undefined ? {} : { attendees: master.attendees.map(({ responseStatus: _r, self: _s, comment: _c, ...attendee }) => attendee) }),
    ...(master.reminders === undefined ? {} : { reminders: master.reminders }),
    ...(master.transparency === undefined ? {} : { transparency: master.transparency }),
  };
}

/** The account a run acts as, in words, for a result that says which it used (absent from an older hub). */
const accountOf = (connection: RunConnection | undefined): { account?: string } => (connection?.account === undefined ? {} : { account: accountWords(connection.account) });

/** Build the implementation. */
export function createCalendarImpl(deps: CalendarDeps): SystemImpl<CalendarContract['defs'], SyncDb> {
  const s = deps.settings;
  const api = deps.api;

  /** The person's calendar for a run's (or a preview's) connection, as `caller`. */
  const sessionFor = (config: CalendarConfigValue, connection: RunConnection, caller: ActorId, update: (update: ConnectionUpdate) => Promise<void>): CalendarSession =>
    new CalendarSession({ api, client: clientOf(config), connection, caller, now: deps.now, skew: s.CALENDAR_REFRESH_SKEW, update });

  /** The calendar kit's events, told by the fns (`via: hub`) and by sync (`via: sync`, after a calendar's first copy). */
  const told = calendarEmitter(googleCalendar.events, deps.now);

  /** Calendar sync: the person's calendars copied as their own Calendar event records (`sync.ts`, the SDK's engine). */
  const sync = new SyncEngine<GoogleSyncClient>({
    words: CALENDAR_SYNC_WORDS, type: googleCalendar.types.CalendarEvent, kind: googleCalendar.kinds.sync, source: new GoogleCalendarSync(),
    clock: deps.syncClock ?? { now: deps.now }, ...(deps.syncTick === undefined ? {} : { tick: deps.syncTick }),
    // each event new, changed or gone since the last pass is told as the kit's events
    onItem: (change, ctx) => told.synced(ctx, change),
  });
  deps.onSyncEngine?.(sync);
  const syncLife = syncLifecycle(sync);

  /** "Starting soon": a scan each minute over the synced events (`event.starting`). */
  const starting = startingScanner<EventEmits & { readonly data: Data }>(googleCalendar.events, async (ctx, from, to) => {
    const page = await ctx.data.find(googleCalendar.types.CalendarEvent, { query: { filters: [{ field: 'at', op: 'gte', value: from }, { field: 'at', op: 'lte', value: to }], limit: 200 } });
    return page.items.map((item) => ({ id: item.id, owner: item.owner, value: item.value }));
  }, deps.now);
  deps.onStartingScan?.(starting);

  /** Whose calendar a fn acts on: the run's person and the account it uses. */
  const who = (ctx: { readonly run: { readonly user: { readonly id: string } }; readonly connection: RunConnection | undefined }): CalendarWho => ({ person: ctx.run.user.id, account: ctx.connection?.account?.label ?? '' });
  const syncFns = syncFnImpls<GoogleSyncClient, CalendarConfigValue>(sync, {
    notConnected: 'Your Google Calendar isn\'t connected: connect it on the Calendar page first.',
    // a preview only reads: a token it refreshes isn't handed back
    open: ({ connection, config, caller, timeZone }) => ({ api, session: sessionFor(config, connection, caller, () => Promise.resolve()), ...(timeZone !== undefined && knownZone(timeZone) ? { timeZone } : {}) }),
    problem: (error) => (error instanceof GoogleProblem
      ? { class: PROBLEM_CLASS[error.code], message: error.message, code: error.code === 'expired' || error.code === 'unauthorized' ? 'reconnect' : error.code }
      : undefined),
  });

  /** Run fn code with the person's calendar, turning Google's problems into failures and a missing connection into one. */
  async function withCalendar<T extends FnTypes>(ctx: CalendarCtx<T>, work: (calendar: CalendarSession, zone: string) => Promise<Outcome<T>>): Promise<Outcome<T>> {
    const connection = ctx.connection;
    if (connection === undefined) { return ctx.fail('caller', 'Your Google Calendar isn\'t connected: connect it on the Calendar page first.', { code: 'not-connected' }); }
    try {
      const calendar = sessionFor(ctx.config, connection, ctx.run.user.id, (update) => ctx.updateConnection(update.update));
      return await work(calendar, zoneOr(ctx.run.time.timeZone));
    } catch (error) {
      if (error instanceof Refused) { return ctx.fail('caller', error.message, { code: error.code }); }
      if (error instanceof RuleProblem) { return ctx.invalid([{ path: 'recurrence', message: error.message }]); }
      if (!(error instanceof GoogleProblem)) { throw error; }
      ctx.log.warn('calendar.google.failed', { code: error.code });
      // the sign-in failed even after a refresh: the hub marks the connection and tells its person, once
      if (error.code === 'expired' || error.code === 'unauthorized') { await ctx.connectionProblem(error.message).catch(() => undefined); }
      const code = error.code === 'expired' || error.code === 'unauthorized' ? 'reconnect' : error.code === 'scope' ? 'needs-permission' : error.code;
      return ctx.fail(PROBLEM_CLASS[error.code], error.message, { code });
    }
  }

  /** Events from the calendars in a range, earliest first, cut to the limit; `keep` filters them here. */
  async function eventsIn(calendar: CalendarSession, calendars: string[], range: { from: string; to: string; q?: string | undefined }, limit: number, zone: string, keep?: (event: EventValue) => boolean): Promise<{ events: EventValue[]; more: boolean }> {
    // a filter applied here reads more from Google, so the limit still fills
    const asked = keep === undefined ? limit : 250;
    const pages = await Promise.all(calendars.map(async (id) => {
      // times in the person's zone, not each calendar's
      const page = await calendar.call((token) => api.events(token, id, { timeMin: range.from, timeMax: range.to, maxResults: asked, timeZone: zone, ...(range.q === undefined ? {} : { q: range.q }) }));
      return { more: page.more, events: page.items.map((event) => eventOf(event, id)).filter((event) => keep === undefined || keep(event)) };
    }));
    // an all-day event starts at the person's midnight, not UTC's
    const at = (event: EventValue): number => (event.allDay ? instantOfWall(`${event.start}T00:00:00`, zone) ?? 0 : Date.parse(event.start));
    const events = pages.flatMap((page) => page.events).sort((a, b) => at(a) - at(b));
    return { events: events.slice(0, limit), more: events.length > limit || pages.some((page) => page.more) };
  }

  /** A range from the args, with defaults around now; `bad` names the arg that isn't a time. */
  function rangeOf(args: { from?: string | undefined; to?: string | undefined }, back: number, ahead: number, zone: string): { from: string; to: string } | { bad: 'from' | 'to' } {
    const now = deps.now();
    const from = args.from === undefined ? new Date(now - back).toISOString() : instantOf(args.from, zone);
    if (from === undefined) { return { bad: 'from' }; }
    const to = args.to === undefined ? new Date(Date.parse(from) + ahead + back).toISOString() : instantOf(args.to, zone);
    return to === undefined ? { bad: 'to' } : { from, to };
  }

  /** The working day from the args. */
  const workdayOf = (args: { dayStart?: string | undefined; dayEnd?: string | undefined; weekends?: boolean | undefined }): Workday => ({ start: args.dayStart ?? '09:00', end: args.dayEnd ?? '17:00', weekends: args.weekends ?? false });

  /** The series an occurrence belongs to (itself, for a series or a single event). */
  const seriesOf = (event: GoogleEvent): string | undefined => event.recurringEventId ?? (event.recurrence === undefined ? undefined : event.id);

  /** How many occurrences of a series come before one starting at `start`. */
  async function doneBefore(calendar: CalendarSession, id: string, series: string, start: EventTime, zone: string): Promise<number> {
    const before = new Date(instantOfTime(start, zone)).toISOString();
    const page = await calendar.call((token) => api.instances(token, id, series, { timeMax: before, maxResults: 2_500 }));
    return page.items.length;
  }

  /**
   * Make a change to an event, for the occurrences `scope` names: `write` gives the change from the event it lands on
   * (the occurrence, or the series); `moved` is the occurrence's new start and end, if it moves. Gives the event as it
   * is now (the new series, for `following`).
   */
  async function change(calendar: CalendarSession, id: string, event: GoogleEvent, scope: Scope | undefined, write: (base: GoogleEvent) => EventWrite, moved: { start?: EventTime | undefined; end?: EventTime | undefined }, send: SendUpdates, zone: string): Promise<GoogleEvent> {
    const series = seriesOf(event);
    const times = { ...(moved.start === undefined ? {} : { start: moved.start }), ...(moved.end === undefined ? {} : { end: moved.end }) };
    // a single event, the series itself (whatever the scope), or only this occurrence: the change lands on it
    if (series === undefined || series === event.id || scope === undefined || scope === 'this') {
      return calendar.call((token) => api.patch(token, id, event.id, { ...write(event), ...times }, send));
    }
    const master = await calendar.call((token) => api.event(token, id, series));
    const occurrence = event.originalStartTime ?? event.start;
    const done = scope === 'following' ? await doneBefore(calendar, id, series, occurrence ?? {}, zone) : 0;
    if (scope === 'series' || done === 0) {
      // the whole series: a new start moves every occurrence by as much as this one moves; a new end sets their length
      const delta = moved.start === undefined ? 0 : instantOfTime(moved.start, zone) - instantOfTime(event.start, zone);
      const start = shifted(master.start, delta);
      const length = moved.end === undefined ? undefined : instantOfTime(moved.end, zone) - instantOfTime(moved.start ?? event.start, zone);
      const end = length === undefined ? shifted(master.end, delta) : shifted(master.start, delta + length);
      const movedSeries = delta === 0 && length === undefined ? {} : { ...(start === undefined ? {} : { start }), ...(end === undefined ? {} : { end }) };
      return calendar.call((token) => api.patch(token, id, master.id, { ...write(master), ...movedSeries }, send));
    }
    // this and following: the old series ends just before this occurrence; a new one starts at it, with the changes
    const line = ruleLine(master.recurrence);
    if (line === undefined) { throw new Refused('not-repeating', 'This event\'s series has no repeat rule to split; change the whole series instead.'); }
    const rule = parseRule(line);
    const others = (master.recurrence ?? []).filter((text) => text !== line);
    await calendar.call((token) => api.patch(token, id, master.id, { recurrence: [formatRule(endBefore(rule, untilBefore(occurrence?.date ?? occurrence?.dateTime ?? ''))), ...others] }, send));
    const changes = write(master);
    const next: EventWrite = {
      ...copied(master), ...changes,
      start: moved.start ?? event.start ?? {}, end: moved.end ?? event.end ?? {},
      recurrence: changes.recurrence ?? [formatRule(restFrom(rule, done))],
    };
    return calendar.call((token) => api.insert(token, id, next, send));
  }

  /** Delete an event for the occurrences `scope` names. */
  async function remove(calendar: CalendarSession, id: string, event: GoogleEvent, scope: Scope | undefined, send: SendUpdates, zone: string): Promise<void> {
    const series = seriesOf(event);
    if (series === undefined || scope === undefined || scope === 'this' || series === event.id) {
      // a single event, the series itself (whatever the scope), or only this occurrence
      await calendar.call((token) => api.remove(token, id, event.id, send));
      return;
    }
    const occurrence = event.originalStartTime ?? event.start;
    const done = scope === 'following' ? await doneBefore(calendar, id, series, occurrence ?? {}, zone) : 0;
    if (scope === 'series' || done === 0) {
      await calendar.call((token) => api.remove(token, id, series, send));
      return;
    }
    const master = await calendar.call((token) => api.event(token, id, series));
    const line = ruleLine(master.recurrence);
    if (line === undefined) { throw new Refused('not-repeating', 'This event\'s series has no repeat rule to end; delete the whole series instead.'); }
    const others = (master.recurrence ?? []).filter((text) => text !== line);
    await calendar.call((token) => api.patch(token, id, master.id, { recurrence: [formatRule(endBefore(parseRule(line), untilBefore(occurrence?.date ?? occurrence?.dateTime ?? ''))), ...others] }, send));
  }

  /** What would stop a change, as the fn's failure. */
  function check(fn: ChangeFn, args: ChangeArgs, event: EventValue | undefined): void {
    const problem = changeProblem(fn, args, event, TELLING);
    if (problem !== undefined) { throw new Refused('not-allowed', problem); }
  }

  /**
   * A change fn's card: the event read as the person (the hub hands the preview their connection), and what the change
   * does and who Google will email. Refused when the event can't be read, or the change can't be made.
   */
  async function preview(fn: ChangeFn, args: ChangeArgs & { id?: string; calendar?: string | undefined }, ctx: PreviewCtx<CalendarConfigValue, CalendarOwn>): Promise<PreviewAnswer> {
    const zone = zoneOr(ctx.user.timeZone);
    if (args.id === undefined || ctx.connection === undefined) { return { preview: cardFor(fn, args, undefined, zone, TELLING) }; }
    const eventId = args.id;
    try {
      // a preview only reads: a token it refreshes isn't handed back (the run refreshes again if it needs to)
      const calendar = sessionFor(ctx.config, ctx.connection, ctx.user.id, () => Promise.resolve());
      const id = calendar.calendarFor(args.calendar);
      const event = eventOf(await calendar.call((token) => api.event(token, id, eventId)), id);
      const problem = changeProblem(fn, args, event, TELLING);
      return problem === undefined ? { preview: cardFor(fn, args, event, zone, TELLING) } : { refused: problem };
    } catch (error) {
      if (error instanceof GoogleProblem || error instanceof RuleProblem) { return { refused: error.message }; }
      throw error;
    }
  }

  /** The start and end args as Google times; `bad` names the one that isn't a time. */
  function timesOf(args: { start?: string | undefined; end?: string | undefined }, zone: string): { start?: EventTime | undefined; end?: EventTime | undefined } | { bad: 'start' | 'end' | 'mixed' } {
    const start = args.start === undefined ? undefined : timeOf(args.start, zone);
    if (args.start !== undefined && start === undefined) { return { bad: 'start' }; }
    const end = args.end === undefined ? undefined : timeOf(args.end, zone);
    if (args.end !== undefined && end === undefined) { return { bad: 'end' }; }
    if (start !== undefined && end !== undefined && (start.date === undefined) !== (end.date === undefined)) { return { bad: 'mixed' }; }
    return { start, end };
  }

  /** The RRULE line of a recurrence arg (checked), or undefined. */
  const ruleOf = (text: string | undefined): string[] | undefined => (text === undefined ? undefined : [formatRule(parseRule(text))]);

  /** Busy spans of events: not cancelled, not shown as free, not declined; all-day ones from their midnights. */
  function busyOf(events: readonly EventValue[], raw: ReadonlyMap<string, GoogleEvent>, zone: string): Span[] {
    return events.filter((event) => event.status !== 'cancelled' && event.myResponse !== 'declined' && raw.get(event.id)?.transparency !== 'transparent').map((event) => ({
      start: event.allDay ? instantOfWall(`${event.start}T00:00:00`, zone) ?? 0 : Date.parse(event.start),
      end: event.allDay ? instantOfWall(`${event.end}T00:00:00`, zone) ?? 0 : Date.parse(event.end),
    }));
  }

  /** Who Google can't show, in words. */
  const unseen = (reason: string | undefined): string => (reason === 'notFound' ? 'Google can\'t see this person\'s calendar (it isn\'t shared with you, or isn\'t a Google calendar).' : `Google couldn't read this calendar (${reason ?? 'unknown'}).`);

  /**
   * Refuse other people's free/busy when the account's sign-in didn't grant it (one made through fnloom.com before it
   * allowed `calendar.events.freebusy`), saying how to get it; a sign-in that lists no scopes is left to Google to judge.
   */
  function othersAllowed(connection: RunConnection | undefined): void {
    const account = connection?.account;
    if (missingScopes(account, CALENDAR_EXTRA_SCOPES).length === 0) { return; }
    throw new GoogleProblem('scope', account?.via === 'connect'
      ? 'This Google account was signed in through fnloom.com, which doesn\'t allow seeing other people\'s free/busy yet. Sign in again on the Calendar page to allow free/busy once it does, or ask an admin to set up the hub\'s own Google app (Settings › Sign-in apps).'
      : 'This Google account\'s sign-in doesn\'t allow seeing other people\'s free/busy: sign in again on the Calendar page to allow free/busy.');
  }

  const connector = new CalendarConnector(api, deps.now);
  const badTime = (path: string) => [{ path, message: 'Give an ISO date-time with its offset (2026-11-08T09:00:00-05:00) or a date (2026-11-08).' }];
  const mixed = [{ path: 'end', message: 'Give the start and the end both as dates (all day) or both as date-times.' }];
  const range = (r: { from: string; to: string }): Span => ({ start: Date.parse(r.from), end: Date.parse(r.to) });

  return {
    kinds: { sync: syncKindImpl(sync) },
    fns: {
      ...syncFns,
      list_events: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const r = rangeOf(args, 0, s.CALENDAR_LIST_AHEAD, zone);
          if ('bad' in r) { return ctx.invalid(badTime(r.bad)); }
          return ctx.done(await eventsIn(calendar, calendar.calendarsFor(args.calendar), r, args.limit ?? s.CALENDAR_LIMIT, zone));
        }),
      },
      search_events: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          if (args.query === undefined && args.attendee === undefined && args.organizer === undefined && args.calendar === undefined) {
            return ctx.invalid([{ path: 'query', message: 'Give words (query), a guest (attendee), an organizer, or a calendar to search.' }]);
          }
          const r = rangeOf(args, s.CALENDAR_SEARCH_BACK, s.CALENDAR_SEARCH_AHEAD, zone);
          if ('bad' in r) { return ctx.invalid(badTime(r.bad)); }
          const has = (text: string | undefined, part: string) => text?.toLowerCase().includes(part.toLowerCase()) === true;
          const keep = args.attendee === undefined && args.organizer === undefined ? undefined : (event: EventValue) =>
            (args.attendee === undefined || event.attendees.some((a) => has(a.email, args.attendee ?? '') || has(a.name, args.attendee ?? '')))
            && (args.organizer === undefined || has(event.organizer, args.organizer) || event.attendees.some((a) => a.response === 'organizer' && has(a.name, args.organizer ?? '')));
          // Google's words also match guests and organizers, which narrows what it sends
          return ctx.done(await eventsIn(calendar, calendar.calendarsFor(args.calendar), { ...r, q: args.query ?? args.attendee ?? args.organizer }, args.limit ?? s.CALENDAR_LIMIT, zone, keep));
        }),
      },
      get_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar) => {
          const id = calendar.calendarFor(args.calendar);
          return ctx.done(eventOf(await calendar.call((token) => api.event(token, id, args.id)), id));
        }),
      },
      list_accounts: {
        run: (_args, ctx) => Promise.resolve(ctx.done({ accounts: accountsOf(ctx.connection).map(({ scopes, ...account }) => ({ ...account, ...(scopes === undefined ? {} : { scopes: [...scopes] }) })) })),
      },
      list_calendars: {
        run: (_args, ctx) => withCalendar(ctx, async (calendar) => {
          const entries = await calendar.call((token) => api.calendars(token));
          const calendars = entries.map((entry) => {
            const id = entry.primary === true ? 'primary' : entry.id;
            return {
              id, name: entry.summary ?? entry.id, primary: entry.primary === true,
              canEdit: entry.accessRole === undefined || entry.accessRole === 'owner' || entry.accessRole === 'writer',
              used: calendar.used(id) || (entry.primary === true && calendar.used(entry.id)),
              ...(entry.backgroundColor === undefined ? {} : { color: entry.backgroundColor }),
              ...(entry.timeZone === undefined ? {} : { timeZone: entry.timeZone }),
            };
          }).filter((entry) => calendar.reaches(entry.id));
          return ctx.done({ calendars });
        }),
      },
      find_free_time: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const r = rangeOf(args, 0, s.CALENDAR_FREE_AHEAD, zone);
          if ('bad' in r) { return ctx.invalid(badTime(r.bad)); }
          const raw = new Map<string, GoogleEvent>();
          const found = await Promise.all(calendar.calendarsFor(args.calendar).map(async (id) => {
            const page = await calendar.call((token) => api.events(token, id, { timeMin: r.from, timeMax: r.to, maxResults: 250 }));
            for (const event of page.items) { raw.set(event.id, event); }
            return page.items.map((event) => eventOf(event, id));
          }));
          const free = freeSpans(workWindows(range(r), zone, workdayOf(args)), busyOf(found.flat(), raw, zone), args.minutes ?? 30);
          const limit = args.limit ?? 10;
          await told.looked(ctx, who(ctx), 'find_free_time', r, Math.min(limit, free.length));
          return ctx.done({ slots: free.slice(0, limit).map((span) => ({ start: isoIn(span.start, zone), end: isoIn(span.end, zone), minutes: Math.round((span.end - span.start) / 60_000) })), more: free.length > limit });
        }),
      },
      availability: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const r = rangeOf(args, 0, s.CALENDAR_FREE_AHEAD, zone);
          if ('bad' in r) { return ctx.invalid(badTime(r.bad)); }
          othersAllowed(ctx.connection);
          const answer = await calendar.call((token) => api.freebusy(token, { timeMin: r.from, timeMax: r.to, items: args.people }));
          await told.looked(ctx, who(ctx), 'availability', r, args.people.length);
          return ctx.done({
            ...accountOf(ctx.connection),
            people: args.people.map((email) => {
              const entry = answer.calendars[email];
              const error = entry?.errors?.[0];
              if (entry === undefined || error !== undefined) { return { email, busy: [], problem: unseen(error?.reason ?? 'notFound') }; }
              return { email, busy: entry.busy.map((span) => ({ start: isoIn(Date.parse(span.start), zone), end: isoIn(Date.parse(span.end), zone) })) };
            }),
          });
        }),
      },
      suggest_meeting_times: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const r = rangeOf(args, 0, s.CALENDAR_FREE_AHEAD, zone);
          if ('bad' in r) { return ctx.invalid(badTime(r.bad)); }
          othersAllowed(ctx.connection);
          const answer = await calendar.call((token) => api.freebusy(token, { timeMin: r.from, timeMax: r.to, items: ['primary', ...args.attendees] }));
          const people = new Map<string, Span[]>();
          const problems: Array<{ email: string; problem: string }> = [];
          for (const [who, key] of [['you', 'primary'] as const, ...args.attendees.map((email) => [email, email] as const)]) {
            const entry = answer.calendars[key];
            const error = entry?.errors?.[0];
            if (entry === undefined || error !== undefined) { problems.push({ email: who, problem: unseen(error?.reason ?? 'notFound') }); continue; }
            people.set(who, entry.busy.map((span) => ({ start: Date.parse(span.start), end: Date.parse(span.end) })));
          }
          const suggestions = suggestTimes(workWindows(range(r), zone, workdayOf(args)), people, args.minutes ?? 30, args.limit ?? 5);
          await told.looked(ctx, who(ctx), 'suggest_meeting_times', r, suggestions.length);
          return ctx.done({ suggestions: suggestions.map((slot) => ({ start: isoIn(slot.start, zone), end: isoIn(slot.end, zone), free: slot.free, busy: slot.busy })), problems, ...accountOf(ctx.connection) });
        }),
      },
      create_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const start = timeOf(args.start, zone);
          if (start === undefined) { return ctx.invalid(badTime('start')); }
          const end = args.end === undefined ? endAfter(start) : timeOf(args.end, zone);
          if (end === undefined) { return ctx.invalid(badTime('end')); }
          if ((start.date === undefined) !== (end.date === undefined)) { return ctx.invalid(mixed); }
          const recurrence = ruleOf(args.recurrence);
          const id = calendar.calendarFor(args.calendar);
          const made = await calendar.call((token) => api.insert(token, id, { ...writeOf(args), start, end, ...(recurrence === undefined ? {} : { recurrence }) }, sendOf(args.notify)));
          ctx.log.info('calendar.created', { calendar: id, repeating: recurrence !== undefined });
          const value = eventOf(made, id);
          await told.created(ctx, who(ctx), value.id, value, 'hub');
          return ctx.done(value);
        }),
        preview: (args, ctx) => preview('create_event', args, ctx),
      },
      update_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const times = timesOf(args, zone);
          if ('bad' in times) { return ctx.invalid(times.bad === 'mixed' ? mixed : badTime(times.bad)); }
          const recurrence = ruleOf(args.recurrence);
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id));
          if (recurrence !== undefined && event.recurringEventId !== undefined && (args.scope ?? 'this') === 'this') {
            return ctx.invalid([{ path: 'scope', message: 'A repeat rule belongs to the series: give scope series or following.' }]);
          }
          const was = eventOf(event, id);
          check('update_event', args, was);
          const changed = await change(calendar, id, event, args.scope, (base) => ({ ...writeOf(args, base.attendees), ...(recurrence === undefined ? {} : { recurrence }) }), times, sendOf(args.notify), zone);
          ctx.log.info('calendar.updated', { calendar: id, scope: args.scope ?? 'this' });
          const after = eventOf(changed, id);
          await told.changed(ctx, who(ctx), after.id, was, after, 'hub', undefined, args.notify !== false);
          return ctx.done(after);
        }),
        preview: (args, ctx) => preview('update_event', args, ctx),
      },
      delete_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id));
          const value = eventOf(event, id);
          check('delete_event', args, value);
          await remove(calendar, id, event, args.scope, sendOf(args.notify), zone);
          ctx.log.info('calendar.deleted', { calendar: id, scope: args.scope ?? 'this' });
          await told.deleted(ctx, who(ctx), value.id, value, 'hub');
          return ctx.done({ deleted: true, title: value.title, told: toldBy('delete_event', args, value) });
        }),
        preview: (args, ctx) => preview('delete_event', args, ctx),
      },
      cancel_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id));
          const value = eventOf(event, id);
          check('cancel_event', args, value);
          const target = args.scope === 'series' ? seriesOf(event) ?? event.id : event.id;
          // Google's cancellation email carries the event's description: the message goes at its top first, quietly
          if (args.message !== undefined) {
            const base = target === event.id ? event : await calendar.call((token) => api.event(token, id, target));
            const message = args.message;
            await calendar.call((token) => api.patch(token, id, target, { description: base.description === undefined ? message : `${message}\n\n${base.description}` }, 'none'));
          }
          await calendar.call((token) => api.remove(token, id, target, 'all'));
          ctx.log.info('calendar.cancelled', { calendar: id, scope: args.scope ?? 'this' });
          await told.cancelled(ctx, who(ctx), value.id, value, 'hub');
          return ctx.done({ cancelled: true, title: value.title, told: toldBy('cancel_event', args, value) });
        }),
        preview: (args, ctx) => preview('cancel_event', args, ctx),
      },
      add_attendees: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id));
          const was = eventOf(event, id);
          check('add_attendees', args, was);
          const changed = await change(calendar, id, event, args.scope, (base) => {
            const had = base.attendees ?? [];
            const emails = [...had.flatMap((a) => (a.email === undefined ? [] : [a.email])), ...args.attendees];
            return { attendees: guestList([...new Map(emails.map((email) => [email.toLowerCase(), email])).values()], had, args.optional === true) };
          }, {}, sendOf(args.notify), zone);
          ctx.log.info('calendar.invited', { calendar: id, count: args.attendees.length });
          const after = eventOf(changed, id);
          await told.guests(ctx, who(ctx), after.id, was, after, args.notify !== false);
          return ctx.done(after);
        }),
        preview: (args, ctx) => preview('add_attendees', args, ctx),
      },
      remove_attendees: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id));
          const was = eventOf(event, id);
          check('remove_attendees', args, was);
          const gone = new Set(args.attendees.map((email) => email.toLowerCase()));
          const missing = args.attendees.filter((email) => !(event.attendees ?? []).some((a) => a.email?.toLowerCase() === email.toLowerCase()));
          if (missing.length > 0) { return ctx.invalid([{ path: 'attendees', message: `Not guests of this event: ${missing.join(', ')}.` }]); }
          const changed = await change(calendar, id, event, args.scope, (base) => ({ attendees: (base.attendees ?? []).filter((a) => !gone.has(a.email?.toLowerCase() ?? '')) }), {}, sendOf(args.notify), zone);
          ctx.log.info('calendar.uninvited', { calendar: id, count: args.attendees.length });
          const after = eventOf(changed, id);
          await told.guests(ctx, who(ctx), after.id, was, after, args.notify !== false);
          return ctx.done(after);
        }),
        preview: (args, ctx) => preview('remove_attendees', args, ctx),
      },
      respond_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id));
          const value = eventOf(event, id);
          check('respond_event', args, value);
          const target = args.scope === 'series' ? seriesOf(event) ?? event.id : event.id;
          const base = target === event.id ? event : await calendar.call((token) => api.event(token, id, target));
          if (!(base.attendees ?? []).some((a) => a.self === true)) { return ctx.fail('caller', 'The person isn\'t on this event\'s guest list, so there is no invitation to answer.', { code: 'not-invited' }); }
          const status = args.response === 'accept' ? 'accepted' : args.response === 'decline' ? 'declined' : 'tentative';
          const attendees = (base.attendees ?? []).map((a) => (a.self === true ? { ...a, responseStatus: status, ...(args.comment === undefined ? {} : { comment: args.comment }) } : a));
          const changed = await calendar.call((token) => api.patch(token, id, target, { attendees }, sendOf(args.notify)));
          const self = (changed.attendees ?? []).find((a) => a.self === true);
          ctx.log.info('calendar.responded', { calendar: id, response: args.response });
          const response = self === undefined ? 'none' : responseOf(self);
          if (response === 'accepted' || response === 'maybe' || response === 'declined') { await told.answered(ctx, who(ctx), value.id, value, response, 'hub'); }
          return ctx.done({ response, title: value.title, told: toldBy('respond_event', args, value) });
        }),
        preview: (args, ctx) => preview('respond_event', args, ctx),
      },
    },
    // the hub signs the person in (fnloom Connect or its own Google app) and keeps the tokens; with the fresh token the
    // account's calendars fill the settings pickers
    connect: { account: (request) => connector.account(request.token.token) },
    // the config page's checks (`configComponent.actions`): sent before there is a config, so they read the value sent
    // (a kept secret is the saved one, when there is one)
    actions: {
      check_client: async (input, ctx) => {
        const verdict = await checkGoogleClient(input, () => savedSecret(() => ctx.config), { fetch: deps.checkFetch ?? fetch, timeout: s.CALENDAR_TIMEOUT });
        await told.checked(ctx, verdict.verdict, verdict.detail);
        return verdict;
      },
      machine: () => Promise.resolve(machineSettings(s)),
    },
    lifecycle: {
      started: async (ctx) => {
        await syncLife.started(ctx);
        starting.start(ctx, deps.startingTick ?? 60_000);
      },
      stopping: async () => {
        starting.stop();
        await syncLife.stopping();
      },
      configured: (ctx) => {
        ctx.log.info('calendar.configured', { ownClient: clientOf(ctx.config) !== undefined });
        return Promise.resolve();
      },
    },
  };
}

