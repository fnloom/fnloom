/**
 * The calendar's other sources (`calendar.ts`): read fns tagged `calendar` the person may use, each asked for the range
 * as the person, their entries merged in start order with their source, a failing or wrong source named in `problems`.
 */
import { ActorId, FnDecl, Json, QualifiedName, type FnRecord, type UserView } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { openScope } from '../../access/index.ts';
import { FixtureCatalog } from '../../chat/testing.ts';
import { calendarEntries, calendarSources, sourceLabel, type CalendarDeps } from './calendar.ts';

const ADA: UserView = { id: ActorId.parse('act_ada'), kind: 'user', name: 'Ada', email: 'ada@x', role: 'member' };
const DAY = 24 * 60 * 60 * 1000;

/** A world of fns, three tagged `calendar` (one hidden from Ada, one that fails, one that answers nonsense), and the reads made. */
function world(answers: Readonly<Record<string, Json | Error>>) {
  // the fixture catalog keeps each fn's manifest entry, as the catalog reads tagged fns from the accepted manifests
  const catalog = new FixtureCatalog();
  const fns: FnRecord[] = [
    catalog.addFn('tasks', { name: 'calendar', description: 'Tasks by their scheduled time, else their due date.', tags: ['calendar'] }),
    catalog.addFn('trips', { name: 'flights', description: 'Booked flights.', tags: ['calendar', 'travel'] }),
    catalog.addFn('secret', { name: 'calendar', description: 'Hidden.', tags: ['calendar'] }),
    catalog.addFn('broken', { name: 'calendar', description: 'Fails.', tags: ['calendar'] }),
    catalog.addFn('tasks', { name: 'find', description: 'Not a source.', tags: [] }),
  ];
  for (const fn of fns) { catalog.addEntry('fns', fn.name, FnDecl.parse(fn.decl)); }
  const reads: Array<{ fn: string; args: Json }> = [];
  const deps: CalendarDeps = {
    catalog: {
      entries: (section) => catalog.entries(section),
      fn: (name) => catalog.fn(name),
    },
    access: { scope: (actor) => Promise.resolve({ ...openScope(actor), mayUse: (fn) => fn.system !== 'secret' }) },
    read: (fn, args) => {
      reads.push({ fn, args });
      const answer = answers[fn];
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer ?? { entries: [] });
    },
  };
  return { deps, reads };
}

describe('calendar sources', () => {
  it('lists the tagged read fns the person may use, by their names for people', async () => {
    const { deps } = world({});
    expect((await calendarSources(deps, ADA.id)).map((s) => [s.fn, s.label])).toEqual([['broken/calendar', 'Broken'], ['tasks/calendar', 'Tasks'], ['trips/flights', 'Trips: Flights']]);
    expect(sourceLabel(QualifiedName.parse('trips/flights'))).toBe('Trips: Flights');
  });

  it('asks each source for the range, merges their entries in start order, and names the sources that failed', async () => {
    const from = 10 * DAY;
    const { deps, reads } = world({
      'tasks/calendar': Json.parse({
        entries: [
          { id: 'rec_2', title: 'Taxes', start: from + 2 * DAY, due: true, allDay: true, category: 'Money', colour: '#d97706', link: { page: { system: 'tasks', page: 'board', query: { task: 'rec_2' } } } },
          // outside the range: left out, whatever the source sent
          { id: 'rec_9', title: 'Later', start: from + 40 * DAY },
        ],
      }),
      'trips/flights': { entries: [{ id: 'f1', title: 'Oslo', start: from + DAY, end: from + DAY + 3_600_000 }] },
      'broken/calendar': new Error('the tasks store is down'),
    });
    const answer = await calendarEntries(deps, ADA, { from, to: from + 30 * DAY });
    expect(reads.map((r) => r.fn).sort()).toEqual(['broken/calendar', 'tasks/calendar', 'trips/flights']);
    expect(reads[0]?.args).toEqual({ from, to: from + 30 * DAY });
    expect(answer.entries.map((e) => [e.source, e.id])).toEqual([['trips/flights', 'f1'], ['tasks/calendar', 'rec_2']]);
    expect(answer.entries[1]).toMatchObject({ due: true, category: 'Money', link: { page: { system: 'tasks', page: 'board' } } });
    expect(answer.problems).toEqual([{ source: 'broken/calendar', message: 'the tasks store is down' }]);
    expect(answer.sources).toHaveLength(3);
  });

  it('asks only the sources named, says when one answers something else, and refuses a bad range', async () => {
    const { deps, reads } = world({ 'trips/flights': { rows: [] } });
    const answer = await calendarEntries(deps, ADA, { from: 0, to: DAY, sources: [QualifiedName.parse('trips/flights'), QualifiedName.parse('secret/calendar')] });
    expect(reads.map((r) => r.fn)).toEqual(['trips/flights']);
    expect(answer.problems).toEqual([{ source: 'trips/flights', message: "Trips: Flights answered something that isn't calendar entries." }]);
    await expect(calendarEntries(deps, ADA, { from: DAY, to: DAY })).rejects.toMatchObject({ code: 'BAD_RANGE' });
    await expect(calendarEntries(deps, ADA, { from: 0, to: 200 * DAY })).rejects.toMatchObject({ code: 'BAD_RANGE' });
  });
});
