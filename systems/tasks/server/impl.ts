/**
 * The tasks system's implementation: the task fns (`fns.ts`), the setup fns (`setup.ts`), the pages' reads
 * (`views.ts`), and the store kept in step
 * with records changed elsewhere (`records.ts`, wired below once the hub sends record-changed events).
 */
import type { SystemImpl } from '@fnloom/sdk';
import type { TasksContract } from '../shared/index.ts';
import { PERSONAL_EDITION, type TaskEdition } from './access.ts';
import { taskFns } from './fns.ts';
import { setupFns } from './setup.ts';
import type { TasksDb } from './store.ts';
import { viewFnsImpl } from './views.ts';

/** What the implementation is built from: the clock (a test's fake one) and the edition's seams. */
export interface TasksDeps {
  readonly clock?: () => number;
  readonly edition?: TaskEdition;
}

/** Build the tasks system's implementation. */
export function createTasksImpl(deps: TasksDeps = {}): SystemImpl<TasksContract['defs'], TasksDb> {
  const service = { clock: deps.clock ?? Date.now, edition: deps.edition ?? PERSONAL_EDITION };
  return {
    fns: { ...taskFns(service), ...setupFns(service), ...viewFnsImpl(service) },
    // Record-changed events (the hub's addition, in progress): `events.records = (event, ctx) =>
    // onRecordChanged(recordChangeOf(event), { store: new TaskStore(ctx.store), data: ctx.data, now: service.clock })`
    // once `SystemEvent` has the type; until then edits made on the Data page reach the index on the task's next save.
  };
}
