/**
 * Outlook calendar sync (phase 1): how Microsoft Graph lists a calendar for the SDK's sync engine
 * (`@fnloom/sdk/server/sync`). A scope is one calendar.
 *
 * - **Full copy:** the calendar's `calendarView/delta` over the window (from "how far back" to "how far ahead"), each
 *   occurrence of a series its own event, page after page (`@odata.nextLink`); the last page gives the delta link,
 *   the cursor.
 * - **Changes:** the delta link gives what changed since, and `@removed` for events deleted or called off. One
 *   Microsoft no longer knows (410) is `SyncExpired`: the engine copies everything again.
 * - Times come back in the person's zone (their `ctx.run.user.timeZone`, UTC when unknown), with its offset, as the
 *   calendar fns give them.
 */
import { eventRecordValue, msOf } from '@fnloom/calendar-kit/sync';
import { SyncExpired, SyncRefused, type SyncItem, type SyncPage, type SyncRead, type SyncScopeRef, type SyncSource } from '@fnloom/sdk/server/sync';
import { eventOf, type CalendarSession } from './calendar.ts';
import type { GraphApi } from './graph.ts';
import { zoneOr } from './zones.ts';

/** The person's calendar for a sync fn, and their zone. */
export interface OutlookSyncClient {
  readonly session: CalendarSession;
  readonly api: GraphApi;
  /** The IANA zone times are read in (the person's); UTC when absent. */
  readonly timeZone?: string | undefined;
}

/** Outlook calendars as the sync engine lists them. */
export class OutlookCalendarSync implements SyncSource<OutlookSyncClient> {
  async scope(client: OutlookSyncClient, named: string): Promise<SyncScopeRef> {
    const calendars = await client.session.call((token) => client.api.calendars(token));
    const wanted = named.trim().toLowerCase();
    const found = calendars.find((one) => one.id.toLowerCase() === wanted)
      ?? (wanted === 'primary' || wanted === 'calendar' ? calendars.find((one) => one.isDefaultCalendar === true) : undefined)
      ?? calendars.find((one) => (one.name ?? '').toLowerCase() === wanted);
    if (found === undefined) { throw new SyncRefused('no-scope', `There is no calendar "${named}": ${calendars.map((one) => one.name ?? one.id).join(', ')} (list_calendars lists them).`); }
    return { id: found.id, name: found.name ?? found.id };
  }

  async page(client: OutlookSyncClient, read: SyncRead): Promise<SyncPage> {
    if (read.phase === 'delta' && read.position === undefined) { throw new SyncExpired('The sync had no delta link.'); }
    const window = read.position === undefined
      ? {
        start: read.settings.backDays > 0 ? new Date(read.now - read.settings.backDays * 86_400_000).toISOString() : new Date(Date.UTC(1970, 0, 1)).toISOString(),
        end: new Date(read.now + (read.settings.aheadDays ?? 730) * 86_400_000).toISOString(),
      }
      : {};
    const zone = zoneOr(client.timeZone);
    const answer = await client.session.call((token) => client.api.changes(token, read.scope.id, { ...window, link: read.position, timeZone: zone }));
    const items: SyncItem[] = answer.items.map((event) => {
      const value = eventOf(event, read.scope.id, zone);
      return { id: event.id, at: msOf(value.end), value: eventRecordValue(value, read.settings.keep) };
    });
    if (answer.next !== undefined) { return { items, removed: answer.removed, next: answer.next }; }
    if (answer.delta === undefined) { throw new Error('Outlook gave a last page without a delta link.'); }
    return { items, removed: answer.removed, cursor: answer.delta };
  }
}
