/**
 * The Outlook Calendar implementation: every fn acts as the person whose connection the run carries (the hub picks it:
 * the caller's own, else one shared with them, and leaves out fns the person switched off or asks first where they
 * said so), and hands refreshed tokens back with `ctx.updateConnection`. Times are read and written in the person's
 * zone (`ctx.run.time.timeZone`). Its connect flow (`connect`) is what the hub's connect page drives.
 */
import type { FnError } from '@fnloom/core';
import type { FnCtx, FnTypes, Outcome, SystemImpl } from '@fnloom/sdk';
import type { EventValue, OutlookConfigValue, OutlookContract } from '../shared/index.ts';
import { CalendarSession, endAfter, eventOf, matches, timeOf, timesOf, graphTime, writeOf, type When } from './calendar.ts';
import { CalendarConnector } from './connector.ts';
import type { OutlookSettings } from './env.ts';
import { GraphProblem, type GraphApi, type GraphProblemCode, type OAuthClient } from './graph.ts';
import { instantIn, instantOfWall, zoneOr } from './zones.ts';

/** Everything the implementation is built from. */
export interface OutlookDeps {
  readonly settings: OutlookSettings;
  readonly api: GraphApi;
  readonly now: () => number;
}

/** The error class each Microsoft problem fails a run with. */
const PROBLEM_CLASS: Record<GraphProblemCode, FnError['class']> = {
  unauthorized: 'fatal', expired: 'fatal', forbidden: 'caller', 'not-found': 'caller', invalid: 'caller', busy: 'retry', network: 'retry', garbled: 'retry',
};

type OutlookCtx<T extends FnTypes> = FnCtx<T, OutlookConfigValue>;

/** Where a start or end is, for comparing them: a date's midnight in the zone, or the wall clock's instant. */
function instantOfWhen(when: When, zone: string): number {
  return 'date' in when ? instantOfWall(`${when.date}T00:00:00`, zone) ?? Date.parse(when.date) : instantOfWall(when.dateTime, when.timeZone) ?? Number.NaN;
}

/** The admin's own Entra app from the config, when both halves are set (older connections refresh with it). */
export function clientOf(config: OutlookConfigValue): OAuthClient | undefined {
  return config.clientId === undefined || config.clientSecret === undefined ? undefined : { clientId: config.clientId, clientSecret: config.clientSecret, ...(config.tenant === undefined ? {} : { tenant: config.tenant }) };
}

/** Build the implementation. */
export function createOutlookImpl(deps: OutlookDeps): SystemImpl<OutlookContract['defs']> {
  const s = deps.settings;

  /** Run fn code with the person's calendar, turning Microsoft's problems into failures and a missing connection into one. */
  async function withCalendar<T extends FnTypes>(ctx: OutlookCtx<T>, work: (calendar: CalendarSession, zone: string) => Promise<Outcome<T>>): Promise<Outcome<T>> {
    const connection = ctx.connection;
    if (connection === undefined) { return ctx.fail('caller', 'Your Outlook calendar isn\'t connected: connect it on the Outlook Calendar page first.', { code: 'not-connected' }); }
    try {
      const calendar = new CalendarSession({ api: deps.api, client: clientOf(ctx.config), connection, caller: ctx.run.user.id, now: deps.now, skew: s.OUTLOOK_REFRESH_SKEW, update: (update) => ctx.updateConnection(update.update) });
      return await work(calendar, zoneOr(ctx.run.time.timeZone));
    } catch (error) {
      if (!(error instanceof GraphProblem)) { throw error; }
      ctx.log.warn('outlook.graph.failed', { code: error.code });
      return ctx.fail(PROBLEM_CLASS[error.code], error.message, { code: error.code === 'expired' || error.code === 'unauthorized' ? 'reconnect' : error.code });
    }
  }

  /** Events from the calendars in a range, earliest first, cut to the limit; a search keeps only the events with its words. */
  async function eventsIn(calendar: CalendarSession, calendars: string[], range: { from: string; to: string; q?: string }, limit: number, zone: string): Promise<{ events: EventValue[]; more: boolean }> {
    const search = range.q === undefined ? {} : { match: matches(range.q), pageSize: s.OUTLOOK_SEARCH_PAGE, maxPages: s.OUTLOOK_SEARCH_PAGES };
    const pages = await Promise.all(calendars.map(async (id) => {
      const page = await calendar.call((token) => deps.api.events(token, id, { start: range.from, end: range.to, timeZone: zone, limit, ...search }));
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

  const badTime = (path: string) => [{ path, message: 'Give an ISO date-time with its offset (2026-11-08T09:00:00-05:00) or a date (2026-11-08).' }];
  const mixed = [{ path: 'end', message: 'Give the start and the end both as dates (all day) or both as date-times.' }];
  const backwards = [{ path: 'end', message: 'The end must be after the start (for all day, the day after the last day).' }];

  const connector = new CalendarConnector(deps.api, deps.now);
  return {
    fns: {
      list_events: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const range = rangeOf(args, 0, s.OUTLOOK_LIST_AHEAD, zone);
          if ('bad' in range) { return ctx.invalid(badTime(range.bad)); }
          return ctx.done(await eventsIn(calendar, calendar.calendarsFor(args.calendar), range, args.limit ?? s.OUTLOOK_LIMIT, zone));
        }),
      },
      search_events: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const range = rangeOf(args, s.OUTLOOK_SEARCH_BACK, s.OUTLOOK_SEARCH_AHEAD, zone);
          if ('bad' in range) { return ctx.invalid(badTime(range.bad)); }
          return ctx.done(await eventsIn(calendar, calendar.calendarsFor(args.calendar), { ...range, q: args.query }, args.limit ?? s.OUTLOOK_LIMIT, zone));
        }),
      },
      get_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          return ctx.done(eventOf(await calendar.call((token) => deps.api.event(token, id, args.id, zone)), id, zone));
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
          const id = calendar.calendarFor(args.calendar);
          const made = await calendar.call((token) => deps.api.create(token, id, { ...writeOf(args), ...timesOf(start, end, zone) }, zone));
          ctx.log.info('outlook.created', { calendar: id });
          return ctx.done(eventOf(made, id, zone));
        }),
      },
      update_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const start = args.start === undefined ? undefined : timeOf(args.start, zone);
          if (args.start !== undefined && start === undefined) { return ctx.invalid(badTime('start')); }
          const end = args.end === undefined ? undefined : timeOf(args.end, zone);
          if (args.end !== undefined && end === undefined) { return ctx.invalid(badTime('end')); }
          if (start !== undefined && end !== undefined) {
            if (('date' in start) !== ('date' in end)) { return ctx.invalid(mixed); }
            if (!(instantOfWhen(end, zone) > instantOfWhen(start, zone))) { return ctx.invalid(backwards); }
          }
          const times = {
            ...(start === undefined ? {} : { start: graphTime(start, zone), isAllDay: 'date' in start }),
            ...(end === undefined ? {} : { end: graphTime(end, zone) }),
          };
          const id = calendar.calendarFor(args.calendar);
          const changed = await calendar.call((token) => deps.api.update(token, id, args.id, { ...writeOf(args), ...times }, zone));
          ctx.log.info('outlook.updated', { calendar: id });
          return ctx.done(eventOf(changed, id, zone));
        }),
      },
      delete_event: {
        run: (args, ctx) => withCalendar(ctx, async (calendar, zone) => {
          const id = calendar.calendarFor(args.calendar);
          const event = await calendar.call((token) => deps.api.event(token, id, args.id, zone));
          await calendar.call((token) => deps.api.remove(token, id, args.id));
          ctx.log.info('outlook.deleted', { calendar: id });
          return ctx.done({ deleted: true, title: eventOf(event, id, zone).title });
        }),
      },
    },
    // the hub signs the person in (fnloom Connect or its own Microsoft app) and keeps the tokens; with the fresh token
    // the calendars name the account and fill the settings pickers
    connect: { account: (request) => connector.account(request.token.token) },
    lifecycle: {
      configured: (ctx) => {
        ctx.log.info('outlook.configured', { ownApp: clientOf(ctx.config) !== undefined, tenant: ctx.config.tenant ?? 'common' });
        return Promise.resolve();
      },
    },
  };
}
