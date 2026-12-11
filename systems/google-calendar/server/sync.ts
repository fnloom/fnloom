/**
 * Google Calendar sync (phase 1): how Google lists a calendar for the SDK's sync engine (`@fnloom/sdk/server/sync`).
 * A scope is one calendar.
 *
 * - **Full copy:** `events.list` with `singleEvents` (each occurrence of a series is its own event, as the fns list
 *   them) and `showDeleted`, over the window (from "how far back" to "how far ahead"), page after page; the last page
 *   gives `nextSyncToken`, the cursor.
 * - **Changes:** `events.list` with the sync token gives what changed since; an event called off or deleted comes as
 *   `cancelled` and leaves the copy. A sync token Google no longer knows (410) is `SyncExpired`: the engine copies
 *   everything again.
 * - Times come in the person's zone (their `ctx.run.user.timeZone`), as the calendar fns give them.
 * - Every call goes through the person's calendar session (a fresh token) and the API's retrying of a busy Google.
 */
import { eventRecordValue, msOf } from '@fnloom/calendar-kit/sync';
import { SyncExpired, SyncRefused, type SyncItem, type SyncPage, type SyncRead, type SyncScopeRef, type SyncSource } from '@fnloom/sdk/server/sync';
import { z } from 'zod';
import { eventOf, type CalendarSession } from './calendar.ts';
import type { GoogleApi } from './google.ts';

/** The person's calendar for a sync fn, and their zone. */
export interface GoogleSyncClient {
  readonly session: CalendarSession;
  readonly api: GoogleApi;
  /** The IANA zone Google gives times in (the person's); each calendar's own when absent. */
  readonly timeZone?: string | undefined;
}

/** Where a listing goes on. */
const Position = z.object({ sync: z.string().optional(), page: z.string().optional() });

const positionOf = (text: string | undefined): z.infer<typeof Position> => {
  if (text === undefined) { return {}; }
  const parsed = Position.safeParse(JSON.parse(text));
  return parsed.success ? parsed.data : {};
};

/** Google Calendar as the sync engine lists it. */
export class GoogleCalendarSync implements SyncSource<GoogleSyncClient> {
  async scope(client: GoogleSyncClient, named: string): Promise<SyncScopeRef> {
    const calendars = await client.session.call((token) => client.api.calendars(token));
    const wanted = named.trim().toLowerCase();
    const found = calendars.find((one) => one.id.toLowerCase() === wanted)
      ?? (wanted === 'primary' ? calendars.find((one) => one.primary === true) : undefined)
      ?? calendars.find((one) => (one.summary ?? '').toLowerCase() === wanted);
    if (found === undefined) { throw new SyncRefused('no-scope', `There is no calendar "${named}": ${calendars.map((one) => one.summary ?? one.id).join(', ')} (list_calendars lists them).`); }
    return { id: found.id, name: found.summary ?? found.id };
  }

  async page(client: GoogleSyncClient, read: SyncRead): Promise<SyncPage> {
    const at = positionOf(read.position);
    if (read.phase === 'delta' && at.sync === undefined) { throw new SyncExpired('The sync had no sync token.'); }
    const window = read.phase === 'full'
      ? {
        ...(read.settings.backDays > 0 ? { timeMin: new Date(read.now - read.settings.backDays * 86_400_000).toISOString() } : {}),
        timeMax: new Date(read.now + (read.settings.aheadDays ?? 730) * 86_400_000).toISOString(),
      }
      : {};
    const answer = await client.session.call((token) => client.api.changes(token, read.scope.id, { ...window, syncToken: at.sync, pageToken: at.page, maxResults: 250, timeZone: client.timeZone }));
    const items: SyncItem[] = [];
    const removed: string[] = [];
    for (const event of answer.items) {
      if (event.status === 'cancelled') { removed.push(event.id); continue; }
      const value = eventOf(event, read.scope.id);
      items.push({ id: event.id, at: msOf(value.end), value: eventRecordValue(value, read.settings.keep) });
    }
    if (answer.nextPageToken !== undefined) { return { items, removed, next: JSON.stringify({ ...(at.sync === undefined ? {} : { sync: at.sync }), page: answer.nextPageToken }) }; }
    if (answer.nextSyncToken === undefined) { throw new Error('Google gave a last page without a sync token.'); }
    return { items, removed, cursor: JSON.stringify({ sync: answer.nextSyncToken }) };
  }
}
