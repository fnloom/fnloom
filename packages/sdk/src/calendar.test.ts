/**
 * A calendar source authored with the SDK (`calendar.ts`): a read fn tagged `calendar`, taking the range and returning
 * entries the hub's calendar reads (`CalendarSourceResult`).
 */
import { CALENDAR_TAG, CalendarSourceResult } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { calendarSource } from './calendar.ts';
import { fn } from './fn.ts';
import { manifestOf } from './manifest.ts';
import { system, type SystemImpl } from './system.ts';
import { testHub, type TestSystem } from './testing/index.ts';

const DAY = 24 * 60 * 60 * 1000;

const chores = system('chores', { description: 'Chores with due dates.' }).with({
  fns: { calendar: fn({ description: 'Chores by their due dates.', ...calendarSource }) },
});
type Defs = (typeof chores)['defs'];

const impl: SystemImpl<Defs> = {
  fns: {
    calendar: {
      async run(args, ctx) {
        return ctx.done({ entries: [{ id: 'c1', title: 'Water the plants', start: args.from + DAY, due: true, allDay: true, category: 'Home', colour: '#16a34a', link: { page: { system: 'chores', page: 'list', query: { chore: 'c1' } } } }] });
      },
    },
  },
};

let kit: TestSystem<'chores', Defs> | undefined;
afterEach(async () => { await kit?.stop(); kit = undefined; });

describe('a calendar source', () => {
  it('is a read fn tagged calendar, taking a range and giving entries the calendar reads', async () => {
    const manifest = await manifestOf(chores, { version: '1.0.0' });
    expect(manifest.fns.find((f) => f.name === 'calendar')).toMatchObject({ tags: [CALENDAR_TAG], effects: { mode: 'read' } });
    kit = await testHub(chores, impl);
    const { result } = await kit.call('calendar', { from: 10 * DAY, to: 40 * DAY });
    expect(CalendarSourceResult.parse(result).entries).toEqual([
      { id: 'c1', title: 'Water the plants', start: 11 * DAY, due: true, allDay: true, category: 'Home', colour: '#16a34a', link: { page: { system: 'chores', page: 'list', query: { chore: 'c1' } } } },
    ]);
  });
});
