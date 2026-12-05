/**
 * The Outlook Calendar system's contract (`shared/`): a per-person system over Microsoft Graph. Every person connects
 * their own Microsoft account (work, school or personal) on the "Outlook Calendar" page (the hub signs them in: through
 * fnloom Connect, or the hub's own Microsoft app, so no admin needs an Entra app of their own), picks the calendars to use, and chooses which fns are on, which ask before
 * acting, and who else may use the connection. Every fn acts as the person whose connection the run carries.
 */
import { ConnectDecl } from '@fnloom/core';
import { type Infer, type ValueOf, fn, g, system, type, wireType } from '@fnloom/sdk';

/** A calendar event, as the fns give it. */
export const Event = type({
  description: 'An Outlook calendar event: when it is, where, and who is coming.',
  shape: g.obj({
    id: g.text({ minLength: 1 }),
    /** The calendar it is on (`primary`, or a calendar id). */
    calendar: g.text({ minLength: 1 }),
    title: g.text(),
    /** An ISO date-time with its offset, or a date (`2026-11-08`) for an all-day event. */
    start: g.text(),
    /** For an all-day event, the day after its last day. */
    end: g.text(),
    allDay: g.bool(),
    location: g.optional(g.text()),
    description: g.optional(g.text()),
    /** Attendees' email addresses. */
    attendees: g.list(g.text()),
    organizer: g.optional(g.text()),
    /** The event's page in Outlook on the web. */
    link: g.optional(g.text()),
    /** `confirmed`, or `cancelled` for a meeting its organizer called off. */
    status: g.optional(g.text()),
    /** Set when the event repeats: the id of its whole series (this event is one occurrence of it, or the series itself). */
    seriesId: g.optional(g.text()),
  }),
  display: { label: 'Event', plural: 'Events', icon: 'calendar', color: '#0f6cbd', title: 'title', subtitle: 'start' },
});

/** A person's own settings for their connection: which calendars to read, and where new events go. */
export const ConnectionSettings = g.obj({
  calendars: g.field(g.optional(g.list(g.text({ minLength: 1 }))), { docs: 'The calendars the chat reads. Empty: your main calendar.' }),
  defaultCalendar: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Where new events go. Default: your main calendar.' }),
});

const when = (what: string) => g.field(g.optional(g.text({ minLength: 1 })), { docs: `${what}: an ISO date-time (2026-11-08T09:00:00-05:00) or a date.` });
const calendar = () => g.field(g.optional(g.text({ minLength: 1 })), { docs: 'The calendar id; your own calendars when absent.' });
const limit = () => g.optional(g.num({ min: 1, max: 250, whole: true }));

/** The fields an event is made or changed with. */
const eventFields = {
  description: g.optional(g.text()),
  location: g.optional(g.text()),
  attendees: g.field(g.optional(g.list(g.text({ minLength: 3 }))), { docs: 'Email addresses to invite.' }),
};

/** Events, earliest first. */
export const Events = g.obj({ events: g.list(Event.shape), more: g.field(g.bool(), { docs: 'More events matched than the limit.' }) });

const status = (active: string, done: string, failed: string) => ({
  active: { one: active, many: `${active} ({n})` },
  retry: { one: `${active} (again)`, many: `${active} ({n}, again)` },
  done: { one: done, many: `${done} ({n})` },
  failed: { one: failed, many: `${failed} ({n})` },
});

/** The contract's declarations, before its `connect` (which names these fns). */
const declared = system('outlook-calendar', {
  description: 'Each person connects their Outlook calendar (Microsoft 365 or Outlook.com); the chat can see their events and, as they allow, create, change and delete them.',
  about: [
    'The person\'s own Outlook calendar (Microsoft 365, Exchange Online or Outlook.com), once they have connected their Microsoft account to it (each person connects their own; a fn that says it needs a connection means they haven\'t yet, and they connect it on the Outlook Calendar page in the app\'s menu).',
    'Its fns read events (outlook-calendar/list_events for a time range, search_events by words, get_event by id) and change them (create_event, update_event, delete_event), which ask the person first unless they allowed them.',
    'A repeating event is listed once per occurrence, each with its own id and the `seriesId` of the whole series.',
    'Reach for it for what is on their calendar, finding a free time, and adding, moving or cancelling an appointment or meeting. It defines no fn kinds, and it does not remind anyone: Outlook\'s own reminders do that.',
  ].join(' '),
  // its API groups: the hub indexes its fns by them (`outlook-calendar/api`, `outlook-calendar/api.<group>`)
  groups: [
    { name: 'events', title: 'Events', description: 'Read the person\'s calendar: events in a range, a search, one event.' },
    { name: 'changes', title: 'Changes', description: 'Create, change and delete the person\'s events, as they allow.' },
  ],
  // the hosts it calls: Microsoft Graph, and the identity platform's token endpoint (refresh)
  grants: { hub: ['connections'], network: ['graph.microsoft.com', 'login.microsoftonline.com'] },
})
  .with({
    config: g.obj({
      clientId: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Only for calendars connected before the hub signed people in itself: the Microsoft Entra app (client) id they were made with. New connections sign in through the hub (fnloom Connect, or the hub\'s own Microsoft app in Settings › Sign-in apps).' }),
      clientSecret: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'That app\'s client secret.' }),
      tenant: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Who may connect: common (work, school and personal Microsoft accounts; the default), organizations (work and school accounts only), consumers (personal accounts only), or your directory\'s tenant id or domain (your organization only). It must match the account types the app allows.' }),
      hubUrl: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'No longer needed: the hub signs people in at its own address.' }),
    }),
    types: { Event },
    fns: {
      list_events: fn({
        group: 'events',
        description: 'List the person\'s Outlook calendar events in a time range (the next 7 days by default), earliest first. A repeating event appears once per occurrence in the range.',
        instructions: 'Use it for "what is on today / this week" and to find a free time. Give times with the person\'s UTC offset (from the `<local_time>` block in their message); a date alone means its whole day in the person\'s time zone. Times come back in the person\'s time zone, with its offset. Use outlook-calendar/search_events to find events by words instead of listing a long range. `more: true` means more events matched than `limit`. Each event has an `id` for get_event, update_event and delete_event; an occurrence of a repeating event also has the `seriesId` of its series.',
        args: g.obj({ from: when('From'), to: when('Until'), calendar: calendar(), limit: limit() }),
        returns: Events,
        examples: [
          { args: {}, note: 'The next 7 days.' },
          { args: { from: '2026-11-10', to: '2026-11-11' }, note: 'One day.' },
          { args: { from: '2026-11-10T13:00:00-05:00', to: '2026-11-10T18:00:00-05:00', limit: 20 }, note: 'An afternoon.' },
        ],
        effects: { mode: 'read' },
        status: status('Reading your calendar…', 'Read your calendar', 'Reading your calendar failed'),
        tags: ['read', 'calendar'],
      }),
      search_events: fn({
        group: 'events',
        description: 'Find the person\'s Outlook calendar events by words (title, description, location, attendees and organizer), from a month ago to a year ahead by default. An event matches when it has every word.',
        instructions: 'Use a few distinctive words ("standup", a person\'s name or email), not a sentence: every word must appear in the event. Narrow with from and to when the person says when; a wide range is slower to search. Use the `id` of a hit with outlook-calendar/get_event, update_event or delete_event. No hits means no event matched those words in that range, not that the calendar is empty.',
        args: g.obj({ query: g.text({ minLength: 1 }), from: when('From'), to: when('Until'), calendar: calendar(), limit: limit() }),
        returns: Events,
        examples: [{ args: { query: 'standup' } }, { args: { query: 'Ada', from: '2026-11-01', to: '2026-12-31' }, note: 'Meetings with Ada this year.' }],
        effects: { mode: 'read' },
        status: status('Searching your calendar for {args.query}…', 'Searched your calendar for {args.query}', 'Searching your calendar failed'),
        tags: ['read', 'calendar'],
      }),
      get_event: fn({
        group: 'events',
        description: 'One Outlook calendar event by its id: its title, times, place, description, guests and link.',
        instructions: 'Use the id from list_events or search_events, with the same calendar when the event is not on the person\'s own calendars. A `seriesId` gives the repeating series itself, timed as its first occurrence.',
        args: g.obj({ id: g.text({ minLength: 1 }), calendar: calendar() }),
        returns: Event.shape,
        examples: [{ args: { id: 'AAMkAGI2TGuLAAA=' } }],
        effects: { mode: 'read' },
        status: status('Reading an event…', 'Read {output.title}', 'Reading the event failed'),
        tags: ['read', 'calendar'],
      }),
      create_event: fn({
        group: 'changes',
        description: 'Add an event to the person\'s Outlook calendar. Without an end it lasts an hour (or the day, for a date). Attendees get an invitation from Outlook.',
        instructions: 'Say what you will add before you add it; it may wait for the person\'s approval, so say it is added only once the result comes back. Use the person\'s UTC offset (from `<local_time>`); give a date as start for an all-day event, and a date as end for one that lasts several days (the day after its last day). Invite attendees only when the person named them, by email; never guess an address. It adds one event, not a repeating one, and it does not send the person a reminder.',
        examples: [
          { args: { title: 'Design review', start: '2026-11-12T15:30:00-05:00', end: '2026-11-12T16:15:00-05:00', location: '12 High St' } },
          { args: { title: 'Team offsite', start: '2026-12-02' }, note: 'All day.' },
          { args: { title: 'Planning', start: '2026-11-13T10:00:00-05:00', attendees: ['ada@example.com'] }, note: 'An hour, with one guest invited.' },
        ],
        effects: { mode: 'write' },
        args: g.obj({ title: g.text({ minLength: 1 }), start: g.field(g.text({ minLength: 1 }), { docs: 'An ISO date-time with offset, or a date for all day.' }), end: when('Ends'), calendar: calendar(), ...eventFields }),
        returns: Event.shape,
        status: status('Adding {args.title}…', 'Added {output.title}', 'Adding {args.title} failed'),
        tags: ['write', 'calendar'],
      }),
      update_event: fn({
        group: 'changes',
        description: 'Change an Outlook calendar event by its id: only the fields given change. Gives the event as it is now. Attendees are sent the update.',
        instructions: 'Find the event first (outlook-calendar/search_events) and say what will change; it may wait for the person\'s approval. Move an event by giving both start and end (both dates for all day, or both date-times); leave out every field that stays. Giving attendees replaces the whole guest list, so include the ones who stay. For a repeating event, the id of one occurrence changes only that occurrence; its `seriesId` changes every occurrence: ask the person which they mean.',
        examples: [
          { args: { id: 'AAMkAGI2TGuLAAA=', start: '2026-11-12T16:00:00-05:00', end: '2026-11-12T16:45:00-05:00' }, note: 'Moved half an hour later.' },
          { args: { id: 'AAMkAGI2TGuLAAA=', location: 'Room 4' } },
        ],
        effects: { mode: 'write' },
        args: g.obj({ id: g.text({ minLength: 1 }), calendar: calendar(), title: g.optional(g.text({ minLength: 1 })), start: when('Starts'), end: when('Ends'), ...eventFields }),
        returns: Event.shape,
        status: status('Changing an event…', 'Changed {output.title}', 'Changing the event failed'),
        tags: ['write', 'calendar'],
      }),
      delete_event: fn({
        group: 'changes',
        description: 'Delete an Outlook calendar event by its id. Gives whether it was deleted and its title.',
        instructions: 'Only when the person asked for it, naming the event: find it first and say which one you will delete. For a meeting the person organized, attendees are sent a cancellation. For a repeating event, the id of one occurrence deletes only that occurrence; its `seriesId` deletes every occurrence: ask the person which they mean.',
        examples: [{ args: { id: 'AAMkAGI2TGuLAAA=' }, result: { deleted: true, title: 'Design review' } }],
        effects: { mode: 'delete' },
        args: g.obj({ id: g.text({ minLength: 1 }), calendar: calendar() }),
        returns: g.obj({ deleted: g.bool(), title: g.text() }),
        status: status('Deleting an event…', 'Deleted {output.title}', 'Deleting the event failed'),
        tags: ['write', 'calendar'],
      }),
    },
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
 * makes, the person's settings, and each fn's default switches: reading is on and acts without asking, creating and
 * changing ask first, deleting is off until the person turns it on.
 */
const parsedConnect = ConnectDecl.parse({
  title: 'Outlook Calendar',
  description: 'Connect your Outlook calendar (Microsoft 365 or Outlook.com) so the chat can see your events and, as you allow, add and change them.',
  icon: 'calendar',
  // the hub signs the person in to Microsoft itself (fnloom Connect, or its own Microsoft app) and hands each run a fresh token
  how: { flow: 'provider', provider: 'microsoft', scopes: ['Calendars.ReadWrite'] },
  settings: wireType(ConnectionSettings),
  fns: {
    list_events: { on: true, ask: false },
    search_events: { on: true, ask: false },
    get_event: { on: true, ask: false },
    create_event: { on: true, ask: true },
    update_event: { on: true, ask: true },
    delete_event: { on: false, ask: true },
  } satisfies Record<OutlookFn, { on: boolean; ask: boolean }>,
});
if (parsedConnect.how.flow !== 'provider') throw new Error('outlook-calendar signs in through the hub');
/** Typed as a sign-in the hub makes, so the implementation needs only the account hook. */
export const OUTLOOK_CONNECT = { ...parsedConnect, how: parsedConnect.how };

/** The Outlook Calendar system's contract: its fns, and the per-person `connect` they act through. */
export const outlookCalendar = declared.with({ connect: OUTLOOK_CONNECT });

/** The contract's type. */
export type OutlookContract = typeof outlookCalendar;
