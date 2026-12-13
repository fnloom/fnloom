/**
 * Samples for "Ask in words" and generated fns: `hub/records_get_query`'s answer (a saved query over tasks, run once
 * with one value), the saved query's whole table when it is read (tasks as records, each naming a note by a ref), and
 * `hub/records_fns_generate`'s answer for tasks. The component tests and the mock hub share them.
 */
import { Json, QualifiedName, ResultTable } from '@fnloom/core';

export const ASK_QUESTION = 'Open tasks for Ada, soonest due first';
export const ASK_FN = QualifiedName.parse('hub/data.open_tasks_for_person');
export const ASK_PARAMS = { assignee: 'Ada' } as const;
export const ASK_TASK_TYPE = QualifiedName.parse('tasks/Task');
export const ASK_NOTE_TYPE = QualifiedName.parse('notes/Note');

/** What `hub/records_get_query` answers. */
export const SAMPLE_ASK_ANSWER = Json.parse({
  source: { name: 'hub', label: "The hub's data", dialect: 'sqlite' },
  fn: {
    name: ASK_FN, signature: `${ASK_FN}(assignee: text, limit?: num, offset?: num)`, version: 1, how: 'created',
    about: 'Open tasks.Task records for one assignee, soonest due first, with the note each is about.',
    call: `${ASK_FN}({"assignee": "Ada"})`, why: 'No saved query listed open tasks by assignee.',
  },
  query: { sql: 'select … from records', structured: { kind: 'select' }, params: ASK_PARAMS, writes: false },
  result: {
    shown: 'The person sees 3 rows as a table.', columns: [], rowCount: 3, total: 3, truncated: false, sort: [],
    sample: [], fn: { name: ASK_FN, signature: `${ASK_FN}(assignee: text)` },
  },
});

/** The saved query's table, read with its values: tasks as records, each naming a note. */
export const SAMPLE_ASK_TABLE: ResultTable = ResultTable.parse({
  columns: [
    { name: 'title', kind: 'text', nullable: false },
    { name: 'status', kind: 'text', nullable: false },
    { name: 'due_date', label: 'Due', kind: 'date', nullable: true },
    { name: 'note', kind: 'text', nullable: true, ref: ASK_NOTE_TYPE },
    { name: 'id', label: 'Task', kind: 'text', nullable: false, ref: ASK_TASK_TYPE, key: true },
  ],
  rows: [
    ['Water the plants #1', 'open', '2026-10-23', 'rec_note_1', 'rec_task_001'],
    ['Walk the dog #1', 'open', '2026-11-04', 'rec_note_2', 'rec_task_005'],
    ['Water the plants #2', 'open', '2026-11-16', null, 'rec_task_009'],
  ],
  titles: { rec_note_1: 'Plan the trip', rec_note_2: 'Groceries' },
  records: { type: ASK_TASK_TYPE, id: 'id' },
  offset: 0, limit: 50, total: 3, truncated: false, sort: [{ column: 'due_date', dir: 'asc' }],
});

/** What `hub/records_fns_generate` answers for tasks. */
export const SAMPLE_FNS_MADE = Json.parse({
  source: 'hub', type: 'tasks.Task',
  fns: [
    { fn: 'hub/data.tasks.Task_selectPage', signature: 'hub/data.tasks.Task_selectPage(limit?: num, offset?: num, sort?: text)', version: 1, status: 'created' },
    { fn: 'hub/data.tasks.Task_selectOne', signature: 'hub/data.tasks.Task_selectOne(id: text)', version: 1, status: 'created' },
    { fn: 'hub/data.tasks.Task_countByStatus', signature: 'hub/data.tasks.Task_countByStatus()', version: 2, status: 'updated' },
    { fn: 'hub/data.tasks.Task_statsPoints', signature: 'hub/data.tasks.Task_statsPoints()', version: 1, status: 'unchanged' },
    { fn: 'hub/data.tasks.Task_bucketsDueDate', signature: 'hub/data.tasks.Task_bucketsDueDate(unit: text, from?: date, to?: date)', version: 1, status: 'created' },
  ],
  skipped: [{ name: 'remove', why: 'Tasks are removed through their system, not a query.' }],
});

/** What `widgets/save_widget` answers. */
export const SAMPLE_SAVED_WIDGET = Json.parse({ fn: 'widgets/open_tasks_for_person', version: 1, created: true });
