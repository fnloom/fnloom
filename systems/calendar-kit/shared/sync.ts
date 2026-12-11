/**
 * Calendar sync, what both calendar systems share (phase 1, Phil 2026-12-10/11): the synced record's shape ("Calendar
 * event", a person-owned type each system declares) and the sync fns' words. The engine is the SDK's
 * (`@fnloom/sdk/server/sync`); each system lists its own calendars' changes (Google's `syncToken`, Graph's
 * `calendarView/delta`).
 *
 * The record holds an event's fields (as the fns give them, without the description unless the sync keeps notes),
 * `at` and `endAt` (ms, to filter and sort by), the guests as one text, and the sync's own fields from
 * `syncedFields()`, `ext` among them: the area other processes write, which a sync never touches.
 */
import { type Infer, g } from '@fnloom/sdk';
import { syncedFields, type SyncWords } from '@fnloom/sdk/sync';
import { eventFields, type CalendarEvent } from './shapes.ts';

/** What a sync may keep of each event: the basics (when, title, place, guests), or the notes too (its description). */
export const CALENDAR_KEEP = ['basic', 'notes'] as const;

/** The most of a description kept (characters). */
export const NOTES_MAX = 20_000;

/** The synced record's shape: an event's fields (its id is `providerId`), when it is in ms, and the sync's own fields. */
export function eventRecordShape() {
  const { id: _id, ...fields } = eventFields();
  return g.obj({
    ...fields,
    at: g.field(g.num(), { docs: 'When it starts, in ms (to filter and sort by).' }),
    endAt: g.field(g.num(), { docs: 'When it ends, in ms.' }),
    guests: g.field(g.text(), { docs: 'The guests\' addresses as one text, to filter by.' }),
    ...syncedFields(),
  });
}
export type EventRecordValue = Infer<ReturnType<typeof eventRecordShape>>;

/** The fields searched by words (and, with the title, embedded for meaning). */
const SEARCHED: Array<'title' | 'location' | 'description' | 'guests' | 'organizer'> = ['title', 'location', 'description', 'guests', 'organizer'];

/** The record type's declaration, the same in both systems: the person's own, searched by words and meaning. */
export function eventRecordType(service: string) {
  return {
    description: `A calendar event from the person's ${service}, kept by calendar sync as their own record: when, title, place, guests and their answers, how it repeats, its video call, the description when the sync keeps notes, and \`ext\` for fields other processes add.`,
    shape: eventRecordShape(),
    display: { label: 'Calendar event', plural: 'Calendar events', icon: 'calendar', title: 'title' as const, subtitle: 'start' as const },
    records: { shape: 'table' as const, owner: 'person' as const, search: { text: SEARCHED, embed: true } },
  };
}

/** The sync fns' words for a calendar service. */
export function calendarSyncWords(input: { readonly system: string; readonly service: string }): SyncWords {
  return {
    ...input,
    items: 'events',
    scope: 'calendar',
    scopes: 'calendars',
    scopeExamples: ['primary'],
    scopeSource: 'list_calendars',
    backDays: 365,
    aheadDays: 730,
    keep: { options: CALENDAR_KEEP, default: 'notes', docs: 'What to keep of each event: basic (when, title, place, guests, how it repeats, its video call) or notes (and its description).' },
    record: 'Calendar event',
  };
}

/** When an event time is, in ms (an all-day date at its UTC midnight). */
export function msOf(time: string): number {
  const at = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(time) ? `${time}T00:00:00Z` : time);
  return Number.isNaN(at) ? 0 : at;
}

/** An event's record fields (the sync adds its own), keeping what `keep` says. */
export function eventRecordValue(event: CalendarEvent, keep: string): Omit<EventRecordValue, 'providerId' | 'account' | 'accountId' | 'syncedAt' | 'syncing' | 'ext'> {
  const { id: _id, description, ...rest } = event;
  return {
    ...rest,
    ...(keep === 'notes' && description !== undefined && description !== '' ? { description: description.slice(0, NOTES_MAX) } : {}),
    at: msOf(event.start),
    endAt: msOf(event.end),
    guests: event.attendees.map((one) => (one.name === undefined ? one.email : `${one.name} <${one.email}>`)).join(', '),
  };
}
