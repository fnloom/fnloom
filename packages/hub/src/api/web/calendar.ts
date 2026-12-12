/**
 * The calendar's other sources (`calendarEntries`, `core/calendar.ts`): every read fn tagged `calendar` that the person
 * may use, found in the systems' accepted manifests (never a table scan), each asked for the range as that person (a
 * quiet read, as a widget's, `tables/service.ts`), a few at a time. What a source answers is checked against
 * `CalendarSourceResult`; a source that fails, or answers something else, is named in `problems` and the rest still
 * show. Entries are given in start order, each with its source.
 */
import { reject } from '@ayepi/core';
import {
  CALENDAR_RANGE_MAX_MS, CALENDAR_TAG, CalendarSourceResult, fnLabel, humanize, splitName, type ActorId, type CalendarEntries, type CalendarEntriesQuery, type CalendarSourceProblem,
  type CalendarSourceView, type Json, type QualifiedName, type SourcedCalendarEntry, type UserView,
} from '@fnloom/core';
import type { AccessService } from '../../access/index.ts';
import type { Catalog } from '../../catalog/index.ts';

/** How many sources are asked at once. */
const ASKED_TOGETHER = 4;

/** What the calendar reads. */
export interface CalendarDeps {
  readonly catalog: Pick<Catalog, 'entries' | 'fn'>;
  readonly access: Pick<AccessService, 'scope'>;
  /** A read fn run as the person outside any session, giving its output (`TableService.readAs`). */
  readonly read: (fn: QualifiedName, args: Record<string, Json>, user: UserView, signal?: AbortSignal) => Promise<Json>;
}

/** The calendar sources the person may use, by name: read fns tagged `calendar`, available to them. */
export async function calendarSources(deps: Pick<CalendarDeps, 'catalog' | 'access'>, actor: ActorId): Promise<CalendarSourceView[]> {
  const scope = await deps.access.scope(actor);
  const tagged = (await deps.catalog.entries('fns')).filter((entry) => entry.decl.tags.includes(CALENDAR_TAG));
  const out: CalendarSourceView[] = [];
  for (const entry of tagged) {
    const fn = await deps.catalog.fn(entry.name);
    if (fn === undefined || fn.available !== true || fn.paused || fn.disabled || !scope.mayUse(fn)) { continue; }
    out.push({ fn: fn.name, system: fn.system, label: sourceLabel(fn.name), description: fn.decl.description });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label) || a.fn.localeCompare(b.fn));
}

/** A source's name for people: its system's (`tasks/calendar` → "Tasks"), else its system's and its own (`trips/flights` → "Trips: Flights"). */
export function sourceLabel(fn: QualifiedName): string {
  const { system, local } = splitName(fn);
  const named = humanize(system);
  return local === CALENDAR_TAG ? named : `${named}: ${fnLabel(fn)}`;
}

/** The entries of the sources asked (all the person may use when none are named) in a range, in start order. */
export async function calendarEntries(deps: CalendarDeps, user: UserView, query: CalendarEntriesQuery, signal?: AbortSignal): Promise<CalendarEntries> {
  if (query.to <= query.from) { throw reject(400, 'BAD_RANGE', 'The range must end after it starts.'); }
  if (query.to - query.from > CALENDAR_RANGE_MAX_MS) { throw reject(400, 'BAD_RANGE', 'The calendar asks for at most 100 days at once.'); }
  const sources = await calendarSources(deps, user.id);
  const wanted = query.sources === undefined ? sources : sources.filter((source) => query.sources?.includes(source.fn) === true);
  const entries: SourcedCalendarEntry[] = [];
  const problems: CalendarSourceProblem[] = [];
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < wanted.length) {
      const source = wanted[next++];
      if (source === undefined) { continue; }
      try {
        const answer = CalendarSourceResult.safeParse(await deps.read(source.fn, { from: query.from, to: query.to }, user, signal));
        if (!answer.success) { problems.push({ source: source.fn, message: `${source.label} answered something that isn't calendar entries.` }); continue; }
        // only what falls in the range, whatever the source sent
        for (const entry of answer.data.entries) {
          const end = entry.end ?? entry.start;
          if (end >= query.from && entry.start < query.to) { entries.push({ ...entry, source: source.fn }); }
        }
      } catch (error) {
        problems.push({ source: source.fn, message: error instanceof Error && error.message !== '' ? error.message : `${source.label} could not be read.` });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ASKED_TOGETHER, wanted.length) }, lane));
  entries.sort((a, b) => a.start - b.start || a.title.localeCompare(b.title) || a.source.localeCompare(b.source));
  problems.sort((a, b) => a.source.localeCompare(b.source));
  return { sources, entries, problems };
}
