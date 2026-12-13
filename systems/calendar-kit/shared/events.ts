/**
 * The calendar systems' shared events (`calendarEvents`, a kit: each event is its own family), so
 * `google-calendar/event.created` and `outlook-calendar/event.created` have one payload and a listener names both as
 * `*\/event.created`. Each system spreads them into its contract's `events` beside the SDK's `syncEvents`.
 *
 * They are fired from the calendar fns (`via: hub`) and from calendar sync (`via: sync`), which compares a synced
 * record before and after; sync tells only of events new or changed since the last pass, never of a first copy's
 * (decided: a copy of 5,000 events fires no 5,000 events). `event.starting` comes from a scan each minute over the
 * synced events (`startingScan`). Every one is the connection's person's (`person`), personal, with the text an
 * outsider wrote (a title, a place, an organizer) fenced whenever a model reads it.
 *
 * `calendarEmitter` builds the payloads from an event (as the fns give it, or as its synced record holds it) and emits
 * them, never failing the change it tells of, each with a dedupe key so the fn that made a change and the sync that
 * then sees it tell it once.
 */
import { createHash } from 'node:crypto';
import type { QualifiedName } from '@fnloom/core';
import { event, g, kitEvents, type EmitOptions, type EventEmits, type EventPayloadOf, type EventRef } from '@fnloom/sdk';
import { CLIENT_VERDICTS } from './config.ts';
import { RESPONSES, type AttendeeValue } from './shapes.ts';

const PERSON = g.field(g.text(), { docs: 'The person whose calendar it is (the connection\'s person): an actor id.' });
const ACCOUNT = g.field(g.text(), { docs: 'The account at the service, as it names it (an email).' });
const CALENDAR = g.field(g.text(), { docs: 'The calendar it is on (`primary`, or a calendar id).' });
const EVENT = g.field(g.text(), { docs: 'The event\'s id at the service (what get_event takes).' });
const TITLE = g.field(g.text(), { docs: 'Its title.' });
const START = g.field(g.text(), { docs: 'When it starts: an ISO date-time with its offset, or a date for an all-day event.' });
const VIA = g.field(g.enum(['hub', 'sync']), { docs: '`hub`: a calendar fn did it here; `sync`: calendar sync saw it at the service (done there, or by someone else).' });
const RECORD = g.field(g.optional(g.text()), { docs: 'Its synced record (a Calendar event record), when sync keeps one.' });
const SERIES = g.field(g.optional(g.text()), { docs: 'The repeating series it belongs to, when it repeats.' });
const owner = { person: 'person' } as const;
const about = { kind: 'person', field: 'person' } as const;
const UNTRUSTED = ['title', 'location', 'organizer'] as const;

/** The fields an event's change is told by. */
export const CHANGED_FIELDS = ['title', 'start', 'end', 'allDay', 'location', 'attendees'] as const;
export type ChangedField = (typeof CHANGED_FIELDS)[number];

const sample = { person: 'act_1', account: 'ann@example.com', calendar: 'primary', event: 'evt_5f2k9q', title: 'Planning with Sam', start: '2026-12-15T10:00:00-05:00' };

const EventFacts = {
  person: PERSON, account: ACCOUNT, calendar: CALENDAR, event: EVENT, seriesId: SERIES, title: TITLE, start: START,
  end: g.field(g.text(), { docs: 'When it ends (for an all-day event, the day after its last day).' }),
  allDay: g.field(g.bool(), { docs: 'An all-day event.' }),
  location: g.field(g.optional(g.text()), { docs: 'Where.' }),
  organizer: g.field(g.optional(g.text()), { docs: 'Who organizes it (an email, or their name).' }),
  attendees: g.field(g.num({ min: 0, whole: true }), { docs: 'How many guests it has.' }),
  via: VIA, record: RECORD,
};

/** The calendar kit's events, a family each. */
export const calendarEvents = kitEvents({
  'event.created': event({
    group: 'calendar',
    description: 'An event was added to the person\'s calendar: made here (create_event), or seen by calendar sync (made at the service, or an invitation that put it there). A repeating event is told once for its series. Not for a calendar\'s first copy.',
    title: 'Event "{{title}}" added ({{start}})',
    payload: g.obj(EventFacts),
    subject: about, audience: owner, sensitivity: 'personal', untrusted: [...UNTRUSTED], search: { text: ['title', 'location', 'organizer'], embed: true },
    sample: { ...sample, end: '2026-12-15T10:30:00-05:00', allDay: false, location: 'Room 4', organizer: 'sam@example.com', attendees: 2, via: 'hub' },
  }),
  'event.changed': event({
    group: 'calendar',
    description: 'An event\'s time, title, place or guests changed (update_event, add_attendees, remove_attendees, or seen by calendar sync). `changed` names what changed and `before` holds those fields\' old values. Not for answers to the invitation (invitation.answered) nor its notes.',
    title: 'Event "{{title}}" changed',
    payload: g.obj({
      ...EventFacts,
      changed: g.field(g.list(g.enum([...CHANGED_FIELDS])), { docs: 'What changed.' }),
      before: g.field(g.obj({
        title: g.optional(g.text()), start: g.optional(g.text()), end: g.optional(g.text()), allDay: g.optional(g.bool()), location: g.optional(g.text()),
        attendees: g.field(g.optional(g.num({ min: 0, whole: true })), { docs: 'How many guests it had.' }),
      }), { docs: 'The changed fields\' values before.' }),
    }),
    subject: about, audience: owner, sensitivity: 'personal', untrusted: [...UNTRUSTED], search: { text: ['title', 'location'], embed: false },
    sample: { ...sample, start: '2026-12-15T11:00:00-05:00', end: '2026-12-15T11:30:00-05:00', allDay: false, attendees: 2, via: 'sync', changed: ['start', 'end'], before: { start: '2026-12-15T10:00:00-05:00', end: '2026-12-15T10:30:00-05:00' } },
  }),
  'event.cancelled': event({
    group: 'calendar',
    description: 'The person called an event off for everyone (cancel_event): its guests were told. For an event that only left the calendar, see event.deleted.',
    title: 'Event "{{title}}" cancelled',
    payload: g.obj({ person: PERSON, account: ACCOUNT, calendar: CALENDAR, event: EVENT, seriesId: SERIES, title: TITLE, start: START, via: VIA, record: RECORD }),
    subject: about, audience: owner, sensitivity: 'personal', untrusted: ['title'],
    sample: { ...sample, via: 'hub' },
  }),
  'event.deleted': event({
    group: 'calendar',
    description: 'An event left the person\'s calendar: deleted here (delete_event), or gone at the service as calendar sync saw it (deleted there, or called off by its organizer: a sync can\'t tell which). A repeating series is told once.',
    title: 'Event "{{title}}" removed',
    payload: g.obj({ person: PERSON, account: ACCOUNT, calendar: CALENDAR, event: EVENT, seriesId: SERIES, title: TITLE, start: START, via: VIA, record: RECORD }),
    subject: about, audience: owner, sensitivity: 'personal', untrusted: ['title'],
    sample: { ...sample, via: 'sync' },
  }),
  'event.starting': event({
    group: 'calendar',
    description: 'An event on a synced calendar starts soon: at its shortest reminder before (at most an hour), else 10 minutes before. Found by a scan each minute over synced events; once per event and start. Not for all-day events, cancelled ones, or ones the person declined; only calendars that sync.',
    title: '"{{title}}" starts in {{minutes}} minutes',
    payload: g.obj({
      person: PERSON, account: ACCOUNT, calendar: CALENDAR, event: EVENT, title: TITLE, start: START,
      minutes: g.field(g.num({ min: 0, whole: true }), { docs: 'How many minutes before it starts this was told.' }),
      location: g.field(g.optional(g.text()), { docs: 'Where.' }),
      joinUrl: g.field(g.optional(g.text()), { docs: 'Its video call\'s link, when it has one.' }),
      record: RECORD,
    }),
    subject: about, audience: owner, sensitivity: 'personal', untrusted: ['title', 'location'],
    sample: { ...sample, minutes: 10, location: 'Room 4', joinUrl: 'https://meet.example.com/abc-defg-hij', record: 'rec_1' },
  }),
  'invitation.received': event({
    group: 'calendar',
    description: 'The person was invited to someone else\'s event and hasn\'t answered yet: calendar sync saw it arrive. Not for their own events.',
    title: 'Invitation: "{{title}}" from {{organizer}}',
    payload: g.obj({
      person: PERSON, account: ACCOUNT, calendar: CALENDAR, event: EVENT, seriesId: SERIES, title: TITLE, start: START,
      organizer: g.field(g.optional(g.text()), { docs: 'Who invited them (the organizer).' }), record: RECORD,
    }),
    subject: about, audience: owner, sensitivity: 'personal', untrusted: ['title', 'organizer'], search: { text: ['title', 'organizer'], embed: false },
    sample: { ...sample, organizer: 'sam@example.com', record: 'rec_1' },
  }),
  'invitation.answered': event({
    group: 'calendar',
    description: 'The person answered an invitation: accepted, maybe or declined (respond_event here, or answered at the service as sync saw it).',
    title: '{{response}}: "{{title}}"',
    payload: g.obj({
      person: PERSON, account: ACCOUNT, calendar: CALENDAR, event: EVENT, title: TITLE, start: START,
      response: g.field(g.enum(['accepted', 'maybe', 'declined']), { docs: 'Their answer.' }), via: VIA,
    }),
    subject: about, audience: owner, sensitivity: 'personal', untrusted: ['title'],
    sample: { ...sample, response: 'accepted', via: 'hub' },
  }),
  'attendees.changed': event({
    group: 'calendar',
    description: 'Guests were added to or taken off an event (add_attendees, remove_attendees, or seen by calendar sync); `told` says whether the service emailed them (a fn\'s `notify`).',
    title: 'Guests of "{{title}}" changed',
    payload: g.obj({
      person: PERSON, account: ACCOUNT, calendar: CALENDAR, event: EVENT, title: TITLE, start: START,
      added: g.field(g.list(g.text()), { docs: 'The guests added (emails).' }), removed: g.field(g.list(g.text()), { docs: 'The guests taken off (emails).' }),
      told: g.field(g.optional(g.bool()), { docs: 'Whether the service emailed them, when a fn did it.' }), via: VIA,
    }),
    subject: about, audience: owner, sensitivity: 'personal', untrusted: ['title'],
    sample: { ...sample, added: ['lee@example.com'], removed: [], told: true, via: 'hub' },
  }),
  'availability.asked': event({
    group: 'calendar',
    description: 'Someone looked for free time (find_free_time, availability, suggest_meeting_times). Off by default: it fires on every look.',
    title: 'Looked for free time ({{fn}}): {{results}} found',
    payload: g.obj({
      person: PERSON, account: ACCOUNT,
      fn: g.field(g.enum(['find_free_time', 'availability', 'suggest_meeting_times']), { docs: 'Which fn looked.' }),
      from: g.field(g.text(), { docs: 'The range\'s start.' }), to: g.field(g.text(), { docs: 'The range\'s end.' }),
      results: g.field(g.num({ min: 0, whole: true }), { docs: 'How many slots (or people) it gave.' }),
    }),
    subject: about, audience: owner, sensitivity: 'personal',
    sample: { person: 'act_1', account: 'ann@example.com', fn: 'find_free_time', from: '2026-12-15T09:00:00-05:00', to: '2026-12-19T17:00:00-05:00', results: 6 },
    default: 'off',
  }),
  'client.check': event({
    group: 'calendar',
    description: 'An admin checked the service\'s sign-in app on the config page (check_client), with the verdict.',
    title: 'Sign-in app check: {{verdict}}',
    payload: g.obj({
      verdict: g.field(g.enum([...CLIENT_VERDICTS]), { docs: 'ok, or what is wrong (bad-id, bad-secret, gone, bad-tenant, refused, unreachable).' }),
      detail: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'What the provider said.' }),
    }),
    audience: 'admins', listenable: 'admins',
    sample: { verdict: 'ok', detail: 'Google knows the app and its secret.' },
  }),
});

/** The kit's events, by name. */
export type CalendarEventName = keyof typeof calendarEvents;

/** What the emitter reads of an event: as the fns give it, or as its synced record holds it. */
export interface EventLike {
  readonly calendar: string;
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly allDay: boolean;
  readonly location?: string | undefined;
  readonly organizer?: string | undefined;
  readonly attendees: readonly AttendeeValue[];
  readonly myResponse?: (typeof RESPONSES)[number] | undefined;
  readonly seriesId?: string | undefined;
  readonly status?: string | undefined;
  readonly reminders?: ReadonlyArray<{ readonly minutes: number }> | undefined;
  readonly conference?: { readonly link: string } | undefined;
}

/** Who and where a change is for: the connection's person and account. */
export interface CalendarWho {
  readonly person: string;
  readonly account: string;
}

/** The refs of a calendar system's kit events, by name (`googleCalendar.events`). */
export type CalendarEventRefs = { readonly [K in CalendarEventName]: EventRef<QualifiedName, EventPayloadOf<(typeof calendarEvents)[K]>> };

/** A short hash of a value, for dedupe keys. */
function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

/** An optional field, present only when it has a value. */
function opt<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- one optional key
  return (value === undefined || value === '' ? {} : { [key]: value }) as { [P in K]?: V };
}

/** The guests' emails, lower case, sorted. */
function emailsOf(event: Pick<EventLike, 'attendees'>): string[] {
  return [...new Set(event.attendees.map((one) => one.email.toLowerCase()))].sort();
}

/** What changed between two values of an event (the fields events are told by). */
export function changedFields(before: EventLike, after: EventLike): ChangedField[] {
  const out: ChangedField[] = [];
  if (before.title !== after.title) { out.push('title'); }
  if (Date.parse(before.start) !== Date.parse(after.start) || (Number.isNaN(Date.parse(before.start)) && before.start !== after.start)) { out.push('start'); }
  if (Date.parse(before.end) !== Date.parse(after.end) || (Number.isNaN(Date.parse(before.end)) && before.end !== after.end)) { out.push('end'); }
  if (before.allDay !== after.allDay) { out.push('allDay'); }
  if ((before.location ?? '') !== (after.location ?? '')) { out.push('location'); }
  if (emailsOf(before).join(',') !== emailsOf(after).join(',')) { out.push('attendees'); }
  return out;
}

/** An event read from a synced record's value (JSON), or undefined when it isn't one. */
export function eventLikeOf(value: Readonly<Record<string, unknown>> | undefined): EventLike | undefined {
  if (value === undefined) { return undefined; }
  const text = (key: string): string | undefined => (typeof value[key] === 'string' ? value[key] : undefined);
  const calendar = text('calendar');
  const start = text('start');
  const end = text('end');
  if (calendar === undefined || start === undefined || end === undefined) { return undefined; }
  const attendees = Array.isArray(value['attendees']) ? value['attendees'].flatMap((one: unknown): AttendeeValue[] => {
    if (typeof one !== 'object' || one === null || !('email' in one) || typeof one.email !== 'string') { return []; }
    const response = 'response' in one ? RESPONSES.find((r) => r === one.response) : undefined;
    return [{ email: one.email, response: response ?? 'none' }];
  }) : [];
  const reminders = Array.isArray(value['reminders']) ? value['reminders'].flatMap((one: unknown) => (typeof one === 'object' && one !== null && 'minutes' in one && typeof one.minutes === 'number' ? [{ minutes: one.minutes }] : [])) : undefined;
  const conference = value['conference'];
  return {
    calendar, start, end, title: text('title') ?? '', allDay: value['allDay'] === true, attendees,
    ...opt('location', text('location')), ...opt('organizer', text('organizer')), ...opt('seriesId', text('seriesId')), ...opt('status', text('status')),
    ...opt('myResponse', RESPONSES.find((r) => r === value['myResponse'])),
    ...(reminders === undefined ? {} : { reminders }),
    ...(typeof conference === 'object' && conference !== null && 'link' in conference && typeof conference.link === 'string' ? { conference: { link: conference.link } } : {}),
  };
}

/** How long a series' occurrences fold into one event told (a change to a series reaches sync as each occurrence). */
const FOLD_MS = 60_000;

/**
 * Builds the kit's payloads and emits them for one calendar system, by its own refs. Every emit is checked against
 * its declaration and never fails the change it tells of; each carries a dedupe key, so the fn that made a change and
 * the sync that sees it later tell it once, and a series is told once for its occurrences.
 */
export function calendarEmitter(refs: CalendarEventRefs, clock: () => number = Date.now) {
  /** Series told lately in this process (the hub drops repeats too: this saves the link calls). */
  const folded = new Map<string, number>();
  const fresh = (key: string): boolean => {
    const now = clock();
    for (const [k, at] of folded) { if (now - at > 10 * FOLD_MS) { folded.delete(k); } }
    if (folded.has(key)) { return false; }
    folded.set(key, now);
    return true;
  };

  const send = async <R extends EventRef>(ctx: EventEmits, ref: R, payload: EventPayloadOf<R>, options?: EmitOptions): Promise<void> => {
    try {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the payload is R's own (EventPayloadOf<R>), as emit takes it for R
      await ctx.emit(ref, payload as never, options);
    } catch {
      // the hub's log is for telling: the change itself already happened
    }
  };

  const facts = (who: CalendarWho, id: string, event: EventLike, via: 'hub' | 'sync', record?: string) => ({
    person: who.person, account: who.account, calendar: event.calendar, event: id, ...opt('seriesId', event.seriesId), title: event.title, start: event.start, end: event.end,
    allDay: event.allDay, ...opt('location', event.location), ...opt('organizer', event.organizer), attendees: event.attendees.length, via, ...opt('record', record),
  });
  /** The key a series folds under (each occurrence's change is one change of the series). */
  const seriesKey = (who: CalendarWho, id: string, event: EventLike): string => `${who.account}:${event.seriesId ?? id}`;

  return {
    /** An event added: made by a fn, or new at the service as sync saw it. */
    async created(ctx: EventEmits, who: CalendarWho, id: string, event: EventLike, via: 'hub' | 'sync', record?: string): Promise<void> {
      const key = `${seriesKey(who, id, event)}:created`;
      if (event.seriesId !== undefined && !fresh(key)) { return; }
      await send(ctx, refs['event.created'], facts(who, id, event, via, record), { dedupe: key });
    },

    /** An event changed: what changed of its time, title, place and guests (nothing when none of those did). */
    async changed(ctx: EventEmits, who: CalendarWho, id: string, before: EventLike, after: EventLike, via: 'hub' | 'sync', record?: string, told?: boolean): Promise<void> {
      const changed = changedFields(before, after);
      if (changed.length === 0) { return; }
      const old = {
        ...(changed.includes('title') ? { title: before.title } : {}), ...(changed.includes('start') ? { start: before.start } : {}), ...(changed.includes('end') ? { end: before.end } : {}),
        ...(changed.includes('allDay') ? { allDay: before.allDay } : {}), ...(changed.includes('location') ? opt('location', before.location) : {}),
        ...(changed.includes('attendees') ? { attendees: before.attendees.length } : {}),
      };
      const series = after.seriesId !== undefined;
      const key = series
        ? `${seriesKey(who, id, after)}:changed:${changed.join(',')}:${String(Math.floor(clock() / FOLD_MS))}`
        : `${who.account}:${id}:changed:${hashOf([after.title, Date.parse(after.start), Date.parse(after.end), after.allDay, after.location ?? '', emailsOf(after)])}`;
      if (!series || fresh(key)) { await send(ctx, refs['event.changed'], { ...facts(who, id, after, via, record), changed, before: old }, { dedupe: key }); }
      if (changed.includes('attendees')) {
        const had = new Set(emailsOf(before));
        const has = new Set(emailsOf(after));
        const added = [...has].filter((email) => !had.has(email));
        const removed = [...had].filter((email) => !has.has(email));
        const guests = `${seriesKey(who, id, after)}:attendees:${hashOf([added, removed])}`;
        if (!series || fresh(guests)) {
          await send(ctx, refs['attendees.changed'], { person: who.person, account: who.account, calendar: after.calendar, event: id, title: after.title, start: after.start, added, removed, ...opt('told', told), via }, { dedupe: guests });
        }
      }
    },

    /** An event called off for everyone (cancel_event). */
    async cancelled(ctx: EventEmits, who: CalendarWho, id: string, event: EventLike, via: 'hub' | 'sync', record?: string): Promise<void> {
      await send(ctx, refs['event.cancelled'], { person: who.person, account: who.account, calendar: event.calendar, event: id, ...opt('seriesId', event.seriesId), title: event.title, start: event.start, via, ...opt('record', record) }, { dedupe: `${seriesKey(who, id, event)}:gone` });
    },

    /** An event gone from the calendar (delete_event, or gone at the service as sync saw it). */
    async deleted(ctx: EventEmits, who: CalendarWho, id: string, event: EventLike, via: 'hub' | 'sync', record?: string): Promise<void> {
      const key = event.seriesId === undefined ? `${who.account}:${id}:gone` : `${seriesKey(who, id, event)}:gone:${String(Math.floor(clock() / FOLD_MS))}`;
      if (event.seriesId !== undefined && !fresh(key)) { return; }
      await send(ctx, refs['event.deleted'], { person: who.person, account: who.account, calendar: event.calendar, event: id, ...opt('seriesId', event.seriesId), title: event.title, start: event.start, via, ...opt('record', record) }, { dedupe: key });
    },

    /** An invitation to someone else's event, not answered yet (sync saw it arrive). */
    async invited(ctx: EventEmits, who: CalendarWho, id: string, event: EventLike, record?: string): Promise<void> {
      const key = `${seriesKey(who, id, event)}:invited`;
      if (event.seriesId !== undefined && !fresh(key)) { return; }
      await send(ctx, refs['invitation.received'], {
        person: who.person, account: who.account, calendar: event.calendar, event: id, ...opt('seriesId', event.seriesId), title: event.title, start: event.start, ...opt('organizer', event.organizer), ...opt('record', record),
      }, { dedupe: key });
    },

    /** The person answered an invitation. */
    async answered(ctx: EventEmits, who: CalendarWho, id: string, event: EventLike, response: 'accepted' | 'maybe' | 'declined', via: 'hub' | 'sync'): Promise<void> {
      const key = `${seriesKey(who, id, event)}:answered:${response}`;
      if (event.seriesId !== undefined && via === 'sync' && !fresh(key)) { return; }
      await send(ctx, refs['invitation.answered'], { person: who.person, account: who.account, calendar: event.calendar, event: id, title: event.title, start: event.start, response, via }, { dedupe: key });
    },

    /** Guests added or taken off by a fn. */
    async guests(ctx: EventEmits, who: CalendarWho, id: string, before: EventLike, after: EventLike, told: boolean | undefined): Promise<void> {
      await this.changed(ctx, who, id, before, after, 'hub', undefined, told);
    },

    /** Someone looked for free time (off by default: built only when it is on). */
    async looked(ctx: EventEmits, who: CalendarWho, fn: 'find_free_time' | 'availability' | 'suggest_meeting_times', range: { from: string; to: string }, results: number): Promise<void> {
      if (!ctx.events.on(refs['availability.asked'])) { return; }
      await send(ctx, refs['availability.asked'], { person: who.person, account: who.account, fn, from: range.from, to: range.to, results });
    },

    /** An admin's check of the sign-in app. */
    async checked(ctx: EventEmits, verdict: EventPayloadOf<(typeof calendarEvents)['client.check']>['verdict'], detail: string): Promise<void> {
      await send(ctx, refs['client.check'], { verdict, ...opt('detail', detail.slice(0, 500)) });
    },

    /**
     * What sync saw of one item in a pass after the first copy (`phase: delta`): an event added (and an invitation, when
     * the person was invited and hasn't answered), changed (and an answer), or gone. A first copy's items tell nothing.
     */
    async synced(ctx: EventEmits, change: { readonly kind: 'added' | 'changed' | 'removed'; readonly phase: 'full' | 'delta'; readonly owner: string; readonly account: string; readonly item: string; readonly record: string; readonly before?: Readonly<Record<string, unknown>> | undefined; readonly after?: Readonly<Record<string, unknown>> | undefined }): Promise<void> {
      if (change.phase !== 'delta') { return; }
      const who = { person: change.owner, account: change.account };
      const before = eventLikeOf(change.before);
      const after = eventLikeOf(change.after);
      if (change.kind === 'removed') {
        if (before !== undefined) { await this.deleted(ctx, who, change.item, before, 'sync', change.record); }
        return;
      }
      if (after === undefined) { return; }
      if (change.kind === 'added' || before === undefined) {
        await this.created(ctx, who, change.item, after, 'sync', change.record);
        if (after.myResponse === 'none' && after.status !== 'cancelled') { await this.invited(ctx, who, change.item, after, change.record); }
        return;
      }
      await this.changed(ctx, who, change.item, before, after, 'sync', change.record);
      const answer = after.myResponse === 'accepted' || after.myResponse === 'maybe' || after.myResponse === 'declined' ? after.myResponse : undefined;
      if (answer !== undefined && before.myResponse !== answer) { await this.answered(ctx, who, change.item, after, answer, 'sync'); }
    },
  };
}

/** The "starting soon" scan's timer (`startingScanner`). */
export type StartingScanner<C extends EventEmits> = ReturnType<typeof startingScanner<C>>;

/** A calendar system's emitter (`calendarEmitter`). */
export type CalendarEmitter = ReturnType<typeof calendarEmitter>;

/** The longest lead `event.starting` is told at (minutes), and the lead with no reminder. */
export const STARTING_MAX_LEAD = 60;
export const STARTING_LEAD = 10;

/** A synced event as the scan reads it: its record, owner and value. */
export interface ScannedRecord {
  readonly id: string;
  readonly owner?: string | undefined;
  readonly value: Readonly<Record<string, unknown>>;
}

/**
 * The "starting soon" scan over synced events, for one system (each minute): every event starting within its lead
 * (its shortest reminder, at most an hour; else 10 minutes) is told once per event and start (kept in `told`, and
 * deduped at the hub). Skips all-day events, cancelled ones and ones the person declined. `find` reads the synced
 * records starting between two instants (ms).
 */
export async function startingScan(ctx: EventEmits, refs: CalendarEventRefs, input: {
  readonly now: number;
  readonly find: (from: number, to: number) => Promise<readonly ScannedRecord[]>;
  readonly told: Map<string, number>;
}): Promise<number> {
  if (!ctx.events.on(refs['event.starting'])) { return 0; }
  const { now, told } = input;
  for (const [key, at] of told) { if (at < now - 60 * 60_000) { told.delete(key); } }
  let sent = 0;
  for (const record of await input.find(now, now + STARTING_MAX_LEAD * 60_000)) {
    const event = eventLikeOf(record.value);
    const providerId = typeof record.value['providerId'] === 'string' ? record.value['providerId'] : record.id;
    const account = typeof record.value['account'] === 'string' ? record.value['account'] : '';
    if (event === undefined || record.owner === undefined || event.allDay || event.status === 'cancelled' || event.myResponse === 'declined') { continue; }
    const at = Date.parse(event.start);
    if (Number.isNaN(at) || at < now) { continue; }
    const leads = (event.reminders ?? []).map((one) => one.minutes).filter((minutes) => minutes <= STARTING_MAX_LEAD);
    const lead = leads.length > 0 ? Math.min(...leads) : STARTING_LEAD;
    if (at - now > lead * 60_000) { continue; }
    const key = `${record.id}:${String(at)}`;
    if (told.has(key)) { continue; }
    told.set(key, at);
    await ctx.emit(refs['event.starting'], {
      person: record.owner, account, calendar: event.calendar, event: providerId, title: event.title, start: event.start, minutes: Math.max(0, Math.round((at - now) / 60_000)),
      ...opt('location', event.location), ...opt('joinUrl', event.conference?.link), record: record.id,
    }, { dedupe: key }).catch(() => undefined);
    sent += 1;
  }
  return sent;
}

/**
 * The "starting soon" scan's timer for one system: `start` with the system's context runs `startingScan` every `every`
 * ms (0: only when ticked, for tests), reading the synced events with `find`.
 */
export function startingScanner<C extends EventEmits>(refs: CalendarEventRefs, find: (ctx: C, from: number, to: number) => Promise<readonly ScannedRecord[]>, clock: () => number = Date.now) {
  const told = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<number> | undefined;
  let context: C | undefined;
  const tick = async (): Promise<number> => {
    const ctx = context;
    if (ctx === undefined) { return 0; }
    if (running !== undefined) { return running; }
    running = startingScan(ctx, refs, { now: clock(), find: (from, to) => find(ctx, from, to), told }).catch(() => 0).finally(() => { running = undefined; });
    return running;
  };
  return {
    start(ctx: C, every = 60_000): void {
      context = ctx;
      if (timer !== undefined) { clearInterval(timer); }
      timer = every > 0 ? setInterval(() => { void tick(); }, every) : undefined;
    },
    stop(): void {
      if (timer !== undefined) { clearInterval(timer); timer = undefined; }
    },
    tick,
  };
}
