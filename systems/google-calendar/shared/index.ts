/**
 * The Google Calendar system's contract (`shared/`): a per-person system. Every person connects their own Google
 * account on the "Calendar" page (the hub signs them in: through fnloom Connect, or the hub's own Google client, so
 * no admin needs a Google client of their own), picks the calendars to use, and chooses which fns are on and who else
 * may use the connection. Every fn acts as the person whose connection the run carries. Its fns are the calendar
 * kit's (`@fnloom/calendar-kit/shapes`), the same as outlook-calendar's, in Google's words.
 */
import { ClientCheck, MachineSettings } from '@fnloom/calendar-kit/config';
import { CALENDAR_DEFAULTS, CALENDAR_GROUPS, calendarFns, eventShape, eventsOf, signInScopes, type ServiceWords } from '@fnloom/calendar-kit/shapes';
import { calendarSyncWords, eventRecordType } from '@fnloom/calendar-kit/sync';
import { ConnectDecl } from '@fnloom/core';
import { type Infer, type ValueOf, action, g, hub, store, system, type, wireType } from '@fnloom/sdk';
import { SYNC_DEFAULTS, SYNC_GROUP, syncEvents, syncFns, syncKind } from '@fnloom/sdk/sync';
import { calendarEvents } from '@fnloom/calendar-kit/events';

/**
 * The scopes every sign-in asks Google for: the calendar list, and the events (read, add, change, delete, answer
 * invitations). What fnloom Connect allows today, so signing in through fnloom.com stays offered.
 */
export const CALENDAR_BASE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events',
] as const;

/**
 * The extra: the free/busy of calendars the person can see (other people's, for `availability` and
 * `suggest_meeting_times`). Asked of the hub's own Google app; through fnloom.com only once fnloom Connect allows it.
 */
export const CALENDAR_EXTRA_SCOPES = ['https://www.googleapis.com/auth/calendar.events.freebusy'] as const;

/** Every scope the calendar can use. */
export const CALENDAR_SCOPES = [...CALENDAR_BASE_SCOPES, ...CALENDAR_EXTRA_SCOPES] as const;

/** A calendar event, as the fns give it (the calendar kit's shape, the same in outlook-calendar). */
export const Event = type({
  description: 'A Google Calendar event: when it is, where, who is coming and how each answered, how it repeats, and its video call.',
  shape: eventShape(),
  display: { label: 'Event', plural: 'Events', icon: 'calendar', color: '#1a73e8', title: 'title', subtitle: 'start' },
});

/** A person's own settings for their connection: which calendars to read, and where new events go. */
export const ConnectionSettings = g.obj({
  calendars: g.field(g.optional(g.list(g.text({ minLength: 1 }))), { docs: 'The calendars the chat reads. Empty: your primary calendar.' }),
  defaultCalendar: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Where new events go. Default: your primary calendar.' }),
});

/** Calendar sync's words: a scope is one of the person's calendars. */
export const CALENDAR_SYNC_WORDS = calendarSyncWords({ system: 'google-calendar', service: 'Google Calendar' });

/** An event calendar sync keeps: the person's own record, searched by words and meaning. */
export const CalendarEvent = type(eventRecordType('Google Calendar'));

/** Events, earliest first. */
export const Events = eventsOf(Event.shape);

/** How Google Calendar differs, in the shared fns' words. */
const GOOGLE_WORDS: ServiceWords = {
  system: 'google-calendar',
  service: 'Google Calendar',
  idExample: '5f2k9q8h1v0c3m7n',
  tells: 'Google emails the guests about it unless `notify` is false.',
  quiet: 'With `notify` false the change is made without emailing anyone.',
  othersFrom: 'It sees the calendars of people in the person\'s Google Workspace organization, and of others who share their free/busy with them.',
  words: 'Google matches them in the title, description, location and guests',
};

/** The contract's declarations, before its `connect` (which names these fns). */
const declared = system('google-calendar', {
  description: 'Each person connects their Google Calendar; the chat can see their events and free time and, asking them first, create, change, cancel and delete events, invite guests and answer invitations.',
  about: [
    'The person\'s own Google Calendar, once they have connected their Google account to it (each person connects their own; a fn that says it needs a connection means they haven\'t yet, and they connect it on the Calendar page in the app\'s menu).',
    'Its fns read events (google-calendar/list_events for a time range, search_events by words, guest, organizer or calendar, get_event by id, list_calendars), find time (find_free_time for the person, availability for other people\'s free/busy, suggest_meeting_times for everyone), and change them (create_event, once or repeating; update_event; delete_event; cancel_event with a message to the guests; add_attendees and remove_attendees; respond_event to accept, decline or answer maybe).',
    'Every change asks the person first, on a card that says who Google will email; a change to a repeating event says which occurrences (this one, the whole series, or this and following).',
    'A person may connect several accounts (work and personal): every fn takes `account` (its email, or the person\'s name for it from list_accounts), only when the person names one; without it the fn uses their default account.',
    'Sync (each person turns it on): google-calendar/sync_on keeps a copy of some calendars as the person\'s own Calendar event records on this hub (a year back and two ahead by default), kept up to date every few minutes in the background, searchable by words and meaning (hub records_find); sync_status, sync_pause, sync_resume, sync_off (keeps a frozen copy), sync_now, sync_start_over and sync_delete_records manage it.',
    'A repeating event is listed once per occurrence, each with its own id and the `seriesId` of the whole series. It defines no fn kinds, and it does not remind anyone: Google Calendar\'s own notifications do that.',
  ].join(' '),
  // its API groups: the hub indexes its fns by them (`google-calendar/api`, `google-calendar/api.<group>`)
  groups: [...CALENDAR_GROUPS, SYNC_GROUP],
  // the hosts it calls: the Calendar API, and Google's token and account endpoints (refresh, revoke, who signed in);
  // sync: records (the copy), runs (the background sync as each person) and fns_save (their background fn); events:
  // what happens to the person's calendar and its sync
  grants: { hub: ['connections', 'data', 'runs', 'fns', 'events'], calls: [hub.fns.fns_save.name], network: ['www.googleapis.com', 'oauth2.googleapis.com', 'openidconnect.googleapis.com'] },
  // the client secret is sealed by the hub and never shown again
  configSecrets: ['clientSecret'],
  // its config page (client/GoogleCalendarConfig.vue): how people sign in, the older connections' Google app with a
  // check that Google knows it, and the machine's tunables
  configComponent: { component: 'GoogleCalendarConfig', mode: 'replace', actions: ['check_client', 'machine'] },
})
  .with({
    config: g.obj({
      clientId: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Only for calendars connected before the hub signed people in itself: the Google OAuth client id they were made with. New connections sign in through the hub (fnloom Connect, or the hub\'s own Google client, FNLOOM_OAUTH_GOOGLE_CLIENT_ID).' }),
      clientSecret: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'That OAuth client\'s secret.' }),
      hubUrl: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'No longer needed: the hub signs people in at its own address.' }),
      syncMaxMegabytes: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'The most room one person\'s synced calendars may take on this hub, in MB (default: no limit). A sync at the limit keeps following changes but copies no more.' }),
    }),
    // the config page's checks (`configComponent.actions`): sent by an admin before there is a config
    actions: {
      check_client: action({
        description: 'Ask Google whether it knows an OAuth client and its secret (a refresh with a token that can\'t be real, so nothing is granted), for the config page. A secret sent as the hub\'s kept marker is the saved one.',
        input: g.obj({ clientId: g.text({ minLength: 1 }), clientSecret: g.text({ minLength: 1 }) }),
        returns: ClientCheck,
      }),
      machine: action({
        description: 'The tunables set on the machine this system runs on (timeouts, retries, how far lists look), for the config page to show.',
        input: g.obj({}),
        returns: MachineSettings,
      }),
    },
    types: { Event, CalendarEvent },
    // what happens to the person's calendar (the calendar kit's events, `*/event.created` across both calendars) and to its sync
    events: { ...calendarEvents, ...syncEvents },
    kinds: { sync: syncKind(CALENDAR_SYNC_WORDS) },
    fns: { ...calendarFns(Event.shape, GOOGLE_WORDS), ...syncFns(CALENDAR_SYNC_WORDS) },
    store: store({ description: 'Calendar sync\'s state: each synced calendar\'s settings, sync token and progress, and which record each synced event is.' }),
  });

/** The fns that act as the person, by local name. */
export type CalendarFn = Extract<keyof typeof declared.defs.fns, string>;
/** An event. */
export type EventValue = ValueOf<typeof Event>;
/** A person's settings. */
export type ConnectionSettingsValue = Infer<typeof ConnectionSettings>;
/** The system's config. */
export type CalendarConfigValue = Infer<typeof declared.defs.config>;

/**
 * The system's `connect` declaration (manifest `connect`): the "Calendar" page, a Google sign-in the hub makes, the
 * person's settings, and each fn's default switches (the calendar kit's): reading is on and acts without asking; every
 * change is on (deleting too) and asks first, on a card saying who Google will email.
 */
const parsedConnect = ConnectDecl.parse({
  title: 'Calendar',
  description: 'Connect your Google Calendar so the chat can see your events and free time and, asking you first, add and change them.',
  icon: 'calendar',
  // the hub signs the person in to Google itself (fnloom Connect, or its own Google client) and hands each run a fresh token
  // the extras only where they can't cost the fnloom.com sign-in (`signInScopes`)
  how: { flow: 'provider', provider: 'google', ...signInScopes(CALENDAR_BASE_SCOPES, CALENDAR_EXTRA_SCOPES) },
  settings: wireType(ConnectionSettings),
  fns: { ...CALENDAR_DEFAULTS, ...SYNC_DEFAULTS } satisfies Record<CalendarFn, { on: boolean; ask: boolean }>,
});
if (parsedConnect.how.flow !== 'provider') throw new Error('google-calendar signs in through the hub');
/** Typed as a sign-in the hub makes, so the implementation needs no connect code of its own. */
export const CALENDAR_CONNECT = { ...parsedConnect, how: parsedConnect.how };

/** The Google Calendar system's contract: its fns, and the per-person `connect` they act through. */
export const googleCalendar = declared.with({ connect: CALENDAR_CONNECT });

/** The contract's type. */
export type CalendarContract = typeof googleCalendar;
