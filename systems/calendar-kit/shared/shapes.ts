/**
 * The one fn shape both calendar systems give the model (google-calendar and outlook-calendar): the `Event` fields,
 * calendars, free time, and every fn's args, returns, examples and words, made by `calendarFns` for each service so the
 * model sees the same fns with the same args in both, each saying what its own service does differently. Each system
 * maps these to its service's API in its own `server/`.
 */
import { ProviderConnect, SENDS_TAG } from '@fnloom/core';
import { type GinType, type Infer, accountArg, fn, g } from '@fnloom/sdk';

/** How a person answered an invitation: `organizer` for their own meeting, `none` when they haven't answered. */
export const RESPONSES = ['organizer', 'accepted', 'maybe', 'declined', 'none'] as const;
export type Response = typeof RESPONSES[number];
/** Which occurrences of a repeating event a change is for. */
export const SCOPES = ['this', 'series', 'following'] as const;
export type Scope = typeof SCOPES[number];

/** One guest of an event, with their answer. */
export const Attendee = g.obj({
  email: g.text(),
  name: g.optional(g.text()),
  response: g.field(g.enum(RESPONSES), { docs: 'Their answer: accepted, maybe, declined, none (not yet), or organizer.' }),
  optional: g.field(g.optional(g.bool()), { docs: 'Invited as optional.' }),
});

/** The fields of an event, as both systems give it. */
export function eventShape() {
  return g.obj(eventFields());
}

/** An event's fields (the synced record's shape builds on them). */
export function eventFields() {
  return {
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
    attendees: g.field(g.list(Attendee), { docs: 'The guests and how each answered.' }),
    organizer: g.optional(g.text()),
    myResponse: g.field(g.optional(g.enum(RESPONSES)), { docs: 'How the person answered: organizer (their own meeting), accepted, maybe, declined or none.' }),
    /** The event's page in the service. */
    link: g.optional(g.text()),
    /** `confirmed`, `tentative`, or `cancelled` for a meeting its organizer called off. */
    status: g.optional(g.text()),
    seriesId: g.field(g.optional(g.text()), { docs: 'Set when the event repeats: the id of the whole series (this is one occurrence of it, or the series itself).' }),
    recurrence: g.field(g.optional(g.text()), { docs: 'The series\' repeat rule (RRULE), on the series itself.' }),
    reminders: g.field(g.optional(g.list(g.obj({ minutes: g.num({ min: 0, whole: true }), method: g.optional(g.text()) }))), { docs: 'Reminders before the start, in minutes; absent: the calendar\'s defaults.' }),
    conference: g.field(g.optional(g.obj({ link: g.text(), provider: g.optional(g.text()) })), { docs: 'The video call to join (Google Meet, Microsoft Teams…).' }),
  };
}

/** An event's value. */
export type CalendarEvent = Infer<ReturnType<typeof eventShape>>;
/** An attendee's value. */
export type AttendeeValue = Infer<typeof Attendee>;

/** One of the person's calendars. */
export const CalendarInfo = g.obj({
  id: g.field(g.text(), { docs: 'What `calendar` args take (`primary` for the main one).' }),
  name: g.text(),
  primary: g.bool(),
  canEdit: g.field(g.bool(), { docs: 'Whether events can be added to it and changed.' }),
  used: g.field(g.bool(), { docs: 'One the chat reads when no calendar is named (chosen on the connection\'s page).' }),
  color: g.optional(g.text()),
  timeZone: g.optional(g.text()),
});
export type CalendarInfoValue = Infer<typeof CalendarInfo>;

/** A span of time, as ISO date-times in the person's zone. */
export const TimeSpan = g.obj({ start: g.text(), end: g.text() });

const when = (what: string) => g.field(g.optional(g.text({ minLength: 1 })), { docs: `${what}: an ISO date-time (2026-11-08T09:00:00-05:00) or a date.` });
const calendar = () => g.field(g.optional(g.text({ minLength: 1 })), { docs: 'The calendar id (from list_calendars); your own calendars when absent.' });
const limit = () => g.optional(g.num({ min: 1, max: 250, whole: true }));
const id = () => g.field(g.text({ minLength: 1 }), { docs: 'The event\'s id, from list_events, search_events or get_event.' });
const emails = (docs: string) => g.field(g.list(g.text({ minLength: 3 }), { minLength: 1, maxLength: 50 }), { docs });
const scope = () => g.field(g.optional(g.enum(SCOPES)), { docs: 'For an occurrence of a repeating event: this (default) only this one, series every occurrence, following this one and every later one.' });
const notify = (docs: string) => g.field(g.optional(g.bool()), { docs });
const recurrence = () => g.field(g.optional(g.text({ minLength: 10 })), { docs: 'A repeat rule (RRULE): RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10. FREQ is DAILY, WEEKLY, MONTHLY or YEARLY; add INTERVAL, BYDAY (MO…SU, or 2TU / -1FR for monthly), BYMONTHDAY, BYMONTH, and COUNT or UNTIL (20261231).' });
const dayClock = (what: string, at: string) => g.field(g.optional(g.text({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' })), { docs: `${what} of the working day, a 24-hour clock in the person's zone (default ${at}).` });
const minutes = (docs: string) => g.field(g.optional(g.num({ min: 5, max: 1_440, whole: true })), { docs });

/**
 * A fn's args with the account it acts as (`account`, the SDK's `accountArg`): a person may connect several Google or
 * Microsoft accounts, and the hub picks the one the call names (its email, their name for it, or its id), else their
 * default. Every calendar fn takes it (`connectAccount`).
 */
function withAccount<const P extends Parameters<typeof g.obj>[0]>(fields: P) {
  return g.obj({ ...fields, account: accountArg() });
}

/** How every calendar fn names its account: the `account` arg. */
const ACCOUNT = { arg: 'account' } as const;

/** One of the person's accounts to the service, as `list_accounts` gives it (the SDK's `accountsOf`). */
export const AccountInfo = g.obj({
  id: g.text(),
  email: g.field(g.text(), { docs: 'The account as the service names it; what `account` args take.' }),
  name: g.field(g.optional(g.text()), { docs: 'The person\'s own name for it ("work"); `account` args take it too.' }),
  isDefault: g.field(g.bool(), { docs: 'The account used when a call names none.' }),
  connected: g.bool(),
  via: g.field(g.optional(g.text()), { docs: 'connect (signed in through fnloom.com) or own (the hub\'s own app).' }),
  scopes: g.optional(g.list(g.text())),
});

/** Events, earliest first. */
export function eventsOf<E>(event: GinType<E>) {
  return g.obj({ events: g.list(event), more: g.field(g.bool(), { docs: 'More events matched than the limit.' }) });
}

/** The status lines a fn's run shows. */
export const status = (active: string, done: string, failed: string) => ({
  active: { one: active, many: `${active} ({n})` },
  retry: { one: `${active} (again)`, many: `${active} ({n}, again)` },
  done: { one: done, many: `${done} ({n})` },
  failed: { one: failed, many: `${failed} ({n})` },
});

/** What each service says differently in the shared fns' words. */
export interface ServiceWords {
  /** The system's name, as fns are qualified (`google-calendar`). */
  readonly system: string;
  /** The service as people know it (`Google Calendar`, `Outlook calendar`). */
  readonly service: string;
  /** An event id as the service makes them, for the examples. */
  readonly idExample: string;
  /** How guests are told of a change (`Google emails them`). */
  readonly tells: string;
  /** What the service does when asked not to tell guests (Outlook can't). */
  readonly quiet: string;
  /** Where other people's free/busy can be seen from. */
  readonly othersFrom: string;
  /** How `search_events` matches words. */
  readonly words: string;
}

/**
 * Every change asks the person first, on a card that says what it does and who will be told; the person may say
 * "always allow" for a fn, as their own rule.
 */
const asks = { preview: true, remember: true } as const;

/** The calendar fns, in the words of one service. */
export function calendarFns<E extends CalendarEvent>(event: GinType<E>, w: ServiceWords) {
  const events = eventsOf(event);
  const s = w.system;
  const told = g.field(g.list(g.text()), { docs: 'Who the service told (email addresses); empty when nobody was.' });
  return {
    list_events: fn({
      connectAccount: ACCOUNT,
      group: 'events',
      description: `List the person's ${w.service} events in a time range (the next 7 days by default), earliest first. A repeating event appears once per occurrence in the range.`,
      instructions: `Use it for "what is on today / this week". Give times with the person's UTC offset (from the \`<local_time>\` block in their message); a date alone means its whole day in the person's time zone. Times come back in the person's time zone, with its offset. Use ${s}/search_events to find events by words or people instead of listing a long range, and ${s}/find_free_time for when they are free. \`more: true\` means more events matched than \`limit\`. Each event has an \`id\` for get_event and the change fns; an occurrence of a repeating event also has the \`seriesId\` of its series. \`myResponse\` says how the person answered the invitation, and each attendee's \`response\` how they did.`,
      args: withAccount({ from: when('From'), to: when('Until'), calendar: calendar(), limit: limit() }),
      returns: events,
      examples: [
        { args: {}, note: 'The next 7 days.' },
        { args: { from: '2026-11-10', to: '2026-11-11' }, note: 'One day.' },
        { args: { from: '2026-11-10T13:00:00-05:00', to: '2026-11-10T18:00:00-05:00', limit: 20 }, note: 'An afternoon.' },
        { args: { from: '2026-11-10', to: '2026-11-11', account: 'work' }, note: 'One day on the account the person calls work.' },
      ],
      effects: { mode: 'read' },
      status: status('Reading your calendar…', 'Read your calendar', 'Reading your calendar failed'),
      tags: ['read', 'calendar'],
    }),
    search_events: fn({
      connectAccount: ACCOUNT,
      group: 'events',
      description: `Find the person's ${w.service} events by words, by a guest, by the organizer, or on one calendar, from a month ago to a year ahead by default.`,
      instructions: `Give at least one of: \`query\` (a few distinctive words, such as "standup" or a name, not a sentence: ${w.words}), \`attendee\` (a guest's email or name: events they are invited to), \`organizer\` (whose meetings), or \`calendar\` (every event on that calendar in the range, from ${s}/list_calendars). They combine: every one given must match. Narrow with from and to when the person says when; a wide range is slower. Use the \`id\` of a hit with ${s}/get_event or a change fn. No hits means nothing matched in that range, not that the calendar is empty.`,
      args: withAccount({
        query: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Words in the title, description, location or people.' }),
        attendee: g.field(g.optional(g.text({ minLength: 2 })), { docs: 'A guest\'s email or name.' }),
        organizer: g.field(g.optional(g.text({ minLength: 2 })), { docs: 'The organizer\'s email or name.' }),
        from: when('From'), to: when('Until'), calendar: calendar(), limit: limit(),
      }),
      returns: events,
      examples: [
        { args: { query: 'standup' } },
        { args: { attendee: 'ada@example.com', from: '2026-11-01', to: '2026-12-31' }, note: 'Meetings with Ada this year.' },
        { args: { organizer: 'sam@example.com' }, note: 'Meetings Sam set up.' },
      ],
      effects: { mode: 'read' },
      status: status('Searching your calendar…', 'Searched your calendar', 'Searching your calendar failed'),
      tags: ['read', 'calendar'],
    }),
    get_event: fn({
      connectAccount: ACCOUNT,
      group: 'events',
      description: `One ${w.service} event by its id: its title, times, place, description, guests and their answers, repeat rule, reminders, video call link and page.`,
      instructions: `Use the id from list_events or search_events, with the same calendar when the event is not on the person's own calendars. A \`seriesId\` gives the repeating series itself (with its \`recurrence\`), timed as its first occurrence.`,
      args: withAccount({ id: id(), calendar: calendar() }),
      returns: event,
      examples: [{ args: { id: w.idExample } }],
      effects: { mode: 'read' },
      status: status('Reading an event…', 'Read {output.title}', 'Reading the event failed'),
      tags: ['read', 'calendar'],
    }),
    list_accounts: fn({
      connectAccount: ACCOUNT,
      group: 'events',
      description: `The person's ${w.service} accounts connected here: each one's email, their name for it, and which is the default.`,
      instructions: `A person may connect several accounts (work and personal). Every ${s} fn takes \`account\`: the email or the name from here, only when the person names one ("on my work calendar"); without it a fn uses the default. Use this when the person asks which accounts there are, or names one you can't match.`,
      args: withAccount({}),
      returns: g.obj({ accounts: g.list(AccountInfo) }),
      examples: [{ args: {} }],
      effects: { mode: 'read' },
      status: status('Reading your accounts…', 'Read your accounts', 'Reading your accounts failed'),
      tags: ['read', 'calendar'],
    }),
    list_calendars: fn({
      connectAccount: ACCOUNT,
      group: 'events',
      description: `The person's ${w.service} calendars: each one's id, name, whether it is their main one, whether they can add events to it, and whether the chat reads it by default.`,
      instructions: `Use it to find a calendar by its name ("the Work calendar") before passing its id as \`calendar\` to another fn. \`used\` marks the calendars read when no calendar is named.`,
      args: withAccount({}),
      returns: g.obj({ calendars: g.list(CalendarInfo) }),
      examples: [{ args: {} }],
      effects: { mode: 'read' },
      status: status('Reading your calendars…', 'Read your calendars', 'Reading your calendars failed'),
      tags: ['read', 'calendar'],
    }),
    find_free_time: fn({
      connectAccount: ACCOUNT,
      group: 'schedule',
      description: `When the person is free: the gaps of at least \`minutes\` in their ${w.service} calendars within their working day (9:00 to 17:00 on weekdays by default), from now to a week ahead by default.`,
      instructions: `Use it for "when am I free", and before suggesting a time for something new. Events marked free, cancelled ones and ones the person declined don't count as busy. Change the working day with dayStart, dayEnd and weekends when the person says ("evenings", "Saturday too"). Each slot is a whole gap: offer a time inside it. For a time that suits other people too, use ${s}/suggest_meeting_times.`,
      args: withAccount({
        from: when('From'), to: when('Until'),
        minutes: minutes('How long it must be free, in minutes (default 30).'),
        dayStart: dayClock('The start', '09:00'), dayEnd: dayClock('The end', '17:00'),
        weekends: g.field(g.optional(g.bool()), { docs: 'Count Saturdays and Sundays (default false).' }),
        calendar: calendar(), limit: limit(),
      }),
      returns: g.obj({ slots: g.list(g.obj({ start: g.text(), end: g.text(), minutes: g.num() })), more: g.field(g.bool(), { docs: 'More slots than the limit.' }) }),
      examples: [
        { args: { minutes: 60 }, note: 'An hour free this week.' },
        { args: { from: '2026-11-14', to: '2026-11-16', weekends: true, dayStart: '08:00', dayEnd: '20:00' }, note: 'A Saturday and Sunday: weekends counts them.' },
      ],
      effects: { mode: 'read' },
      status: status('Finding free time…', 'Found free time', 'Finding free time failed'),
      tags: ['read', 'calendar'],
    }),
    availability: fn({
      connectAccount: ACCOUNT,
      group: 'schedule',
      description: `Other people's free/busy: when each one is busy in a range (from now to a week ahead by default), without what their events are. ${w.othersFrom}`,
      instructions: `Give their email addresses (never guess one). A person whose calendar can't be seen comes back with a \`problem\` and no busy times: say so rather than calling them free. For a time that suits everyone, use ${s}/suggest_meeting_times instead.`,
      args: withAccount({ people: emails('Their email addresses.'), from: when('From'), to: when('Until') }),
      returns: g.obj({ people: g.list(g.obj({ email: g.text(), busy: g.list(TimeSpan), problem: g.optional(g.text()) })), account: g.field(g.optional(g.text()), { docs: 'The person\'s account it looked through.' }) }),
      examples: [{ args: { people: ['ada@example.com', 'sam@example.com'], from: '2026-11-10', to: '2026-11-11' } }],
      effects: { mode: 'read' },
      status: status('Checking who is free…', 'Checked who is free', 'Checking who is free failed'),
      tags: ['read', 'calendar'],
    }),
    suggest_meeting_times: fn({
      connectAccount: ACCOUNT,
      group: 'schedule',
      description: `Meeting times that suit the person and others: slots of \`minutes\` in the working day (9:00 to 17:00 on weekdays by default), times when everyone is free first, then those fewest people are busy at, earliest first. ${w.othersFrom}`,
      instructions: `Give the other people's email addresses (the person is included). Each suggestion lists who is free and who is busy then. Offer the person a few, and create the event with ${s}/create_event only once they pick one. \`problems\` names anyone whose calendar couldn't be seen.`,
      args: withAccount({
        attendees: emails('The others\' email addresses.'),
        minutes: minutes('How long the meeting is, in minutes (default 30).'),
        from: when('From'), to: when('Until'),
        dayStart: dayClock('The start', '09:00'), dayEnd: dayClock('The end', '17:00'),
        weekends: g.field(g.optional(g.bool()), { docs: 'Count Saturdays and Sundays (default false).' }),
        limit: g.optional(g.num({ min: 1, max: 20, whole: true })),
      }),
      returns: g.obj({
        suggestions: g.list(g.obj({ start: g.text(), end: g.text(), free: g.list(g.text()), busy: g.list(g.text()) })),
        problems: g.field(g.list(g.obj({ email: g.text(), problem: g.text() })), { docs: 'People whose calendars couldn\'t be seen.' }),
        account: g.field(g.optional(g.text()), { docs: 'The person\'s account it looked through (and whose free time "you" is).' }),
      }),
      examples: [{ args: { attendees: ['ada@example.com'], minutes: 45, from: '2026-11-10', to: '2026-11-13' } }],
      effects: { mode: 'read' },
      status: status('Finding meeting times…', 'Found meeting times', 'Finding meeting times failed'),
      tags: ['read', 'calendar'],
    }),
    create_event: fn({
      connectAccount: ACCOUNT,
      group: 'changes',
      description: `Add an event to the person's ${w.service}, once or repeating. Without an end it lasts an hour (or the day, for a date). Guests get an invitation.`,
      instructions: `Say what you will add before you add it; it waits for the person's approval, so say it is added only once the result comes back. Use the person's UTC offset (from \`<local_time>\`); give a date as start for an all-day event, and a date as end for one that lasts several days (the day after its last day). Invite attendees only when the person named them, by email; never guess an address. For a repeating event give \`recurrence\` (an RRULE), starting at the first occurrence. ${w.tells} ${w.quiet} It does not send the person a reminder.`,
      examples: [
        { args: { title: 'Design review', start: '2026-11-12T15:30:00-05:00', end: '2026-11-12T16:15:00-05:00', location: '12 High St' } },
        { args: { title: 'Team offsite', start: '2026-12-02' }, note: 'All day.' },
        { args: { title: 'Planning', start: '2026-11-13T10:00:00-05:00', attendees: ['ada@example.com'] }, note: 'An hour, with one guest invited.' },
        { args: { title: 'Standup', start: '2026-11-16T09:00:00-05:00', end: '2026-11-16T09:15:00-05:00', recurrence: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR' }, note: 'Every Monday, Wednesday and Friday.' },
      ],
      effects: { mode: 'write' },
      approval: asks,
      args: withAccount({
        title: g.text({ minLength: 1 }), start: g.field(g.text({ minLength: 1 }), { docs: 'An ISO date-time with offset, or a date for all day.' }), end: when('Ends'), calendar: calendar(),
        description: g.optional(g.text()), location: g.optional(g.text()),
        attendees: g.field(g.optional(g.list(g.text({ minLength: 3 }))), { docs: 'Email addresses to invite.' }),
        recurrence: recurrence(),
        notify: notify('Send the guests their invitations (default true).'),
      }),
      returns: event,
      status: status('Adding {args.title}…', 'Added {output.title}', 'Adding {args.title} failed'),
      tags: ['write', 'calendar', SENDS_TAG],
    }),
    update_event: fn({
      connectAccount: ACCOUNT,
      group: 'changes',
      description: `Change a ${w.service} event by its id: only the fields given change. For a repeating event, change this occurrence, the whole series, or this and every later one. Gives the event as it is now.`,
      instructions: `Find the event first (${s}/search_events) and say what will change; it waits for the person's approval, and the card says who will be told. Move an event by giving both start and end (both dates for all day, or both date-times); leave out every field that stays. Giving attendees replaces the whole guest list: to add or remove some, use add_attendees or remove_attendees. For an occurrence of a repeating event (it has a \`seriesId\`), ask the person whether they mean this one, the whole series or this and following, and pass \`scope\`; with \`series\`, a new start and end move every occurrence by as much as this one moves. \`recurrence\` changes the repeat rule (scope series or following). ${w.tells} ${w.quiet}`,
      examples: [
        { args: { id: w.idExample, start: '2026-11-12T16:00:00-05:00', end: '2026-11-12T16:45:00-05:00' }, note: 'Moved half an hour later.' },
        { args: { id: w.idExample, location: 'Room 4', scope: 'series' }, note: 'Every occurrence.' },
        { args: { id: w.idExample, title: 'Standup (new time)', start: '2026-11-23T10:00:00-05:00', end: '2026-11-23T10:15:00-05:00', scope: 'following' }, note: 'From this one on.' },
      ],
      effects: { mode: 'write' },
      approval: asks,
      args: withAccount({
        id: id(), calendar: calendar(), title: g.optional(g.text({ minLength: 1 })), start: when('Starts'), end: when('Ends'),
        description: g.optional(g.text()), location: g.optional(g.text()),
        attendees: g.field(g.optional(g.list(g.text({ minLength: 3 }))), { docs: 'The whole new guest list, by email.' }),
        recurrence: recurrence(), scope: scope(),
        notify: notify('Tell the guests about the change (default true).'),
      }),
      returns: event,
      status: status('Changing an event…', 'Changed {output.title}', 'Changing the event failed'),
      tags: ['write', 'calendar', SENDS_TAG],
    }),
    delete_event: fn({
      connectAccount: ACCOUNT,
      group: 'changes',
      description: `Delete a ${w.service} event by its id: one occurrence of a repeating event, the whole series, or this and every later one. Gives its title and who was told.`,
      instructions: `Only when the person asked for it, naming the event: find it first and say which one you will delete; it waits for the person's approval, and the card says who will be told. For a meeting the person organized, its guests are told it is cancelled unless \`notify\` is false; to say why, use ${s}/cancel_event instead. For a meeting someone else organized it only leaves the person's calendar (use respond_event to decline instead, which tells the organizer). For an occurrence of a repeating event, ask which they mean and pass \`scope\`. ${w.quiet}`,
      examples: [
        { args: { id: w.idExample }, result: { deleted: true, title: 'Design review', told: ['ada@example.com'] } },
        { args: { id: w.idExample, scope: 'series', notify: false }, note: 'The whole series, without telling the guests.' },
      ],
      effects: { mode: 'delete' },
      approval: asks,
      args: withAccount({ id: id(), calendar: calendar(), scope: scope(), notify: notify('Tell the guests it is cancelled (default true).') }),
      returns: g.obj({ deleted: g.bool(), title: g.text(), told }),
      status: status('Deleting an event…', 'Deleted {output.title}', 'Deleting the event failed'),
      tags: ['write', 'calendar', SENDS_TAG],
    }),
    cancel_event: fn({
      connectAccount: ACCOUNT,
      group: 'changes',
      description: `Cancel a meeting the person organized, with a message to its guests, and take it off the calendar (one occurrence, or the whole series).`,
      instructions: `Use it when the person calls off their own meeting and wants to tell the guests why ("Sorry, I'm ill"); the message goes to every guest with the cancellation. It waits for the person's approval, and the card lists who will be told. Only the organizer can cancel: for someone else's meeting, decline it with ${s}/respond_event. Without guests to tell, ${s}/delete_event does the same.`,
      examples: [{ args: { id: w.idExample, message: 'Sorry, I have to move this; I\'ll send a new time.' }, result: { cancelled: true, title: 'Design review', told: ['ada@example.com'] } }],
      effects: { mode: 'delete' },
      approval: asks,
      args: withAccount({ id: id(), calendar: calendar(), message: g.field(g.optional(g.text({ maxLength: 2_000 })), { docs: 'What to tell the guests.' }), scope: g.field(g.optional(g.enum(['this', 'series'])), { docs: 'For a repeating meeting: this (default) occurrence, or the whole series. To stop it from one occurrence on, use delete_event with scope following.' }) }),
      returns: g.obj({ cancelled: g.bool(), title: g.text(), told }),
      status: status('Cancelling a meeting…', 'Cancelled {output.title}', 'Cancelling the meeting failed'),
      tags: ['write', 'calendar', SENDS_TAG],
    }),
    add_attendees: fn({
      connectAccount: ACCOUNT,
      group: 'changes',
      description: `Invite more guests to a ${w.service} event, keeping the ones it has. Gives the event as it is now.`,
      instructions: `Give the new guests' email addresses (never guess one). \`optional\` invites them as optional. The new guests get an invitation; ${w.tells.charAt(0).toLowerCase()}${w.tells.slice(1)} It waits for the person's approval, and the card lists who will be told. For an occurrence of a repeating event, ask which occurrences and pass \`scope\`. ${w.quiet}`,
      examples: [{ args: { id: w.idExample, attendees: ['ada@example.com'] } }, { args: { id: w.idExample, attendees: ['sam@example.com'], optional: true, scope: 'series' } }],
      effects: { mode: 'write' },
      approval: asks,
      args: withAccount({ id: id(), calendar: calendar(), attendees: emails('The email addresses to invite.'), optional: g.field(g.optional(g.bool()), { docs: 'Invite them as optional (default false).' }), scope: scope(), notify: notify('Send the invitations and updates (default true).') }),
      returns: event,
      status: status('Inviting guests…', 'Invited guests to {output.title}', 'Inviting guests failed'),
      tags: ['write', 'calendar', SENDS_TAG],
    }),
    remove_attendees: fn({
      connectAccount: ACCOUNT,
      group: 'changes',
      description: `Take guests off a ${w.service} event, keeping the others. Gives the event as it is now.`,
      instructions: `Give the email addresses to take off, as the event lists them. Those taken off are told they are no longer invited, unless \`notify\` is false. It waits for the person's approval, and the card lists who will be told. For an occurrence of a repeating event, ask which occurrences and pass \`scope\`. ${w.quiet}`,
      examples: [{ args: { id: w.idExample, attendees: ['sam@example.com'] } }],
      effects: { mode: 'write' },
      approval: asks,
      args: withAccount({ id: id(), calendar: calendar(), attendees: emails('The email addresses to take off.'), scope: scope(), notify: notify('Tell the guests (default true).') }),
      returns: event,
      status: status('Removing guests…', 'Removed guests from {output.title}', 'Removing guests failed'),
      tags: ['write', 'calendar', SENDS_TAG],
    }),
    respond_event: fn({
      connectAccount: ACCOUNT,
      group: 'changes',
      description: `Answer an invitation in the person's ${w.service}: accept, decline or maybe, with an optional comment to the organizer.`,
      instructions: `Use it when the person says they will (accept), won't (decline) or might (maybe) go to someone else's meeting. The organizer is told, with the comment, unless \`notify\` is false. It waits for the person's approval. For an occurrence of a repeating event, \`scope\` this answers only this one and series the whole series. The person can't answer their own meeting.`,
      examples: [
        { args: { id: w.idExample, response: 'accept' } },
        { args: { id: w.idExample, response: 'decline', comment: 'Away that week, sorry.' } },
        { args: { id: w.idExample, response: 'maybe', scope: 'series' } },
      ],
      effects: { mode: 'write' },
      approval: asks,
      args: withAccount({
        id: id(), calendar: calendar(),
        response: g.field(g.enum(['accept', 'decline', 'maybe']), { docs: 'accept, decline or maybe.' }),
        comment: g.field(g.optional(g.text({ maxLength: 2_000 })), { docs: 'A note to the organizer.' }),
        scope: g.field(g.optional(g.enum(['this', 'series'])), { docs: 'For a repeating event: this (default) occurrence, or the whole series.' }),
        notify: notify('Tell the organizer (default true).'),
      }),
      returns: g.obj({ response: g.enum(RESPONSES), title: g.text(), told }),
      status: status('Answering an invitation…', 'Answered {output.title}', 'Answering the invitation failed'),
      tags: ['write', 'calendar', SENDS_TAG],
    }),
  };
}

/** The API groups both systems index their fns by. */
export const CALENDAR_GROUPS = [
  { name: 'events', title: 'Events', description: 'Read the person\'s calendar: events in a range, a search by words or people, one event, their calendars.' },
  { name: 'schedule', title: 'Free time', description: 'When the person is free, other people\'s free/busy, and meeting times that suit everyone.' },
  { name: 'changes', title: 'Changes', description: 'Create, change, cancel and delete events, invite or remove guests, answer invitations; each asks the person first.' },
];

/** Each fn's default switches: reading is on and acts without asking; every change is on and asks first. */
export const CALENDAR_DEFAULTS = {
  list_events: { on: true, ask: false },
  list_accounts: { on: true, ask: false },
  search_events: { on: true, ask: false },
  get_event: { on: true, ask: false },
  list_calendars: { on: true, ask: false },
  find_free_time: { on: true, ask: false },
  availability: { on: true, ask: false },
  suggest_meeting_times: { on: true, ask: false },
  create_event: { on: true, ask: true },
  update_event: { on: true, ask: true },
  delete_event: { on: true, ask: true },
  cancel_event: { on: true, ask: true },
  add_attendees: { on: true, ask: true },
  remove_attendees: { on: true, ask: true },
  respond_event: { on: true, ask: true },
} as const;

/**
 * The scopes a calendar's sign-in asks for, split so the extras never cost the fnloom.com sign-in: `base` is what fnloom
 * Connect allows today (so "Sign in through fnloom.com" stays offered), `extras` what other people's free/busy and
 * meeting times need. A hub that knows `fnloomScopes` (a scope list per sign-in way) asks its own app for both and
 * fnloom.com for the base; an older one, whose contract has no `fnloomScopes`, asks for the base only. Until a sign-in
 * holds the extras, `availability` and `suggest_meeting_times` say to sign in again to allow them (`missingScopes`).
 */
export function signInScopes(base: readonly string[], extras: readonly string[]): { scopes: string[]; fnloomScopes?: string[] } {
  return 'fnloomScopes' in ProviderConnect.shape ? { scopes: [...base, ...extras], fnloomScopes: [...base] } : { scopes: [...base] };
}

/**
 * The scopes of `wanted` an account's sign-in wasn't granted (compared by their last part, so Graph's
 * `https://graph.microsoft.com/Calendars.Read.Shared` and `Calendars.Read.Shared` match); none when the sign-in names
 * no scopes (an older hub: the service then says whether it may).
 */
export function missingScopes(account: { readonly scopes?: readonly string[] | undefined } | undefined, wanted: readonly string[]): string[] {
  if (account?.scopes === undefined) { return []; }
  const tail = (scope: string) => scope.slice(scope.lastIndexOf('/') + 1).toLowerCase();
  const granted = new Set(account.scopes.map(tail));
  return wanted.filter((scope) => !granted.has(tail(scope)));
}
