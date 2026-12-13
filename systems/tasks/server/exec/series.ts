/**
 * Repeats (decided: a schedule runs tasks/create with a template; anchors on the calendar or after the last one is
 * done; while the last one is still open the new one isn't made and the skip is noted; an optional check fn or
 * plain-words condition can skip it):
 *
 * - A **series** is a row of the store (`series`) with its template, anchor, condition and check fn, and a saved fn of
 *   the kind `tasks/series` (`tasks/repeat_set` makes both). The series fn is what runs each time: on the calendar, a
 *   schedule (`schedule/add`) runs it; after the last is done, the dispatcher starts it once the gap has passed.
 * - **Each run** of the series fn asks the check fn (a result of `false`, or `{ make: false }`, skips) and the
 *   condition (a model says whether it holds, with why), then calls `tasks/create` with the template and
 *   `repeat: { series }`.
 * - **tasks/create** with `repeat` (`createRepeat`) applies the open-previous rule (skip, noted on the series and as a
 *   comment on the open one), links the new task to the last with `repeat`, and moves the series on.
 * - **After done**: when a series' last task is done, its next is due `gap` later (`afterDone`).
 */
import { KindDescription, type Json } from '@fnloom/core';
import { g, wireType, type KindImpl, type KindRunCtx, type OwnOf } from '@fnloom/sdk';
import { z } from 'zod';
import { stored, tasks, type LimitsInput, type SeriesPayload, type TasksContract } from '../../shared/index.ts';
import { isClosed } from '../../shared/states.ts';
import { invalid, refused, taskStoreOf, type Session } from '../service.ts';
import { emit, type TaskEmitter } from '../events.ts';
import type { TaskStore, TasksDb } from '../store.ts';
import type { TasksSystemCtx } from './dispatcher.ts';
import { execOf, type ExecStore, type SeriesRow } from './store.ts';

const { Comment } = stored;

type Own = OwnOf<TasksContract['defs'], TasksDb>;
type Outcome = Awaited<ReturnType<KindImpl<SeriesPayload, LimitsInput, Own>['run']>>;

/** What a series run gives. */
export const SeriesRunResult = g.obj({ made: g.bool(), task: g.optional(g.text()), note: g.optional(g.text()) });

const Created = z.object({ created: z.array(z.object({ id: z.string() })), skipped: z.string().optional() });
const Make = z.object({ make: z.boolean() });

/** Whether a check fn's answer says to make the task: anything but `false` or `{ make: false }`. */
export function checkSaysMake(result: Json): boolean {
  if (result === false) { return false; }
  const parsed = Make.safeParse(result);
  return !parsed.success || parsed.data.make;
}

/** Note a skip on the series (and why), and tell of it (`open`: the last task, when it is still open). */
export async function noteSkip(ctx: TaskEmitter, exec: ExecStore, series: SeriesRow, why: string, now: number, open?: string): Promise<void> {
  await exec.updateSeries(series.id, { skipped: series.skipped + 1, last_note: `${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC: ${why}`.slice(0, 2000) });
  await emit(ctx, tasks.events['series.skipped'], { series: series.id, name: series.name, why: why.slice(0, 500), owner: series.owner, ...(open === undefined ? {} : { open }) });
}

/** The series kind. */
export function seriesKind(deps: { readonly clock: () => number }): KindImpl<SeriesPayload, LimitsInput, Own> {
  return {
    check: async (payload, ctx) => (payload.check !== undefined && await ctx.fn(payload.check) === undefined ? [`${payload.check} is not a fn its owner can run.`] : []),
    describe: (payload) => Promise.resolve(KindDescription.parse({
      args: wireType(g.obj({})),
      returns: wireType(SeriesRunResult),
      deps: [...(payload.check === undefined ? [] : [payload.check]), 'tasks/create'],
      operations: { cancel: true, pause: false, undo: false, background: true },
      effects: { mode: 'write', free: true },
      examples: [{ args: {}, note: 'Make the series\' next task now, if its rules allow.' }],
    })),
    run: (payload, _args, ctx) => runSeries(deps, payload, ctx),
  };
}

/** One run of a series fn: the check fn, the condition, then tasks/create with the template. */
export async function runSeries(deps: { readonly clock: () => number }, payload: SeriesPayload, ctx: KindRunCtx<LimitsInput, Own>): Promise<Outcome> {
  const exec = execOf(taskStoreOf(ctx.store));
  const now = deps.clock();
  const series = await exec.series(payload.series);
  if (series === undefined || series.stopped) { return ctx.done({ made: false, note: 'The series was stopped.' }); }
  if (payload.check !== undefined) {
    const settled = await ctx.call(payload.check, { series: series.id, ...(series.last_task === null ? {} : { last: series.last_task }) }, { key: 'check' }).settled;
    if (settled.status !== 'done') {
      const why = `Its check ${payload.check} didn't answer (${settled.status === 'failed' ? settled.error.message : 'cancelled'}), so none was made.`;
      await noteSkip(ctx, exec, series, why, now);
      return ctx.done({ made: false, note: why });
    }
    if (!checkSaysMake(settled.result)) {
      const why = `Its check ${payload.check} said not this time.`;
      await noteSkip(ctx, exec, series, why, now);
      return ctx.done({ made: false, note: why });
    }
  }
  if (series.condition !== null) {
    const verdict = await ctx.llm.object({
      system: 'You decide whether a repeating task should be made now. Answer only from the condition and the date; when it can\'t be known, make it.',
      prompt: `Now: ${new Date(now).toISOString()} (the person's time zone: ${ctx.run.user.timeZone}).\nThe task: ${series.name}\nMake it only when: ${series.condition}\nShould it be made now?`,
      output: g.obj({ make: g.bool(), why: g.text() }),
    }).catch(() => ({ make: true, why: 'The condition could not be judged, so it was made.' }));
    if (!verdict.make) {
      const why = `Its condition ("${series.condition}") didn't hold: ${verdict.why}`;
      await noteSkip(ctx, exec, series, why, now);
      return ctx.done({ made: false, note: why });
    }
  }
  const settled = await ctx.call('tasks/create', { tasks: [jsonOf(series.template)], repeat: { series: series.id } }, { key: 'create' }).settled;
  if (settled.status !== 'done') { return ctx.fail('caller', `Making the task failed: ${settled.status === 'failed' ? settled.error.message : 'cancelled'}`); }
  const created = Created.parse(settled.result);
  const task = created.created[0]?.id;
  return ctx.done({ made: task !== undefined, ...(task === undefined ? {} : { task }), ...(created.skipped === undefined ? {} : { note: created.skipped }) });
}

/** A stored template as JSON. */
function jsonOf(value: unknown): Json {
  return z.custom<Json>((v) => typeof v === 'object' && v !== null).parse(value);
}

/**
 * tasks/create with `repeat`: the open-previous rule, before anything is made. Gives the skip's words when the last
 * one is still open (noted on the series and as a comment on that task), else the series and its last task.
 */
export async function repeatGate(s: Session, seriesId: string): Promise<{ skip: string } | { series: SeriesRow; last: string | undefined }> {
  const exec = execOf(s.store);
  const series = await exec.series(seriesId);
  if (series === undefined) { throw invalid(`There is no repeat series ${seriesId}.`, [{ path: 'repeat.series', message: 'unknown series' }]); }
  if (series.owner !== s.who.id && !s.who.admin) { throw refused('Only the series\' owner makes its tasks.', 'not-owner'); }
  if (series.last_task !== null) {
    const last = await s.store.row(series.last_task);
    if (last !== undefined && !isClosed(last.state)) {
      const why = `The last one, "${last.name}" (${last.id}), is still ${last.state}, so a new one wasn't made.`;
      await noteSkip(s.ctx, exec, series, why, s.now, last.id);
      const body = `A repeat of this task was skipped: this one is still ${last.state}.`;
      const comment = await s.ctx.data.save(Comment, { task: last.id, body, by: 'tasks', byName: 'Repeats', byKind: 'agent' }).catch(() => undefined);
      if (comment !== undefined) { await emit(s.ctx, tasks.events['task.commented'], { task: last.id, name: last.name, comment: comment.id, by: 'tasks', text: body }); }
      return { skip: why };
    }
  }
  return { series, last: series.last_task ?? undefined };
}

/** The series moved on: its new last task. */
export async function repeatMade(s: Session, series: SeriesRow, task: string): Promise<void> {
  await execOf(s.store).updateSeries(series.id, { last_task: task, made: series.made + 1, next_at: null });
  await emit(s.ctx, tasks.events['series.task_made'], { series: series.id, name: series.name, task, n: series.made + 1, owner: series.owner });
}

/** A task is done: when it is the last of an after-done series, its next is due `gap` from now. */
export async function afterDone(store: TaskStore, task: string, now: number): Promise<void> {
  const exec = execOf(store);
  const series = await exec.seriesOfTask(task);
  if (series === undefined || series.stopped || series.anchor !== 'after-done') { return; }
  await exec.updateSeries(series.id, { next_at: now + (series.gap ?? 0) });
}

/** Start the series fns of after-done series whose next task is due (the dispatcher's pass). */
export async function startDueSeries(ctx: TasksSystemCtx, exec: ExecStore, now: number): Promise<void> {
  const due = await exec.seriesDue(now);
  if (due.length === 0) { return; }
  const listed = await ctx.runs.kindFns(tasks.kinds.series);
  for (const series of due) {
    const fn = listed.items.find((item) => !item.removed && item.payload.series === series.id);
    if (fn === undefined) { await exec.updateSeries(series.id, { next_at: null, last_note: 'Its saved fn is gone: set the repeat again.' }); continue; }
    try {
      await ctx.runs.start(fn, { args: {}, key: `series:${series.id}:${String(series.made + 1)}` });
      await exec.updateSeries(series.id, { next_at: null });
    } catch (error) {
      await exec.updateSeries(series.id, { last_note: `The next one didn't start: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
}
