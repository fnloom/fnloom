/**
 * The fns that hand tasks to executors and make repeats:
 *
 * - **run**: ask a task's executor (or another) to work on it now; the dispatcher starts it within the executor's
 *   limits.
 * - **run_level** (decided: a fn, and agents may also do it themselves with ready + claim): the ready tasks of a board
 *   or a plan, run through their executors at most `levelParallel` at a time (`mapConcurrent`), waiting for each;
 *   then the next level, until nothing is ready. When a task of a level doesn't finish (failed, refused, timed out,
 *   sent to review), the rest of that level still finishes but the next isn't started (decided).
 * - **repeat_set**, **repeats**, **repeat_stop**: repeat series (`series.ts`), with the schedule made in the same call.
 */
import { mapConcurrent, QualifiedName } from '@fnloom/core';
import type { Infer } from '@fnloom/sdk';
import { limitsOf, stored, tasks, type TasksContract } from '../../shared/index.ts';
import { isClosed } from '../../shared/states.ts';
import type { TaskValue } from '../../shared/types.ts';
import { createPlan, guard, type TaskFns } from '../fns.ts';
import { invalid, refused, Session, type ServiceDeps, type TaskCtx } from '../service.ts';
import { emit } from '../events.ts';
import type { Dispatcher } from './dispatcher.ts';
import { execOf, type ExecRunRow } from './store.ts';

const { Executor, Task } = stored;

type Outcome = Infer<TasksContract['defs']['fns']['run_level']['returns']>['levels'][number]['tasks'][number]['outcome'];

/** What the exec fns are built from. */
export interface ExecDeps extends ServiceDeps {
  readonly dispatcher: Dispatcher;
}

/** A row's end as a level's outcome. */
function outcomeOf(row: ExecRunRow | undefined, state: TaskValue['state'] | undefined): Outcome {
  if (row === undefined) { return 'timeout'; }
  switch (row.status) {
    case 'starting': case 'running': return 'timeout';
    case 'sent': return 'sent';
    case 'refused': return 'refused';
    case 'cancelled': return 'cancelled';
    case 'failed': return 'failed';
    case 'done': return state === 'done' ? 'done' : state === 'review' ? 'review' : state === 'failed' ? 'failed' : 'skipped';
  }
}

/** The fns, built from the clock, the edition and the dispatcher. */
export function execFns(deps: ExecDeps): Pick<TaskFns, 'run' | 'run_level' | 'repeat_set' | 'repeats' | 'repeat_stop'> {
  const open = (ctx: TaskCtx) => new Session(ctx, deps);

  /** Check a task can be handed to an executor, and which. */
  const executorFor = async (s: Session, name: string, id: string | undefined): Promise<string> => {
    if (id === undefined) { throw invalid(`"${name}" has no executor: give one (tasks/setup lists them), or work it yourself with tasks/claim.`, [{ path: 'executor', message: 'none' }]); }
    const executor = await s.ctx.data.get(Executor, id);
    if (executor === undefined) { throw invalid(`There is no executor ${id}.`, [{ path: 'executor', message: 'unknown' }]); }
    if (!executor.value.enabled) { throw refused(`The executor "${executor.value.name}" is switched off.`, 'executor-off'); }
    return id;
  };

  return {
    run: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          if (isClosed(record.value.state)) { throw refused(`"${record.value.name}" is ${record.value.state}.`, 'closed'); }
          const executor = await executorFor(s, record.value.name, args.executor ?? record.value.executor);
          const exec = execOf(s.store);
          if (await exec.liveOn(record.id) !== undefined) { return ctx.done({ queued: false, executor, note: 'Its executor is already working on it.' }); }
          await s.spend(1);
          await exec.request({ task: record.id, executor: args.executor ?? null, by: s.who.caller, batch: null, at: s.now });
          deps.dispatcher.nudge();
          return ctx.done({ queued: true, executor, ...(deps.dispatcher.live ? {} : { note: 'It starts once the tasks system is running.' }) });
        });
      },
    },

    run_level: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const limits = limitsOf(ctx.config);
          const parallel = Math.min(args.parallel ?? limits.levelParallel, limits.levelParallel);
          const scope = await s.scope(args);
          if (args.executor !== undefined) { await executorFor(s, 'these tasks', args.executor); }
          const exec = execOf(s.store);
          const levels: Array<{ level: number; tasks: Array<{ task: string; name: string; outcome: Outcome; state: TaskValue['state']; note?: string; spent?: number }> }> = [];
          const skipped = new Map<string, { task: string; name: string; why: string }>();
          let stopped = 'Nothing more is ready.';
          let spent = 0;
          const most = args.levels ?? 20;
          for (let level = 0; level < most; level++) {
            await s.fresh();
            const { rows } = await s.store.find({ ids: scope.ids, boards: scope.boards, ready: true }, 'urgency', { offset: 0, limit: 200 });
            const runnable = rows.filter((row) => {
              if (row.executor !== null || args.executor !== undefined) { return true; }
              skipped.set(row.id, { task: row.id, name: row.name, why: 'It has no executor: work it with tasks/claim and tasks/complete, or give run_level an executor.' });
              return false;
            }).filter((row) => !levels.some((l) => l.tasks.some((t) => t.task === row.id)));
            if (runnable.length === 0) { stopped = level === 0 ? 'Nothing ready has an executor.' : 'Nothing more is ready.'; break; }
            const batch = `lvl_${crypto.randomUUID().slice(0, 12)}`;
            const where = { ...(args.board === undefined ? {} : { board: args.board }), ...(args.parent === undefined ? {} : { parent: args.parent }) };
            await emit(ctx, tasks.events['level.started'], { ...where, level, tasks: runnable.map((row) => row.id), count: runnable.length, run: ctx.run.id });
            const until = (start: number) => start + limits.levelWait;
            const results = await mapConcurrent(runnable, async (row) => {
              if (await exec.liveOn(row.id) === undefined) {
                await exec.request({ task: row.id, executor: row.executor === null ? args.executor ?? null : null, by: s.who.caller, batch, at: deps.clock() });
              }
              deps.dispatcher.nudge();
              // the row the dispatcher starts for this level (or refuses), then its end
              const start = deps.clock();
              let found: ExecRunRow | undefined;
              while (found === undefined && deps.clock() < until(start) && !ctx.signal.aborted) {
                found = (await exec.batch(batch)).find((r) => r.task === row.id);
                if (found === undefined) { await new Promise((resolve) => setTimeout(resolve, 200)); }
              }
              const ended = found === undefined ? undefined : await deps.dispatcher.waitFor(exec, found.id, until(start), ctx.signal);
              const after = (await ctx.data.get(Task, row.id))?.value;
              return { task: row.id, name: row.name, outcome: outcomeOf(ended, after?.state), state: after?.state ?? row.state, ...(ended?.note === null || ended?.note === undefined ? {} : { note: ended.note }), ...(ended !== undefined && ended.spent > 0 ? { spent: ended.spent } : {}) };
            }, { limit: parallel, signal: ctx.signal });
            levels.push({ level, tasks: results });
            const finished = results.filter((r) => r.outcome === 'done' || r.outcome === 'review').length;
            await emit(ctx, tasks.events['level.finished'], { ...where, level, tasks: results.map((r) => r.task), done: finished, failed: results.length - finished, run: ctx.run.id });
            spent += results.reduce((sum, r) => sum + (r.spent ?? 0), 0);
            const bad = results.filter((r) => r.outcome !== 'done');
            if (bad.length > 0) {
              stopped = `Level ${String(level)} didn't all finish (${bad.map((r) => `"${r.name}": ${r.outcome}`).join(', ')}), so the next level wasn't started.`;
              break;
            }
            if (level === most - 1) { stopped = `Ran the ${String(most)} levels asked for.`; }
          }
          for (const level of levels) { for (const t of level.tasks) { skipped.delete(t.task); } }
          return ctx.done({ levels, skipped: [...skipped.values()], stopped, spent: Math.round(spent * 1e6) / 1e6 });
        });
      },
    },

    repeat_set: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          if (args.anchor === 'calendar' && args.when === undefined) { throw invalid('A repeat on the calendar needs `when`, as schedule/add takes it.', [{ path: 'when', message: 'required' }]); }
          if (args.anchor === 'after-done' && args.gap === undefined) { throw invalid('A repeat after the last one is done needs `gap`: how long after.', [{ path: 'gap', message: 'required' }]); }
          const board = args.template.board ?? await s.ownBoard();
          await s.require(board, 'editor');
          const id = `ser_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
          const name = args.name ?? args.template.name;
          const template = { ...args.template, board };
          delete template.key;
          const exec = execOf(s.store);
          await exec.putSeries({
            id, owner: s.who.id, board, name, anchor: args.anchor, gap: args.gap ?? null, condition: args.condition ?? null, check_fn: args.check ?? null,
            fn: null, schedule: null, template, last_task: null, made: 0, skipped: 0, last_note: null, next_at: null, stopped: false, created: s.now,
          });
          const local = `repeat_${slug(name)}_${id.slice(4, 10)}`;
          const saved = await ctx.fns.saveFn({
            kind: 'tasks/series', name: local, description: `Makes the next "${name}" task (a repeat series).`,
            payload: { series: id, ...(args.check === undefined ? {} : { check: args.check }) },
          });
          await exec.updateSeries(id, { fn: saved.fn });
          // its runs only make the person's own task from their own template: they go ahead without asking
          await ctx.fns.allowRuns({ fn: saved.fn, allow: true }).settled;
          if (args.anchor === 'calendar' && args.when !== undefined) {
            const scheduled = await ctx.fns.addSchedule({ fn: saved.fn, when: args.when, name, ...(args.zone === undefined ? {} : { zone: args.zone }), notify: 'failed' });
            await exec.updateSeries(id, { schedule: scheduled.schedule });
            return ctx.done({ series: id, schedule: scheduled.schedule });
          }
          // after done: the first one now, the next `gap` after each is done
          const first = await s.store.serial(() => createPlan(s, { tasks: [template], repeat: { series: id } }));
          const made = first.created[0]?.id;
          return ctx.done({ series: id, ...(made === undefined ? {} : { first: made }) });
        });
      },
    },

    repeats: {
      async run(_args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const rows = await execOf(s.store).seriesOf(s.who.admin ? undefined : s.who.id);
          return ctx.done({
            series: rows.map((row) => ({
              id: row.id, name: row.name, board: row.board, anchor: row.anchor, made: row.made, skipped: row.skipped, stopped: row.stopped,
              ...(row.last_task === null ? {} : { lastTask: row.last_task }), ...(row.last_note === null ? {} : { lastNote: row.last_note }),
              ...(row.schedule === null ? {} : { schedule: row.schedule }), ...(row.condition === null ? {} : { condition: row.condition }), ...(row.check_fn === null ? {} : { check: row.check_fn }),
            })),
          });
        });
      },
    },

    repeat_stop: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const exec = execOf(s.store);
          const series = await exec.series(args.series);
          if (series === undefined) { throw invalid(`There is no repeat series ${args.series}.`, [{ path: 'series', message: 'unknown' }]); }
          if (series.owner !== s.who.id && !s.who.admin) { throw refused('Only whoever set a repeat, or an admin, stops it.', 'not-owner'); }
          await exec.updateSeries(series.id, { stopped: true, next_at: null });
          if (!series.stopped) { await emit(ctx, tasks.events['series.stopped'], { series: series.id, name: series.name, by: s.who.caller, owner: series.owner }); }
          // the schedule and the series fn go too; one already removed by hand is fine
          const schedule = QualifiedName.safeParse(series.schedule);
          if (schedule.success) { await ctx.fns.removeSchedule({ schedule: schedule.data }).settled; }
          const fn = QualifiedName.safeParse(series.fn);
          if (fn.success) { await ctx.fns.removeFn({ fn: fn.data }).settled; }
          return ctx.done({ stopped: true });
        });
      },
    },
  };
}

/** Words as a fn name's part. */
function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'task';
}
