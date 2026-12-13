/**
 * The tasks system's implementation: the task fns (`fns.ts`), the setup fns (`setup.ts`), the executor and repeat
 * fns (`exec/fns.ts`), the `executor` and `series` kinds (`exec/kind.ts`, `exec/series.ts`), the calendar source
 * (`calendar.ts`), and the dispatcher (`exec/dispatcher.ts`), the system's own loop that starts executors' runs,
 * sweeps lapsed claims, makes repeats due after the last is done and delivers notices.
 *
 * Records changed outside the system's fns reach it as record-changed events (`exec/changes.ts`); since the hub tells
 * at most once, the index is reconciled with the records when the system starts, after the relations kept in the store
 * before they were record refs are moved into the records, and (once) the type and category keys of tasks kept from
 * before they were refs become ids, with the assignee refs written (`typerefs.ts`).
 */
import type { SystemImpl } from '@fnloom/sdk';
import type { TasksContract } from '../shared/index.ts';
import { PERSONAL_EDITION, type TaskEdition } from './access.ts';
import { calendarEntries } from './calendar.ts';
import { moveRelationsToRecords, onTaskRecordChanged, reconcile } from './exec/changes.ts';
import { Dispatcher } from './exec/dispatcher.ts';
import { execFns } from './exec/fns.ts';
import { executorKind } from './exec/kind.ts';
import { seriesKind } from './exec/series.ts';
import { guard, taskFns } from './fns.ts';
import { indexTask } from './records.ts';
import { Session, taskStoreOf } from './service.ts';
import { setupFns } from './setup.ts';
import type { TasksDb } from './store.ts';
import { moveTypesToRecords } from './typerefs.ts';
import { viewFnsImpl } from './views.ts';

/** What the implementation is built from: the clock (a test's fake one), the edition's seams, and the loop's pace. */
export interface TasksDeps {
  readonly clock?: () => number;
  readonly edition?: TaskEdition;
  /** How often the dispatcher runs by itself, in ms (0: only when nudged, for tests). */
  readonly tick?: number;
  /** A dispatcher the caller keeps (a test that drives it). */
  readonly dispatcher?: Dispatcher;
}

/** Build the tasks system's implementation. */
export function createTasksImpl(deps: TasksDeps = {}): SystemImpl<TasksContract['defs'], TasksDb> {
  const clock = deps.clock ?? Date.now;
  // the Enterprise seams follow the hub's capabilities, read when the system starts (a test's edition stays as given)
  const edition: { -readonly [K in keyof TaskEdition]: TaskEdition[K] } = { ...(deps.edition ?? PERSONAL_EDITION) };
  const dispatcher = deps.dispatcher ?? new Dispatcher({ clock, edition });
  const service = { clock, edition, nudge: () => { dispatcher.nudge(); } };
  return {
    fns: {
      ...taskFns(service),
      ...setupFns(service),
      ...execFns({ ...service, dispatcher }),
      ...viewFnsImpl(service),
      calendar: {
        async run(args, ctx) {
          return guard(ctx, async () => ctx.done({ entries: await calendarEntries(new Session(ctx, service), args) }));
        },
      },
    },
    kinds: {
      executor: executorKind(service),
      series: seriesKind(service),
    },
    onRecordChanged: async (change, ctx) => {
      await onTaskRecordChanged(change, { store: taskStoreOf(ctx.store), data: ctx.data, now: clock, embed: (texts) => ctx.llm.embed(texts), styles: ctx.config, emitter: ctx });
      dispatcher.nudge();
    },
    events: {
      run: async (event, ctx) => {
        await dispatcher.runEvent(event.run, event.update.type === 'status' ? event.update.status : undefined, ctx.store);
      },
    },
    lifecycle: {
      started: async (ctx) => {
        if (deps.edition === undefined) {
          const capabilities = await ctx.hubCapabilities().catch((): string[] => []);
          // only an audit log that keeps systems' entries (fnloom Enterprise's), not one that drops them (Pro's)
          edition.auditLog = capabilities.includes('audit.systems');
          edition.remoteExecutors = capabilities.includes('executors.remote');
        }
        // relations kept in the store before they were record refs go into the records, once
        await moveRelationsToRecords({ store: taskStoreOf(ctx.store), data: ctx.data, now: clock }).then((moved) => {
          if (moved.moved + moved.dropped + moved.left > 0) { ctx.log.info('tasks.relations.moved', moved); }
        }).catch((error: unknown) => {
          ctx.log.warn('tasks.relations.move_failed', { error: error instanceof Error ? error.message : String(error) });
        });
        // type and category keys become ids, and the assignee refs are written, once
        const store = taskStoreOf(ctx.store);
        await moveTypesToRecords({
          store, data: ctx.data,
          reindex: async (saved) => {
            const row = await store.row(saved.id);
            await store.serial(() => indexTask(store, saved.id, saved.version, saved.value, { created: row?.created ?? saved.createdAt, updated: saved.updatedAt }));
          },
        }).then((moved) => {
          if (moved !== undefined && moved.moved + moved.dropped + moved.left + moved.history > 0) { ctx.log.info('tasks.type_refs.moved', moved); }
        }).catch((error: unknown) => {
          ctx.log.warn('tasks.type_refs.move_failed', { error: error instanceof Error ? error.message : String(error) });
        });
        await reconcile({ store: taskStoreOf(ctx.store), data: ctx.data, now: clock, styles: ctx.config }).catch((error: unknown) => {
          ctx.log.warn('tasks.reconcile.failed', { error: error instanceof Error ? error.message : String(error) });
        });
        dispatcher.start(ctx, { ...(deps.tick === undefined ? {} : { every: deps.tick }) });
      },
      configured: (ctx) => { dispatcher.configure(ctx); return Promise.resolve(); },
      stopping: () => { dispatcher.stop(); return Promise.resolve(); },
    },
  };
}
