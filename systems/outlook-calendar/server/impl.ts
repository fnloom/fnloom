/**
 * The Outlook Calendar implementation: every fn acts as the person whose connection the run carries (the hub picks it:
 * the caller's own, else one shared with them, and leaves out fns the person switched off), and hands refreshed tokens
 * back with `ctx.updateConnection`. Times are read and written in the person's zone (`ctx.run.time.timeZone`). Every
 * change asks first: its `preview` reads the event as the person (the hub hands the preview the connection) and says,
 * with the calendar kit's card, what changes and who Outlook will tell (Outlook always tells the guests of a meeting the
 * person organizes, so a quiet change to one is refused).
 *
 * A change to a repeating event acts on the occurrences asked for: `this` (the occurrence's own id), `series` (the
 * series master, its times moved by as much as the occurrence moves), or `following` (the series ends the day before
 * this occurrence, and a new series, with the changes, starts at it). Its connect flow (`connect`) is what the hub's
 * connect page drives.
 */
import { changeProblem, cardFor, toldBy, type ChangeArgs, type ChangeFn, type ServiceTelling } from '@fnloom/calendar-kit/cards';
import { freeSpans, workWindows, type Span, type Workday } from '@fnloom/calendar-kit/free';
import { RuleProblem, graphRecurrence, parseRule, restFrom, ruleOfGraph, type GraphRecurrence } from '@fnloom/calendar-kit/rrule';
import { missingScopes, type Scope } from '@fnloom/calendar-kit/shapes';
import type { ActorId, ConnectionUpdate, FnError, PreviewAnswer, RunConnection } from '@fnloom/core';
import { accountWords, accountsOf, type Data, type EventEmits, type FnCtx, type FnTypes, type Outcome, type OwnOf, type PreviewCtx, type SystemImpl } from '@fnloom/sdk';
import { SyncEngine, syncFnImpls, syncKindImpl, syncLifecycle, type SyncClock, type SyncDb } from '@fnloom/sdk/server/sync';
import { calendarEmitter, startingScanner, type CalendarWho, type StartingScanner } from '@fnloom/calendar-kit/events';
import { CALENDAR_EXTRA_SCOPES, CALENDAR_SYNC_WORDS, outlookCalendar, type EventValue, type OutlookConfigValue, type OutlookContract } from '../shared/index.ts';
import { CalendarSession, endAfter, eventOf, guestList, matches, timeOf, timesOf, graphTime, writeOf, type When } from './calendar.ts';
import { CalendarConnector } from './connector.ts';
import { checkOutlookClient, machineSettings } from './config-checks.ts';
import type { OutlookSettings } from './env.ts';
import { GraphProblem, type EventWrite, type GraphApi, type GraphEvent, type GraphProblemCode, type OAuthClient } from './graph.ts';
import { OutlookCalendarSync, type OutlookSyncClient } from './sync.ts';
import { addDays, ianaZone, instantIn, instantOfWall, isoIn, wallAt, zoneOr } from './zones.ts';

/** Everything the implementation is built from. */
export interface OutlookDeps {
  readonly settings: OutlookSettings;
  readonly api: GraphApi;
  readonly now: () => number;
  /** What the config page's app check calls Microsoft's token endpoint with; the real `fetch` by default. */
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
  readonly onSyncEngine?: (engine: SyncEngine<OutlookSyncClient>) => void;
}

/** The saved client secret, when a config is saved (reading `ctx.config` throws before one is). */
function savedSecret(config: () => OutlookConfigValue): string | undefined {
  try { return config().clientSecret; } catch { return undefined; }
}

/** The error class each Microsoft problem fails a run with. */
const PROBLEM_CLASS: Record<GraphProblemCode, FnError['class']> = {
  unauthorized: 'fatal', expired: 'fatal', forbidden: 'caller', scope: 'caller', 'not-found': 'caller', invalid: 'caller', busy: 'retry', network: 'retry', garbled: 'retry',
};

/** How Outlook tells people, for the cards: it always tells the guests of a meeting the person organizes. */
const TELLING: ServiceTelling = { name: 'Outlook', canStayQuiet: false };

/** A failure of a fn's own (not Microsoft's), with its code. */
class Refused extends Error {
  override readonly name = 'Refused';
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** What the system's ctx holds of its own (its sync store and kind). */
type CalendarOwn = OwnOf<OutlookContract['defs'], SyncDb>;
type OutlookCtx<T extends FnTypes> = FnCtx<T, OutlookConfigValue, CalendarOwn>;

/** Where a start or end is, for comparing them: a date's midnight in the zone, or the wall clock's instant. */
function instantOfWhen(when: When, zone: string): number {
  return 'date' in when ? instantOfWall(`${when.date}T00:00:00`, zone) ?? Date.parse(when.date) : instantOfWall(when.dateTime, when.timeZone) ?? Number.NaN;
}

/** When a Graph time is, as an instant. */
function instantOfGraph(time: { dateTime: string; timeZone?: string | null | undefined } | null | undefined, zone: string): number {
  return time === null || time === undefined ? Number.NaN : instantOfWall(time.dateTime, time.timeZone ?? zone) ?? Number.NaN;
}

/** The admin's own Entra app from the config, when both halves are set (older connections refresh with it). */
export function clientOf(config: OutlookConfigValue): OAuthClient | undefined {
  return config.clientId === undefined || config.clientSecret === undefined ? undefined : { clientId: config.clientId, clientSecret: config.clientSecret, ...(config.tenant === undefined ? {} : { tenant: config.tenant }) };
}

/** The fields of an event that a new series copies from the old one. */
function copied(master: GraphEvent): EventWrite {
  const content = master.body?.content ?? undefined;
  return {
    ...(master.subject === null || master.subject === undefined ? {} : { subject: master.subject }),
    ...(content === undefined ? {} : { body: { contentType: master.body?.contentType?.toLowerCase() === 'html' ? 'html' : 'text', content } }),
    ...(master.location?.displayName === null || master.location?.displayName === undefined ? {} : { location: { displayName: master.location.displayName } }),
    attendees: guestList((master.attendees ?? []).flatMap((a) => (a.emailAddress?.address === null || a.emailAddress?.address === undefined ? [] : [a.emailAddress.address])), master.attendees ?? []),
    ...(master.isAllDay === null || master.isAllDay === undefined ? {} : { isAllDay: master.isAllDay }),
  };
}

/** The account a run acts as, in words, for a result that says which it used (absent from an older hub). */
const accountOf = (connection: RunConnection | undefined): { account?: string } => (connection?.account === undefined ? {} : { account: accountWords(connection.account) });

/** Build the implementation. */
export function createOutlookImpl(deps: OutlookDeps): SystemImpl<OutlookContract['defs'], SyncDb> {
  const s = deps.settings;
  const api = deps.api;

  /** The person's calendar for a run's (or a preview's) connection, as `caller`. */
  const sessionFor = (config: OutlookConfigValue, connection: RunConnection, caller: ActorId, update: (update: ConnectionUpdate) => Promise<void>): CalendarSession =>
    new CalendarSession({ api, client: clientOf(config), connection, caller, now: deps.now, skew: s.OUTLOOK_REFRESH_SKEW, update });

  /** The calendar kit's events, told by the fns (`via: hub`) and by sync (`via: sync`, after a calendar's first copy). */
  const told = calendarEmitter(outlookCalendar.events, deps.now);

  /** Calendar sync: the person's calendars copied as their own Calendar event records (`sync.ts`, the SDK's engine). */
  const sync = new SyncEngine<OutlookSyncClient>({
    words: CALENDAR_SYNC_WORDS, type: outlookCalendar.types.CalendarEvent, kind: outlookCalendar.kinds.sync, source: new OutlookCalendarSync(),
    clock: deps.syncClock ?? { now: deps.now }, ...(deps.syncTick === undefined ? {} : { tick: deps.syncTick }),
    // each event new, changed or gone since the last pass is told as the kit's events
    onItem: (change, ctx) => told.synced(ctx, change),
  });
  deps.onSyncEngine?.(sync);
  const syncLife = syncLifecycle(sync);

  /** "Starting soon": a scan each minute over the synced events (`event.starting`). */
  const starting = startingScanner<EventEmits & { readonly data: Data }>(outlookCalendar.events, async (ctx, from, to) => {
    const page = await ctx.data.find(outlookCalendar.types.CalendarEvent, { query: { filters: [{ field: 'at', op: 'gte', value: from }, { field: 'at', op: 'lte', value: to }], limit: 200 } });
    return page.items.map((item) => ({ id: item.id, owner: item.owner, value: item.value }));
  }, deps.now);
  deps.onStartingScan?.(starting);

  /** Whose calendar a fn acts on: the run's person and the account it uses. */
  const who = (ctx: { readonly run: { readonly user: { readonly id: string } }; readonly connection: RunConnection | undefined }): CalendarWho => ({ person: ctx.run.user.id, account: ctx.connection?.account?.label ?? '' });
  const syncFns = syncFnImpls<OutlookSyncClient, OutlookConfigValue>(sync, {
    notConnected: 'Your Outlook calendar isn\'t connected: connect it on the Outlook Calendar page first.',
    open: ({ connection, config, caller, timeZone }) => ({ api, session: sessionFor(config, connection, caller, () => Promise.resolve()), timeZone: zoneOr(timeZone) }),
    problem: (error) => (error instanceof GraphProblem
      ? { class: PROBLEM_CLASS[error.code], message: error.message, code: error.code === 'expired' || error.code === 'unauthorized' ? 'reconnect' : error.code }
      : undefined),
  });

  /** Run fn code with the person's calendar, turning Microsoft's problems into failures and a missing connection into one. */
  async function withCalendar<T extends FnTypes>(ctx: OutlookCtx<T>, work: (calendar: CalendarSession, zone: string) => Promise<Outcome<T>>): Promise<Outcome<T>> {
    const connection = ctx.connection;
    if (connection === undefined) { return ctx.fail('caller', 'Your Outlook calendar isn\'t connected: connect it on the Outlook Calendar page first.', { code: 'not-connected' }); }
    try {
      const calendar = sessionFor(ctx.config, connection, ctx.run.user.id, (update) => ctx.updateConnection(update.update));
      return await work(calendar, zoneOr(ctx.run.time.timeZone));
    } catch (error) {
      if (error instanceof Refused) { return ctx.fail('caller', error.message, { code: error.code }); }
      if (error instanceof RuleProblem) { return ctx.invalid([{ path: 'recurrence', message: error.message }]); }
      if (!(error instanceof GraphProblem)) { throw error; }
      ctx.log.warn('outlook.graph.failed', { code: error.code });
      // the sign-in failed even after a refresh: the hub marks the connection and tells its person, once
      if (error.code === 'expired' || error.code === 'unauthorized') { await ctx.connectionProblem(error.message).catch(() => undefined); }
      const code = error.code === 'expired' || error.code === 'unauthorized' ? 'reconnect' : error.code === 'scope' ? 'needs-permission' : error.code;
      return ctx.fail(PROBLEM_CLASS[error.code], error.message, { code });
    }
  }

  /** Events from the calendars in a range, earliest first, cut to the limit; `keep` filters them (a search reads page after page). */
  async function eventsIn(calendar: CalendarSession, calendars: string[], range: { from: string; to: string }, limit: number, zone: string, keep?: (event: GraphEvent) => boolean): Promise<{ events: EventValue[]; more: boolean }> {
    const search = keep === undefined ? {} : { match: keep, pageSize: s.OUTLOOK_SEARCH_PAGE, maxPages: s.OUTLOOK_SEARCH_PAGES };
    const pages = await Promise.all(calendars.map(async (id) => {
      const page = await calendar.call((token) => api.events(token, id, { start: range.from, end: range.to, timeZone: zone, limit, ...search }));
      return { more: page.more, events: page.items.map((event) => eventOf(event, id, zone)) };
    }));
    const at = (event: EventValue): number => (event.allDay ? instantOfWall(`${event.start}T00:00:00`, zone) ?? 0 : Date.parse(event.start));
    const events = pages.flatMap((page) => page.events).sort((a, b) => at(a) - at(b));
    return { events: events.slice(0, limit), more: events.length > limit || pages.some((page) => page.more) };
  }

  /** A range from the args, with defaults around now; `bad` names the arg that isn't a time. */
  function rangeOf(args: { from?: string | undefined; to?: string | undefined }, back: number, ahead: number, zone: string): { from: string; to: string } | { bad: 'from' | 'to' } {
    const from = args.from === undefined ? deps.now() - back : instantIn(args.from, zone);
    if (from === undefined) { return { bad: 'from' }; }
    const to = args.to === undefined ? from + ahead + back : instantIn(args.to, zone);
    return to === undefined ? { bad: 'to' } : { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
  }

  /** The working day from the args. */
  const workdayOf = (args: { dayStart?: string | undefined; dayEnd?: string | undefined; weekends?: boolean | undefined }): Workday => ({ start: args.dayStart ?? '09:00', end: args.dayEnd ?? '17:00', weekends: args.weekends ?? false });

  /** The series an occurrence belongs to (itself, for a series master; none for a single event). */
  const seriesOf = (event: GraphEvent): string | undefined => (event.type === 'seriesMaster' ? event.id : event.seriesMasterId ?? undefined);

  /**
   * A series' own zone: its recurrence's (`recurrenceTimeZone`, IANA or a common Windows name), else `zone` (the
   * person's). Its dates (where "this and following" splits it, its first
   * date) are days in this zone, not the person's.
   */
  const seriesZone = (master: GraphEvent, zone: string): string => ianaZone(master.recurrence?.range.recurrenceTimeZone) ?? zone;

  /** How many occurrences of a series come before one that starts at `start` (an instant). */
  async function doneBefore(calendar: CalendarSession, id: string, master: GraphEvent, start: number, zone: string): Promise<number> {
    const first = master.recurrence?.range.startDate;
    // the series' first date is a day in its own zone
    const from = first === undefined ? start - 3_650 * 86_400_000 : instantOfWall(`${first}T00:00:00`, seriesZone(master, zone)) ?? start;
    const before = await calendar.call((token) => api.instances(token, id, master.id, { start: new Date(from).toISOString(), end: new Date(start).toISOString(), timeZone: zone }));
    return before.filter((occurrence) => instantOfGraph(occurrence.start, zone) < start).length;
  }

  /** The series' recurrence ending the day before `date`. */
  function endedBefore(master: GraphEvent, date: string, zone: string): GraphRecurrence {
    const recurrence = master.recurrence;
    const rule = ruleOfGraph(recurrence);
    if (recurrence === null || recurrence === undefined || rule === undefined) { throw new Refused('not-repeating', 'This event\'s series has a repeat pattern that can\'t be split; change the whole series instead.'); }
    const { count: _count, until: _until, ...rest } = rule;
    return graphRecurrence({ ...rest, until: addDays(date, -1).replace(/-/g, '') }, recurrence.range.startDate, seriesZone(master, zone));
  }

  /**
   * Make a change to an event, for the occurrences `scope` names: `write` gives the change from the event it lands on
   * (the occurrence, or the series); `moved` is the occurrence's new start and end, if it moves. Gives the event as it
   * is now (the new series, for `following`).
   */
  async function change(calendar: CalendarSession, id: string, event: GraphEvent, scope: Scope | undefined, write: (base: GraphEvent) => EventWrite, moved: { start?: When | undefined; end?: When | undefined }, zone: string): Promise<GraphEvent> {
    const series = seriesOf(event);
    const times = {
      ...(moved.start === undefined ? {} : { start: graphTime(moved.start, zone), isAllDay: 'date' in moved.start }),
      ...(moved.end === undefined ? {} : { end: graphTime(moved.end, zone) }),
    };
    // a single event, the series itself (whatever the scope), or only this occurrence: the change lands on it
    if (series === undefined || series === event.id || scope === undefined || scope === 'this') {
      return calendar.call((token) => api.update(token, id, event.id, { ...write(event), ...times }, zone));
    }
    const master = await calendar.call((token) => api.event(token, id, series, zone));
    const occurrence = instantOfGraph(event.start, zone);
    const done = scope === 'following' ? await doneBefore(calendar, id, master, occurrence, zone) : 0;
    if (scope === 'series' || done === 0) {
      // the whole series: a new start moves every occurrence by as much as this one moves; a new end sets their length
      const delta = moved.start === undefined ? 0 : instantOfWhen(moved.start, zone) - occurrence;
      const length = moved.end === undefined ? undefined : instantOfWhen(moved.end, zone) - (moved.start === undefined ? occurrence : instantOfWhen(moved.start, zone));
      let movedSeries: EventWrite = {};
      if (delta !== 0 || length !== undefined) {
        const masterZone = master.start?.timeZone ?? zone;
        const start = instantOfGraph(master.start, zone) + delta;
        const end = length === undefined ? instantOfGraph(master.end, zone) + delta : start + length;
        const startWall = wallAt(start, masterZone);
        movedSeries = { start: { dateTime: startWall, timeZone: masterZone }, end: { dateTime: wallAt(end, masterZone), timeZone: masterZone } };
        // the series' first date moves with it
        const range = master.recurrence?.range;
        if (master.recurrence !== null && master.recurrence !== undefined && range !== undefined && range.startDate !== startWall.slice(0, 10)) {
          const rule = ruleOfGraph(master.recurrence);
          if (rule !== undefined) { movedSeries = { ...movedSeries, recurrence: graphRecurrence(rule, startWall.slice(0, 10), range.recurrenceTimeZone ?? masterZone) }; }
        }
      }
      return calendar.call((token) => api.update(token, id, master.id, { ...write(master), ...movedSeries }, zone));
    }
    // this and following: the old series ends the day before this occurrence (its day in the series' own zone, so a
    // person elsewhere neither repeats nor drops one); a new one starts at it, in the series' zone, with the changes
    const own = seriesZone(master, zone);
    const date = wallAt(occurrence, own).slice(0, 10);
    const rule = ruleOfGraph(master.recurrence);
    const ended = endedBefore(master, date, zone);
    await calendar.call((token) => api.update(token, id, master.id, { recurrence: ended }, zone));
    const changes = write(master);
    const allDay = moved.start === undefined ? event.isAllDay === true : 'date' in moved.start;
    const startAt = moved.start === undefined ? occurrence : instantOfWhen(moved.start, zone);
    const endAt = moved.end === undefined ? instantOfGraph(event.end, zone) + (startAt - occurrence) : instantOfWhen(moved.end, zone);
    const start = allDay ? times.start ?? { dateTime: event.start?.dateTime ?? '', timeZone: event.start?.timeZone ?? zone } : { dateTime: wallAt(startAt, own), timeZone: own };
    const end = allDay ? times.end ?? { dateTime: event.end?.dateTime ?? '', timeZone: event.end?.timeZone ?? zone } : { dateTime: wallAt(endAt, own), timeZone: own };
    const next: EventWrite = {
      ...copied(master), ...changes, start, end,
      recurrence: changes.recurrence ?? graphRecurrence(restFrom(rule ?? { freq: 'DAILY', interval: 1 }, done), start.dateTime.slice(0, 10), allDay ? zone : own, allDay ? undefined : start.dateTime.slice(11, 19)),
    };
    return calendar.call((token) => api.create(token, id, next, zone));
  }

  /** Delete an event for the occurrences `scope` names. */
  async function remove(calendar: CalendarSession, id: string, event: GraphEvent, scope: Scope | undefined, zone: string): Promise<void> {
    const series = seriesOf(event);
    if (series === undefined || series === event.id || scope === undefined || scope === 'this') {
      await calendar.call((token) => api.remove(token, id, event.id));
      return;
    }
    const master = await calendar.call((token) => api.event(token, id, series, zone));
    const occurrence = instantOfGraph(event.start, zone);
    const done = scope === 'following' ? await doneBefore(calendar, id, master, occurrence, zone) : 0;
    if (scope === 'series' || done === 0) {
      await calendar.call((token) => api.remove(token, id, series));
      return;
    }
    await calendar.call((token) => api.update(token, id, master.id, { recurrence: endedBefore(master, wallAt(occurrence, seriesZone(master, zone)).slice(0, 10), zone) }, zone));
  }

  /** What would stop a change, as the fn's failure. */
  function check(fn: ChangeFn, args: ChangeArgs, event: EventValue | undefined): void {
    const problem = changeProblem(fn, args, event, TELLING);
    if (problem !== undefined) { throw new Refused('not-allowed', problem); }
  }

  /**
   * A change fn's card: the event read as the person (the hub hands the preview their connection), and what the change
   * does and who Outlook will tell. Refused when the event can't be read, or the change can't be made.
   */
  async function preview(fn: ChangeFn, args: ChangeArgs & { id?: string; calendar?: string | undefined }, ctx: PreviewCtx<OutlookConfigValue, CalendarOwn>): Promise<PreviewAnswer> {
    const zone = zoneOr(ctx.user.timeZone);
    if (args.id === undefined || ctx.connection === undefined) {
      const problem = changeProblem(fn, args, undefined, TELLING);
      return problem === undefined ? { preview: cardFor(fn, args, undefined, zone, TELLING) } : { refused: problem };
    }
    const eventId = args.id;
    try {
      // a preview only reads: a token it refreshes isn't handed back (the run refreshes again if it needs to)
      const calendar = sessionFor(ctx.config, ctx.connection, ctx.user.id, () => Promise.resolve());
      const id = calendar.calendarFor(args.calendar);
      const event = eventOf(await calendar.call((token) => api.event(token, id, eventId, zone)), id, zone);
      const problem = changeProblem(fn, args, event, TELLING);
      return problem === undefined ? { preview: cardFor(fn, args, event, zone, TELLING) } : { refused: problem };
    } catch (error) {
      if (error instanceof GraphProblem || error instanceof RuleProblem) { return { refused: error.message }; }
      throw error;
    }
  }

  /** Busy spans of events: not cancelled, not shown as free, not declined; all-day ones from their midnights. */
  function busyOf(events: readonly GraphEvent[], zone: string): Span[] {
    return events.filter((event) => event.isCancelled !== true && event.showAs !== 'free' && event.responseStatus?.response !== 'declined').map((event) => ({
      start: event.isAllDay === true ? instantOfWall(`${event.start?.dateTime.slice(0, 10) ?? ''}T00:00:00`, zone) ?? 0 : instantOfGraph(event.start, zone),
      end: event.isAllDay === true ? instantOfWall(`${event.end?.dateTime.slice(0, 10) ?? ''}T00:00:00`, zone) ?? 0 : instantOfGraph(event.end, zone),
    }));
  }

  /** Who Outlook can't show, in words. */
  const unseen = (detail: string | null | undefined): string => `Outlook can't see this person's calendar${detail === null || detail === undefined || detail === '' ? '' : ` (${detail})`}.`;

  const badTime = (path: string) => [{ path, message: 'Give an ISO date-time with its offset (2026-11-08T09:00:00-05:00) or a date (2026-11-08).' }];
  const mixed = [{ path: 'end', message: 'Give the start and the end both as dates (all day) or both as date-times.' }];
  const backwards = [{ path: 'end', message: 'The end must be after the start (for all day, the day after the last day).' }];
  const range = (r: { from: string; to: string }): Span => ({ start: Date.parse(r.from), end: Date.parse(r.to) });

  /** The start and end args as Graph times, checked; a problem for `invalid`, else the times. */
  function movedOf(args: { start?: string | undefined; end?: string | undefined }, zone: string): { start?: When | undefined; end?: When | undefined } | { problems: Array<{ path: string; message: string }> } {
    const start = args.start === undefined ? undefined : timeOf(args.start, zone);
    if (args.start !== undefined && start === undefined) { return { problems: badTime('start') }; }
    const end = args.end === undefined ? undefined : timeOf(args.end, zone);
    if (args.end !== undefined && end === undefined) { return { problems: badTime('end') }; }
    if (start !== undefined && end !== undefined) {
      if (('date' in start) !== ('date' in end)) { return { problems: mixed }; }
      if (!(instantOfWhen(end, zone) > instantOfWhen(start, zone))) { return { problems: backwards }; }
    }
    return { start, end };
  }

  const connector = new CalendarConnector(api, deps.now);
  return {
    kinds: { sync: syncKindImpl(sync) },
    fns: {
      ...syncFns,
      list_events: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const r = rangeOf(args, 0, s.OUTLOOK_LIST_AHEAD, zone);
          if ('bad' in r) { return ctx.invalid(badTime(r.bad)); }
          return ctx.done(await eventsIn(calendar, calendar.calendarsFor(args.calendar), r, args.limit ?? s.OUTLOOK_LIMIT, zone));
        }),
      },
      search_events: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          if (args.query === undefined && args.attendee === undefined && args.organizer === undefined && args.calendar === undefined) {
            return ctx.invalid([{ path: 'query', message: 'Give words (query), a guest (attendee), an organizer, or a calendar to search.' }]);
          }
          const r = rangeOf(args, s.OUTLOOK_SEARCH_BACK, s.OUTLOOK_SEARCH_AHEAD, zone);
          if ('bad' in r) { return ctx.invalid(badTime(r.bad)); }
          const has = (text: string | null | undefined, part: string) => text?.toLowerCase().includes(part.toLowerCase()) === true;
          const words = args.query === undefined ? undefined : matches(args.query);
          const filtered = words !== undefined || args.attendee !== undefined || args.organizer !== undefined;
          const keep = (event: GraphEvent): boolean => (words === undefined || words(event))
            && (args.attendee === undefined || (event.attendees ?? []).some((a) => has(a.emailAddress?.address, args.attendee ?? '') || has(a.emailAddress?.name, args.attendee ?? '')))
            && (args.organizer === undefined || has(event.organizer?.emailAddress?.address, args.organizer) || has(event.organizer?.emailAddress?.name, args.organizer));
          return ctx.done(await eventsIn(calendar, calendar.calendarsFor(args.calendar), r, args.limit ?? s.OUTLOOK_LIMIT, zone, filtered ? keep : undefined));
        }),
      },
      get_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          return ctx.done(eventOf(await calendar.call((token) => api.event(token, id, args.id, zone)), id, zone));
        }),
      },
      list_accounts: {
        run: (_args, ctx) => Promise.resolve(ctx.done({ accounts: accountsOf(ctx.connection).map(({ scopes, ...account }) => ({ ...account, ...(scopes === undefined ? {} : { scopes: [...scopes] }) })) })),
      },
      list_calendars: {
        run: (_args, ctx) => withCalendar(ctx, async (calendar) => {
          const entries = await calendar.call((token) => api.calendars(token));
          const calendars = entries.map((entry) => {
            const id = entry.isDefaultCalendar === true ? 'primary' : entry.id;
            return {
              id, name: entry.name ?? entry.id, primary: entry.isDefaultCalendar === true, canEdit: entry.canEdit !== false, used: calendar.used(id),
              ...(entry.hexColor === null || entry.hexColor === undefined || entry.hexColor === '' ? {} : { color: entry.hexColor }),
            };
          }).filter((entry) => calendar.reaches(entry.id));
          return ctx.done({ calendars });
        }),
      },
      find_free_time: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const r = rangeOf(args, 0, s.OUTLOOK_FREE_AHEAD, zone);
          if ('bad' in r) { return ctx.invalid(badTime(r.bad)); }
          const found = await Promise.all(calendar.calendarsFor(args.calendar).map(async (id) => (await calendar.call((token) => api.events(token, id, { start: r.from, end: r.to, timeZone: zone, limit: 1_000, pageSize: 250 }))).items));
          const free = freeSpans(workWindows(range(r), zone, workdayOf(args)), busyOf(found.flat(), zone), args.minutes ?? 30);
          const limit = args.limit ?? 10;
          await told.looked(ctx, who(ctx), 'find_free_time', r, Math.min(limit, free.length));
          return ctx.done({ slots: free.slice(0, limit).map((span) => ({ start: isoIn(span.start, zone), end: isoIn(span.end, zone), minutes: Math.round((span.end - span.start) / 60_000) })), more: free.length > limit });
        }),
      },
      availability: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const r = rangeOf(args, 0, s.OUTLOOK_FREE_AHEAD, zone);
          if ('bad' in r) { return ctx.invalid(badTime(r.bad)); }
          const found = await calendar.call((token) => api.schedule(token, { people: args.people, start: wallAt(Date.parse(r.from), zone), end: wallAt(Date.parse(r.to), zone), timeZone: zone }));
          await told.looked(ctx, who(ctx), 'availability', r, args.people.length);
          return ctx.done({
            ...accountOf(ctx.connection),
            people: args.people.map((email) => {
              const info = found.find((entry) => entry.scheduleId.toLowerCase() === email.toLowerCase());
              if (info === undefined || info.error !== null && info.error !== undefined) { return { email, busy: [], problem: unseen(info?.error?.message) }; }
              return { email, busy: (info.scheduleItems ?? []).filter((item) => item.status !== 'free').map((item) => ({ start: isoIn(instantOfGraph(item.start, zone), zone), end: isoIn(instantOfGraph(item.end, zone), zone) })) };
            }),
          });
        }),
      },
      suggest_meeting_times: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const r = rangeOf(args, 0, s.OUTLOOK_FREE_AHEAD, zone);
          if ('bad' in r) { return ctx.invalid(badTime(r.bad)); }
          // meeting times need the shared-calendars permission (`findMeetingTimes`), which an older sign-in may not hold
          const account = ctx.connection?.account;
          if (missingScopes(account, CALENDAR_EXTRA_SCOPES).length > 0) {
            return ctx.fail('caller', account?.via === 'connect'
              ? 'This Microsoft account was signed in through fnloom.com, which doesn\'t allow meeting times across people yet. Sign in again on the Outlook Calendar page to allow free/busy once it does, or ask an admin to set up the hub\'s own Microsoft app (Settings › Sign-in apps); availability works meanwhile.'
              : 'This Microsoft account\'s sign-in doesn\'t allow meeting times across people: sign in again on the Outlook Calendar page to allow free/busy.', { code: 'needs-permission' });
          }
          const windows = workWindows(range(r), zone, workdayOf(args));
          const limit = args.limit ?? 5;
          if (windows.length === 0) { return ctx.done({ suggestions: [], problems: [], ...accountOf(ctx.connection) }); }
          const found = await calendar.call((token) => api.meetingTimes(token, { people: args.attendees, slots: windows.map((w) => ({ start: wallAt(w.start, zone), end: wallAt(w.end, zone) })), minutes: args.minutes ?? 30, timeZone: zone, max: Math.max(limit, 5) }));
          const suggestions = found.meetingTimeSuggestions.map((suggestion) => {
            const availability = new Map((suggestion.attendeeAvailability ?? []).map((a) => [a.attendee?.emailAddress?.address?.toLowerCase() ?? '', a.availability ?? 'unknown']));
            const known = args.attendees.filter((email) => (availability.get(email.toLowerCase()) ?? 'unknown') !== 'unknown');
            return {
              start: isoIn(instantOfGraph(suggestion.meetingTimeSlot.start, zone), zone), end: isoIn(instantOfGraph(suggestion.meetingTimeSlot.end, zone), zone),
              free: ['you', ...known.filter((email) => availability.get(email.toLowerCase()) === 'free')],
              busy: known.filter((email) => availability.get(email.toLowerCase()) !== 'free'),
            };
          }).toSorted((a, b) => a.busy.length - b.busy.length || Date.parse(a.start) - Date.parse(b.start)).slice(0, limit);
          // someone Outlook couldn't see in any suggestion is a problem, not free
          const unknown = args.attendees.filter((email) => found.meetingTimeSuggestions.length > 0 && found.meetingTimeSuggestions.every((suggestion) => (suggestion.attendeeAvailability ?? []).every((a) => a.attendee?.emailAddress?.address?.toLowerCase() !== email.toLowerCase() || a.availability === 'unknown')));
          const problems = [
            ...unknown.map((email) => ({ email, problem: unseen(undefined) })),
            ...(found.meetingTimeSuggestions.length === 0 && found.emptySuggestionsReason !== null && found.emptySuggestionsReason !== undefined ? [{ email: 'everyone', problem: `Outlook found no time (${found.emptySuggestionsReason}).` }] : []),
          ];
          await told.looked(ctx, who(ctx), 'suggest_meeting_times', r, suggestions.length);
          return ctx.done({ suggestions, problems, ...accountOf(ctx.connection) });
        }),
      },
      create_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const start = timeOf(args.start, zone);
          if (start === undefined) { return ctx.invalid(badTime('start')); }
          const end = args.end === undefined ? endAfter(start) : timeOf(args.end, zone);
          if (end === undefined) { return ctx.invalid(badTime('end')); }
          if (('date' in start) !== ('date' in end)) { return ctx.invalid(mixed); }
          if (!(instantOfWhen(end, zone) > instantOfWhen(start, zone))) { return ctx.invalid(backwards); }
          check('create_event', args, undefined);
          const firstDate = 'date' in start ? start.date : start.dateTime.slice(0, 10);
          const recurrence = args.recurrence === undefined ? undefined : graphRecurrence(parseRule(args.recurrence), firstDate, zone, 'date' in start ? undefined : start.dateTime.slice(11, 19));
          const id = calendar.calendarFor(args.calendar);
          const made = await calendar.call((token) => api.create(token, id, { ...writeOf(args), ...timesOf(start, end, zone), ...(recurrence === undefined ? {} : { recurrence }) }, zone));
          ctx.log.info('outlook.created', { calendar: id, repeating: recurrence !== undefined });
          const value = eventOf(made, id, zone);
          await told.created(ctx, who(ctx), value.id, value, 'hub');
          return ctx.done(value);
        }),
        preview: (args, ctx) => preview('create_event', args, ctx),
      },
      update_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const moved = movedOf(args, zone);
          if ('problems' in moved) { return ctx.invalid(moved.problems); }
          const rule = args.recurrence === undefined ? undefined : parseRule(args.recurrence);
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id, zone));
          if (rule !== undefined && event.type !== 'seriesMaster' && event.type !== 'singleInstance' && (args.scope ?? 'this') === 'this') {
            return ctx.invalid([{ path: 'scope', message: 'A repeat rule belongs to the series: give scope series or following.' }]);
          }
          const was = eventOf(event, id, zone);
          check('update_event', args, was);
          const changed = await change(calendar, id, event, args.scope, (base) => {
            const firstDate = moved.start === undefined ? (base.recurrence?.range.startDate ?? base.start?.dateTime.slice(0, 10) ?? '') : 'date' in moved.start ? moved.start.date : moved.start.dateTime.slice(0, 10);
            const startTime = moved.start === undefined ? (base.isAllDay === true ? undefined : base.start?.dateTime.slice(11, 19)) : 'date' in moved.start ? undefined : moved.start.dateTime.slice(11, 19);
            return { ...writeOf(args, base.attendees ?? []), ...(rule === undefined ? {} : { recurrence: graphRecurrence(rule, firstDate, zone, startTime) }) };
          }, moved, zone);
          ctx.log.info('outlook.updated', { calendar: id, scope: args.scope ?? 'this' });
          const after = eventOf(changed, id, zone);
          await told.changed(ctx, who(ctx), after.id, was, after, 'hub', undefined, true);
          return ctx.done(after);
        }),
        preview: (args, ctx) => preview('update_event', args, ctx),
      },
      delete_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id, zone));
          const value = eventOf(event, id, zone);
          check('delete_event', args, value);
          await remove(calendar, id, event, args.scope, zone);
          ctx.log.info('outlook.deleted', { calendar: id, scope: args.scope ?? 'this' });
          await told.deleted(ctx, who(ctx), value.id, value, 'hub');
          return ctx.done({ deleted: true, title: value.title, told: toldBy('delete_event', args, value) });
        }),
        preview: (args, ctx) => preview('delete_event', args, ctx),
      },
      cancel_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id, zone));
          const value = eventOf(event, id, zone);
          check('cancel_event', args, value);
          const target = args.scope === 'series' ? seriesOf(event) ?? event.id : event.id;
          await calendar.call((token) => api.cancel(token, id, target, args.message));
          ctx.log.info('outlook.cancelled', { calendar: id, scope: args.scope ?? 'this' });
          await told.cancelled(ctx, who(ctx), value.id, value, 'hub');
          return ctx.done({ cancelled: true, title: value.title, told: toldBy('cancel_event', args, value) });
        }),
        preview: (args, ctx) => preview('cancel_event', args, ctx),
      },
      add_attendees: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id, zone));
          const was = eventOf(event, id, zone);
          check('add_attendees', args, was);
          const changed = await change(calendar, id, event, args.scope, (base) => {
            const had = base.attendees ?? [];
            const emails = [...had.flatMap((a) => (a.emailAddress?.address === null || a.emailAddress?.address === undefined ? [] : [a.emailAddress.address])), ...args.attendees];
            return { attendees: guestList([...new Map(emails.map((email) => [email.toLowerCase(), email])).values()], had, args.optional === true) };
          }, {}, zone);
          ctx.log.info('outlook.invited', { calendar: id, count: args.attendees.length });
          const after = eventOf(changed, id, zone);
          await told.guests(ctx, who(ctx), after.id, was, after, true);
          return ctx.done(after);
        }),
        preview: (args, ctx) => preview('add_attendees', args, ctx),
      },
      remove_attendees: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id, zone));
          const was = eventOf(event, id, zone);
          check('remove_attendees', args, was);
          const gone = new Set(args.attendees.map((email) => email.toLowerCase()));
          const missing = args.attendees.filter((email) => !(event.attendees ?? []).some((a) => a.emailAddress?.address?.toLowerCase() === email.toLowerCase()));
          if (missing.length > 0) { return ctx.invalid([{ path: 'attendees', message: `Not guests of this event: ${missing.join(', ')}.` }]); }
          const changed = await change(calendar, id, event, args.scope, (base) => {
            const kept = (base.attendees ?? []).filter((a) => !gone.has(a.emailAddress?.address?.toLowerCase() ?? ''));
            return { attendees: guestList(kept.flatMap((a) => (a.emailAddress?.address === null || a.emailAddress?.address === undefined ? [] : [a.emailAddress.address])), kept) };
          }, {}, zone);
          ctx.log.info('outlook.uninvited', { calendar: id, count: args.attendees.length });
          const after = eventOf(changed, id, zone);
          await told.guests(ctx, who(ctx), after.id, was, after, true);
          return ctx.done(after);
        }),
        preview: (args, ctx) => preview('remove_attendees', args, ctx),
      },
      respond_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => api.event(token, id, args.id, zone));
          const value = eventOf(event, id, zone);
          check('respond_event', args, value);
          const target = args.scope === 'series' ? seriesOf(event) ?? event.id : event.id;
          const answer = args.response === 'accept' ? 'accept' : args.response === 'decline' ? 'decline' : 'tentativelyAccept';
          await calendar.call((token) => api.respond(token, id, target, answer, args.comment, args.notify !== false));
          ctx.log.info('outlook.responded', { calendar: id, response: args.response });
          const response = args.response === 'accept' ? 'accepted' : args.response === 'decline' ? 'declined' : 'maybe';
          await told.answered(ctx, who(ctx), value.id, value, response, 'hub');
          return ctx.done({ response, title: value.title, told: toldBy('respond_event', args, value) });
        }),
        preview: (args, ctx) => preview('respond_event', args, ctx),
      },
    },
    // the hub signs the person in (fnloom Connect or its own Microsoft app) and keeps the tokens; with the fresh token
    // the calendars name the account and fill the settings pickers
    connect: { account: (request) => connector.account(request.token.token) },
    // the config page's checks (`configComponent.actions`): sent before there is a config, so they read the value sent
    // (a kept secret is the saved one, when there is one)
    actions: {
      check_client: async (input, ctx) => {
        const verdict = await checkOutlookClient(input, () => savedSecret(() => ctx.config), { fetch: deps.checkFetch ?? fetch, timeout: s.OUTLOOK_TIMEOUT });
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
        ctx.log.info('outlook.configured', { ownApp: clientOf(ctx.config) !== undefined, tenant: ctx.config.tenant ?? 'common' });
        return Promise.resolve();
      },
    },
  };
}
