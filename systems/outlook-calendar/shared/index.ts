/**
 * The Outlook Calendar system's contract (`shared/`): a per-person system over Microsoft Graph. Every person connects
 * their own Microsoft account (work, school or personal) on the "Outlook Calendar" page (the hub signs them in: through
 * fnloom Connect, or the hub's own Microsoft app, so no admin needs an Entra app of their own), picks the calendars to
 * use, and chooses which fns are on and who else may use the connection. Every fn acts as the person whose connection
 * the run carries. Its fns are the calendar kit's (`@fnloom/calendar-kit/shapes`), the same as google-calendar's, in
 * Outlook's words.
 */
import { ClientCheck, MachineSettings } from '@fnloom/calendar-kit/config';
import { CALENDAR_DEFAULTS, CALENDAR_GROUPS, calendarFns, eventShape, eventsOf, signInScopes, type ServiceWords } from '@fnloom/calendar-kit/shapes';
import { calendarSyncWords, eventRecordType } from '@fnloom/calendar-kit/sync';
import { ConnectDecl } from '@fnloom/core';
import { type Infer, type ValueOf, action, g, hub, store, system, type, wireType } from '@fnloom/sdk';
import { SYNC_DEFAULTS, SYNC_GROUP, syncEvents, syncFns, syncKind } from '@fnloom/sdk/sync';
import { calendarEvents } from '@fnloom/calendar-kit/events';

/**
 * The delegated permission every sign-in asks Microsoft for: read and write the person's calendars (events, answers,
 * cancelling, their own and other people's free/busy with `getSchedule`). What fnloom Connect allows today, so signing
 * in through fnloom.com stays offered.
 */
export const CALENDAR_BASE_SCOPES = ['Calendars.ReadWrite'] as const;

/**
 * The extra: read calendars shared with the person (`findMeetingTimes`, for `suggest_meeting_times`). Asked of the
 * hub's own Microsoft app; through fnloom.com only once fnloom Connect allows it.
 */
export const CALENDAR_EXTRA_SCOPES = ['Calendars.Read.Shared'] as const;

/** Every permission the calendar can use. */
export const CALENDAR_SCOPES = [...CALENDAR_BASE_SCOPES, ...CALENDAR_EXTRA_SCOPES] as const;

/** A calendar event, as the fns give it (the calendar kit's shape, the same in google-calendar). */
export const Event = type({
  description: 'An Outlook calendar event: when it is, where, who is coming and how each answered, how it repeats, and its video call.',
  shape: eventShape(),
  display: { label: 'Event', plural: 'Events', icon: 'calendar', color: '#0f6cbd', title: 'title', subtitle: 'start' },
});

/** A person's own settings for their connection: which calendars to read, and where new events go. */
export const ConnectionSettings = g.obj({
  calendars: g.field(g.optional(g.list(g.text({ minLength: 1 }))), { docs: 'The calendars the chat reads. Empty: your main calendar.' }),
  defaultCalendar: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Where new events go. Default: your main calendar.' }),
});

/** Events, earliest first. */
export const Events = eventsOf(Event.shape);

/** Calendar sync's words: a scope is one of the person's calendars. */
export const CALENDAR_SYNC_WORDS = calendarSyncWords({ system: 'outlook-calendar', service: 'Outlook calendar' });

/** An event calendar sync keeps: the person's own record, searched by words and meaning. */
export const CalendarEvent = type(eventRecordType('Outlook calendar'));

/** How Outlook differs, in the shared fns' words. */
const OUTLOOK_WORDS: ServiceWords = {
  system: 'outlook-calendar',
  service: 'Outlook calendar',
  idExample: 'AAMkAGI2TGuLAAA=',
  tells: 'Outlook sends the guests the invitation, update or cancellation.',
  quiet: 'Outlook always tells the guests of a meeting the person organizes, so `notify` false is refused when there are guests to tell.',
  othersFrom: 'It works for work and school accounts (Microsoft 365), for people in the same organization or who share their calendars; not for personal Outlook.com accounts.',
  words: 'every word must appear in the title, description, location or people',
};

/** The contract's declarations, before its `connect` (which names these fns). */
const declared = system('outlook-calendar', {
  description: 'Each person connects their Outlook calendar (Microsoft 365 or Outlook.com); the chat can see their events and free time and, asking them first, create, change, cancel and delete events, invite guests and answer invitations.',
  about: [
    'The person\'s own Outlook calendar (Microsoft 365, Exchange Online or Outlook.com), once they have connected their Microsoft account to it (each person connects their own; a fn that says it needs a connection means they haven\'t yet, and they connect it on the Outlook Calendar page in the app\'s menu).',
    'Its fns read events (outlook-calendar/list_events for a time range, search_events by words, guest, organizer or calendar, get_event by id, list_calendars), find time (find_free_time for the person, availability for other people\'s free/busy, suggest_meeting_times for everyone), and change them (create_event, once or repeating; update_event; delete_event; cancel_event with a message to the guests; add_attendees and remove_attendees; respond_event to accept, decline or answer maybe).',
    'Every change asks the person first, on a card that says who Outlook will tell; a change to a repeating event says which occurrences (this one, the whole series, or this and following).',
    'A person may connect several accounts (work and personal): every fn takes `account` (its email, or the person\'s name for it from list_accounts), only when the person names one; without it the fn uses their default account.',
    'Sync (each person turns it on): outlook-calendar/sync_on keeps a copy of some calendars as the person\'s own Calendar event records on this hub (a year back and two ahead by default), kept up to date every few minutes in the background, searchable by words and meaning (hub records_find); sync_status, sync_pause, sync_resume, sync_off (keeps a frozen copy), sync_now, sync_start_over and sync_delete_records manage it.',
    'A repeating event is listed once per occurrence, each with its own id and the `seriesId` of the whole series. It defines no fn kinds, and it does not remind anyone: Outlook\'s own reminders do that.',
  ].join(' '),
  // its API groups: the hub indexes its fns by them (`outlook-calendar/api`, `outlook-calendar/api.<group>`)
  groups: [...CALENDAR_GROUPS, SYNC_GROUP],
  // the hosts it calls: Microsoft Graph, and the identity platform's token endpoint (refresh)
  // sync: records (the copy), runs (the background sync as each person) and fns_save (their background fn); events:
  // what happens to the person's calendar and its sync
  grants: { hub: ['connections', 'data', 'runs', 'fns', 'events'], calls: [hub.fns.fns_save.name], network: ['graph.microsoft.com', 'login.microsoftonline.com'] },
  // the client secret is sealed by the hub and never shown again
  configSecrets: ['clientSecret'],
  // its config page (client/OutlookCalendarConfig.vue): how people sign in, the older connections' Entra app with a
  // check that Microsoft knows it, who may connect, and the machine's tunables
  configComponent: { component: 'OutlookCalendarConfig', mode: 'replace', actions: ['check_client', 'machine'] },
})
  .with({
    config: g.obj({
      clientId: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Only for calendars connected before the hub signed people in itself: the Microsoft Entra app (client) id they were made with. New connections sign in through the hub (fnloom Connect, or the hub\'s own Microsoft app in Settings › Sign-in apps).' }),
      clientSecret: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'That app\'s client secret.' }),
      tenant: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Who may connect: common (work, school and personal Microsoft accounts; the default), organizations (work and school accounts only), consumers (personal accounts only), or your directory\'s tenant id or domain (your organization only). It must match the account types the app allows.' }),
      hubUrl: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'No longer needed: the hub signs people in at its own address.' }),
      syncMaxMegabytes: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'The most room one person\'s synced calendars may take on this hub, in MB (default: no limit). A sync at the limit keeps following changes but copies no more.' }),
    }),
    // the config page's checks (`configComponent.actions`): sent by an admin before there is a config
    actions: {
      check_client: action({
        description: 'Ask Microsoft whether it knows an Entra app and its secret in a tenant (a refresh with a token that can\'t be real, so nothing is granted), for the config page. A secret sent as the hub\'s kept marker is the saved one.',
        input: g.obj({ clientId: g.text({ minLength: 1 }), clientSecret: g.text({ minLength: 1 }), tenant: g.optional(g.text({ minLength: 1 })) }),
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
    fns: { ...calendarFns(Event.shape, OUTLOOK_WORDS), ...syncFns(CALENDAR_SYNC_WORDS) },
    store: store({ description: 'Calendar sync\'s state: each synced calendar\'s settings, delta link and progress, and which record each synced event is.' }),
  });

/** The fns that act as the person, by local name. */
export type OutlookFn = Extract<keyof typeof declared.defs.fns, string>;
/** An event. */
export type EventValue = ValueOf<typeof Event>;
/** A person's settings. */
export type ConnectionSettingsValue = Infer<typeof ConnectionSettings>;
/** The system's config. */
export type OutlookConfigValue = Infer<typeof declared.defs.config>;

/**
 * The system's `connect` declaration (manifest `connect`): the "Outlook Calendar" page, a Microsoft sign-in the hub
 * makes, the person's settings, and each fn's default switches (the calendar kit's): reading is on and acts without
 * asking; every change is on (deleting too) and asks first, on a card saying who Outlook will tell.
 */
const parsedConnect = ConnectDecl.parse({
  title: 'Outlook Calendar',
  description: 'Connect your Outlook calendar (Microsoft 365 or Outlook.com) so the chat can see your events and free time and, asking you first, add and change them.',
  icon: 'calendar',
  // the hub signs the person in to Microsoft itself (fnloom Connect, or its own Microsoft app) and hands each run a fresh token
  // the extras only where they can't cost the fnloom.com sign-in (`signInScopes`)
  how: { flow: 'provider', provider: 'microsoft', ...signInScopes(CALENDAR_BASE_SCOPES, CALENDAR_EXTRA_SCOPES) },
  settings: wireType(ConnectionSettings),
  fns: { ...CALENDAR_DEFAULTS, ...SYNC_DEFAULTS } satisfies Record<OutlookFn, { on: boolean; ask: boolean }>,
});
if (parsedConnect.how.flow !== 'provider') throw new Error('outlook-calendar signs in through the hub');
/** Typed as a sign-in the hub makes, so the implementation needs only the account hook. */
export const OUTLOOK_CONNECT = { ...parsedConnect, how: parsedConnect.how };

/** The Outlook Calendar system's contract: its fns, and the per-person `connect` they act through. */
export const outlookCalendar = declared.with({ connect: OUTLOOK_CONNECT });

/** The contract's type. */
export type OutlookContract = typeof outlookCalendar;
