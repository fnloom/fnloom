/**
 * Tasks on the hub's calendar (the Schedule page takes entries from other systems' calendar sources): each undone task
 * on a board the person can see, at its scheduled time, else its due date (decided; `calendarDate`), tinted by its
 * first category's colour (else its board's), with its state as the word beside it and a link to its page. Read from
 * the index, at most the calendar's limit, soonest first.
 */
import { CALENDAR_ENTRIES_MAX, Filter, SystemName, type CalendarEntry } from '@fnloom/core';
import { sql } from 'kysely';
import { stored } from '../shared/index.ts';
import { calendarDate, CLOSED_STATES } from '../shared/states.ts';
import type { Session } from './service.ts';

const { Category, Task } = stored;

const COLOUR = /^#[0-9a-fA-F]{6}$/;
const SYSTEM = SystemName.parse('tasks');

/** The page a calendar entry links to: the task's own page. */
export const TASK_PAGE = 'task';

/** The person's undone tasks with a scheduled time or due date in `[from, to)`, as calendar entries. */
export async function calendarEntries(s: Session, range: { from: number; to: number }): Promise<CalendarEntry[]> {
  const boards = await s.visibleBoards();
  if (boards !== undefined && boards.length === 0) { return []; }
  let query = s.store.db.selectFrom('tasks').select(['id', 'board']).where('state', 'not in', [...CLOSED_STATES])
    .where((eb) => eb.or([
      eb.and([eb('scheduled', '>=', range.from), eb('scheduled', '<', range.to)]),
      eb.and([eb('scheduled', 'is', null), eb('due', '>=', range.from), eb('due', '<', range.to)]),
    ]))
    .orderBy(sql`coalesce(scheduled, due)`).orderBy('id').limit(CALENDAR_ENTRIES_MAX);
  if (boards !== undefined) { query = query.where('board', 'in', boards); }
  const rows = await query.execute();
  if (rows.length === 0) { return []; }
  const categories = await s.store.categoriesOf(rows.map((r) => r.id));
  const keys = [...new Set([...categories.values()].flat())];
  const colours = new Map<string, string>();
  if (keys.length > 0) {
    const page = await s.ctx.data.find(Category, { query: { filters: [Filter.parse({ field: 'key', op: 'in', values: keys })], limit: 200 } });
    for (const item of page.items) { if (item.value.color !== undefined && COLOUR.test(item.value.color)) { colours.set(item.value.key, item.value.color); } }
  }
  const boardColours = new Map<string, string>();
  const entries: CalendarEntry[] = [];
  for (const row of rows) {
    const record = await s.ctx.data.get(Task, row.id);
    if (record === undefined) { continue; }
    const task = record.value;
    const when = calendarDate(task);
    if (when === undefined) { continue; }
    if (!boardColours.has(row.board)) {
      const board = await s.ctx.data.get(stored.Board, row.board);
      boardColours.set(row.board, board?.value.color !== undefined && COLOUR.test(board.value.color) ? board.value.color : '');
    }
    const colour = (categories.get(row.id) ?? []).map((key) => colours.get(key)).find((c) => c !== undefined) ?? (boardColours.get(row.board) || undefined);
    entries.push({
      id: row.id,
      title: task.name.slice(0, 200),
      start: when.at.getTime(),
      ...(when.allDay ? { allDay: true } : {}),
      ...(when.by === 'due' ? { due: true } : {}),
      ...(colour === undefined ? {} : { colour }),
      category: task.state,
      ...(task.assignee?.name === undefined ? {} : { detail: `For ${task.assignee.name}`.slice(0, 500) }),
      link: { page: { system: SYSTEM, page: TASK_PAGE, path: [row.id] } },
    });
  }
  return entries;
}
