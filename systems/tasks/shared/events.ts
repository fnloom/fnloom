/**
 * The events the tasks system emits (`tasks/<name>`), declared in its contract's `events`. They say what a change
 * means; the hub's own record events (`tasks/Task.created`, `.updated`, `.removed`, and the same for boards, types,
 * categories, players and executors) say that a row changed, so nothing here repeats them:
 *
 * - **Task moments**: a state change (once per change, whoever made it: a person, an agent, an executor, an edit on the
 *   Data page or a claim that ran out), the convenience events for done, failed, cancelled and review, a new assignee
 *   or executor, unblocked and ready (worked out from the graph), and the scans: due soon, overdue and scheduled time
 *   (once per task per date).
 * - **Claims**: taken, released, ran out.
 * - **Relations, comments and attachments** (the Comment and Attachment record events start off: these say it better).
 * - **Executors, levels and repeats**: a run started and finished, a start refused, a level begun and ended, a repeat
 *   made, skipped or stopped, and the critical path changed (off by default).
 * - **Boards and caps**: paused and resumed, people added and removed, the board's spend cap reached, an agent's cap
 *   on task changes reached.
 */
import { event, g } from '@fnloom/sdk';
import { PRIORITIES, TASK_STATES } from './states.ts';
import { Assignee } from './types.ts';
import { RELATION_KINDS } from './graph.ts';

/** What started an executor's run: a ready task, a request (`tasks/run`), its scheduled time, or a level run. */
export const EXEC_TRIGGERS = ['ready', 'request', 'scheduled', 'level'] as const;
/** How an executor's run on a task ended (`EXEC_OUTCOMES` in the contract's own words). */
const RUN_OUTCOMES = ['done', 'review', 'failed', 'sent', 'skipped', 'released', 'cancelled', 'refused', 'timeout'] as const;

const TASK = g.field(g.text(), { docs: 'The task\'s record id (tasks/Task).' });
const NAME = g.field(g.text(), { docs: 'The task\'s name when it happened.' });
const BOARD = g.field(g.text(), { docs: 'The board\'s record id (tasks/Board).' });
const BY = g.field(g.text(), { docs: 'Who did it: a person\'s actor id, an agent fn, or `tasks` for the system itself.' });
const BY_OPT = g.field(g.optional(g.text()), { docs: 'Who did it: a person\'s actor id, an agent fn, or `tasks` for the system itself.' });
const ASSIGNEE = g.field(g.optional(Assignee), { docs: 'Who is responsible for it (a person, group, agent, chat, Claude Code session or player).' });
const STATE = g.enum([...TASK_STATES]);
const LEVEL_RUN = g.field(g.text(), { docs: 'The tasks/run_level run working through the plan.' });
const ON_TASK = { record: { type: 'tasks/Task', field: 'task' } } as const;
const ABOUT_TASK = { record: 'tasks/Task', field: 'task' } as const;
const ON_BOARD = { record: { type: 'tasks/Board', field: 'board' } } as const;
const ABOUT_BOARD = { record: 'tasks/Board', field: 'board' } as const;

const SAMPLE_ASSIGNEE = { kind: 'person', id: 'act_1', name: 'Sam' } as const;

/** Task changes: state, assignee, readiness and dates. */
const taskEvents = {
  'task.state_changed': event({
    group: 'tasks',
    description: 'A task moved from one state to another (draft, open, active, waiting, review, failed, done, cancelled). Fires once per change, whoever made it: a person, an agent, an executor, an edit on the Data page, or a claim that ran out. Not for a sub-status change within one state, nor for other fields (tasks/Task.updated says those).',
    title: 'Task "{{name}}" went from {{from}} to {{to}}',
    payload: g.obj({
      task: TASK, name: NAME, board: BOARD,
      from: g.field(g.optional(STATE), { docs: 'The state before (absent when the system had never seen the task).' }),
      to: g.field(STATE, { docs: 'The state after.' }),
      subStatus: g.field(g.optional(g.text()), { docs: 'Its sub-status after the change, when it has one.' }),
      assignee: ASSIGNEE, by: BY_OPT,
      note: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'Why, in the words of whoever changed it (or the system\'s, for a claim that ran out).' }),
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name', 'note'], search: { text: ['name', 'note'], embed: true },
    sample: { task: 'rec_1', name: 'Write the release notes', board: 'rec_b1', from: 'active', to: 'done', assignee: SAMPLE_ASSIGNEE, by: 'act_1', note: 'Shipped with 2.4.' },
    rate: { perMinute: 1200 },
  }),
  'task.done': event({
    group: 'tasks',
    description: 'A task was finished: its state became done (from a person, an agent, an executor, or review accepted). Fires with task.state_changed; listen here to react only to finished work. Not for a task sent to review (task.review_needed) or cancelled (task.cancelled).',
    title: 'Task "{{name}}" is done',
    payload: g.obj({
      task: TASK, name: NAME, board: BOARD, assignee: ASSIGNEE, by: BY_OPT,
      result: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'The start of its result, up to 500 characters.' }),
      resultRef: g.field(g.optional(g.text()), { docs: 'A resource, artifact or run the result is in.' }),
      actualTime: g.field(g.optional(g.num({ min: 0 })), { docs: 'How long it took, in ms, when known.' }),
      spent: g.field(g.optional(g.num({ min: 0 })), { docs: 'What its runs spent, in USD.' }),
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name', 'result'], search: { text: ['name', 'result'], embed: true },
    sample: { task: 'rec_1', name: 'Write the release notes', board: 'rec_b1', assignee: SAMPLE_ASSIGNEE, by: 'act_1', result: 'Notes are in the wiki.', actualTime: 5_400_000 },
  }),
  'task.failed': event({
    group: 'tasks',
    description: 'A task failed: its state became failed (an agent or executor couldn\'t do it, or someone marked it so), with why. Fires with task.state_changed.',
    title: 'Task "{{name}}" failed: {{reason}}',
    payload: g.obj({
      task: TASK, name: NAME, board: BOARD, assignee: ASSIGNEE, by: BY_OPT,
      reason: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'Why it failed.' }),
      execRun: g.field(g.optional(g.text()), { docs: 'The executor\'s run that failed it, when one did.' }),
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name', 'reason'], search: { text: ['name', 'reason'], embed: true },
    sample: { task: 'rec_1', name: 'Deploy the site', board: 'rec_b1', assignee: { kind: 'agent', id: 'code/deployer' }, by: 'code/deployer', reason: 'The build failed: 3 type errors.' },
  }),
  'task.cancelled': event({
    group: 'tasks',
    description: 'A task was cancelled: it won\'t be done. Whatever waited only for it is unblocked (task.unblocked). Fires with task.state_changed.',
    title: 'Task "{{name}}" was cancelled',
    payload: g.obj({
      task: TASK, name: NAME, board: BOARD, assignee: ASSIGNEE, by: BY_OPT,
      reason: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'Why.' }),
      duplicateOf: g.field(g.optional(g.text()), { docs: 'The task it duplicates, when it was cancelled as a duplicate.' }),
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name', 'reason'], search: { text: ['name', 'reason'], embed: false },
    sample: { task: 'rec_1', name: 'Order the banners', board: 'rec_b1', by: 'act_1', reason: 'The event moved online.' },
  }),
  'task.review_needed': event({
    group: 'tasks',
    description: 'A task is finished but waits for someone to accept it (its state became review): its type asks for review, or an executor\'s done checks went unanswered. Fires with task.state_changed.',
    title: 'Task "{{name}}" needs review',
    payload: g.obj({
      task: TASK, name: NAME, board: BOARD, assignee: ASSIGNEE, by: BY_OPT,
      note: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'What the reviewer should check, when said.' }),
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name', 'note'], search: { text: ['name', 'note'], embed: false },
    sample: { task: 'rec_1', name: 'Draft the blog post', board: 'rec_b1', assignee: SAMPLE_ASSIGNEE, by: 'claude/writer', note: 'Check the figures in the second section.' },
  }),
  'task.assigned': event({
    group: 'tasks',
    description: 'A task got a new assignee (who is responsible) or a new executor (what does the work), or lost one. Fires for a task made with an assignee too. Not for other field changes.',
    title: 'Task "{{name}}" assigned',
    payload: g.obj({
      task: TASK, name: NAME, board: BOARD,
      from: g.field(g.optional(Assignee), { docs: 'The assignee before.' }),
      to: g.field(g.optional(Assignee), { docs: 'The assignee after (absent: unassigned).' }),
      executorFrom: g.field(g.optional(g.text()), { docs: 'The executor before (a tasks/Executor record id).' }),
      executorTo: g.field(g.optional(g.text()), { docs: 'The executor after.' }),
      by: BY_OPT,
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name'], search: { text: ['name'], embed: false },
    sample: { task: 'rec_1', name: 'Write the release notes', board: 'rec_b1', to: SAMPLE_ASSIGNEE, by: 'act_2' },
  }),
  'task.unblocked': event({
    group: 'tasks',
    description: 'A task no longer waits for anything: the last open task blocking it (or its parent) was finished or cancelled. It may still not be ready (a later start date, or not open): task.ready says that.',
    title: 'Task "{{name}}" is unblocked',
    payload: g.obj({
      task: TASK, name: NAME, board: BOARD, assignee: ASSIGNEE,
      blocker: g.field(g.optional(g.text()), { docs: 'The blocker that closed last, when known.' }),
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name'], search: { text: ['name'], embed: false },
    sample: { task: 'rec_2', name: 'Publish the release notes', board: 'rec_b1', assignee: SAMPLE_ASSIGNEE, blocker: 'rec_1' },
    rate: { perMinute: 1200 },
  }),
  'task.ready': event({
    group: 'tasks',
    description: 'A task became ready to work on: open, nothing it waits for is open, and its start date (if any) has come. The moment an executor that starts "when ready" picks it up. Fires once each time it becomes ready (a new task with no blockers too), not while it stays ready.',
    title: 'Task "{{name}}" is ready',
    payload: g.obj({
      task: TASK, name: NAME, board: BOARD, assignee: ASSIGNEE,
      level: g.field(g.optional(g.num({ min: 0, whole: true })), { docs: 'Its level in the plan (0: nothing before it).' }),
      executor: g.field(g.optional(g.text()), { docs: 'Its executor, when it has one.' }),
      priority: g.field(g.optional(g.enum([...PRIORITIES])), { docs: 'Its priority.' }),
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name'], search: { text: ['name'], embed: false },
    sample: { task: 'rec_2', name: 'Publish the release notes', board: 'rec_b1', assignee: SAMPLE_ASSIGNEE, level: 1, priority: 'high' },
    rate: { perMinute: 1200 },
  }),
  'task.due_soon': event({
    group: 'tasks',
    description: 'A task not yet done comes due soon: within its board\'s "due soon" window (24 hours unless the board says otherwise). Found by a scan each minute; fires once per task and due date (a new due date can fire again).',
    title: 'Task "{{name}}" is due {{due}}',
    payload: g.obj({ task: TASK, name: NAME, board: BOARD, due: g.field(g.timestamp(), { docs: 'When it is due.' }), state: g.field(STATE, { docs: 'Its state now.' }), assignee: ASSIGNEE }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name'], search: { text: ['name'], embed: false },
    sample: { task: 'rec_1', name: 'Send the invoices', board: 'rec_b1', due: new Date('2026-12-20T17:00:00Z'), state: 'open', assignee: SAMPLE_ASSIGNEE },
  }),
  'task.overdue': event({
    group: 'tasks',
    description: 'A task\'s due date passed and it is not done or cancelled. Found by a scan each minute; fires once per task and due date (moving the due date and missing it again fires again). Tasks overdue for more than a week before the scan first saw them are left alone.',
    title: 'Task "{{name}}" is overdue (was due {{due}})',
    payload: g.obj({ task: TASK, name: NAME, board: BOARD, due: g.field(g.timestamp(), { docs: 'When it was due.' }), state: g.field(STATE, { docs: 'Its state now.' }), assignee: ASSIGNEE }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name'], search: { text: ['name'], embed: true },
    sample: { task: 'rec_1', name: 'Send the invoices', board: 'rec_b1', due: new Date('2026-12-20T17:00:00Z'), state: 'active', assignee: SAMPLE_ASSIGNEE },
  }),
  'task.scheduled_time': event({
    group: 'tasks',
    description: 'A task\'s scheduled time arrived (when it was planned to be worked on), and it is not done or cancelled. Found by a scan each minute; fires once per task and scheduled time, only within a day of it.',
    title: 'Task "{{name}}" is scheduled now',
    payload: g.obj({ task: TASK, name: NAME, board: BOARD, scheduled: g.field(g.timestamp(), { docs: 'Its scheduled time.' }), state: g.field(STATE, { docs: 'Its state now.' }), assignee: ASSIGNEE, executor: g.field(g.optional(g.text()), { docs: 'Its executor, when it has one.' }) }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name'], search: { text: ['name'], embed: false },
    sample: { task: 'rec_1', name: 'Water the plants', board: 'rec_b1', scheduled: new Date('2026-12-20T08:00:00Z'), state: 'open' },
  }),
};

/** Claims: an agent or executor holding a task while it works on it. */
const claimEvents = {
  'task.claimed': event({
    group: 'tasks',
    description: 'Someone claimed a task to work on it (tasks/claim, or an executor starting on it): they hold it until the lease runs out unless they renew it. Not for a renewal.',
    title: '{{holder}} claimed "{{name}}"',
    payload: g.obj({ task: TASK, name: NAME, board: BOARD, holder: g.field(g.text(), { docs: 'Who holds it: an actor id, an agent fn, or an executor (`executor:<id>`).' }), until: g.field(g.timestamp(), { docs: 'When the claim runs out unless renewed.' }) }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name'],
    sample: { task: 'rec_1', name: 'Write the release notes', board: 'rec_b1', holder: 'code/writer', until: new Date('2026-12-14T09:30:00Z') },
    audit: true,
  }),
  'task.released': event({
    group: 'tasks',
    description: 'The holder of a claim gave the task back unfinished (tasks/release, or an executor\'s run that ended without finishing it): it is open for someone else.',
    title: '{{holder}} released "{{name}}"',
    payload: g.obj({ task: TASK, name: NAME, board: BOARD, holder: g.field(g.text(), { docs: 'Who held it.' }), note: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'Why, when said.' }) }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name', 'note'],
    sample: { task: 'rec_1', name: 'Write the release notes', board: 'rec_b1', holder: 'code/writer', note: 'Needs the final numbers first.' },
    audit: true,
  }),
  'task.claim_lapsed': event({
    group: 'tasks',
    description: 'A claim ran out without being renewed: the holder stopped (crashed, or forgot), and the task went back to open for someone else.',
    title: 'The claim on "{{name}}" by {{holder}} ran out',
    payload: g.obj({ task: TASK, name: NAME, board: BOARD, holder: g.field(g.text(), { docs: 'Who held it.' }) }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name'],
    sample: { task: 'rec_1', name: 'Write the release notes', board: 'rec_b1', holder: 'code/writer' },
  }),
};

/** Relations, comments and attachments. */
const linkEvents = {
  'task.related': event({
    group: 'tasks',
    description: 'Two tasks were linked: a parent and child, one blocking another, related, a duplicate, a repeat or one found while doing the other. `from` and `to` read as "from <kind> to" (the parent, the blocker).',
    title: 'Linked {{from}} {{kind}} {{to}}',
    payload: g.obj({
      from: g.field(g.text(), { docs: 'The first task (the parent, the blocker, the original).' }), to: g.field(g.text(), { docs: 'The second task.' }),
      kind: g.field(g.enum([...RELATION_KINDS]), { docs: 'What the link means.' }), by: BY,
    }),
    subject: { record: 'tasks/Task', field: 'to' }, audience: { record: { type: 'tasks/Task', field: 'to' } },
    sample: { from: 'rec_1', to: 'rec_2', kind: 'blocks', by: 'act_1' },
  }),
  'task.unrelated': event({
    group: 'tasks',
    description: 'A link between two tasks was removed (tasks/unrelate).',
    title: 'Unlinked {{from}} {{kind}} {{to}}',
    payload: g.obj({
      from: g.field(g.text(), { docs: 'The first task.' }), to: g.field(g.text(), { docs: 'The second task.' }),
      kind: g.field(g.enum([...RELATION_KINDS]), { docs: 'What the link meant.' }), by: BY,
    }),
    subject: { record: 'tasks/Task', field: 'to' }, audience: { record: { type: 'tasks/Task', field: 'to' } },
    sample: { from: 'rec_1', to: 'rec_2', kind: 'blocks', by: 'act_1' },
  }),
  'task.commented': event({
    group: 'tasks',
    description: 'Someone commented on a task (a person, an agent, or the system noting a skipped repeat). The text is the comment\'s start.',
    title: 'Comment on "{{name}}"',
    payload: g.obj({
      task: TASK, name: NAME, comment: g.field(g.text(), { docs: 'The comment\'s record id (tasks/Comment).' }), by: BY,
      text: g.field(g.text({ maxLength: 500 }), { docs: 'The comment, up to 500 characters.' }),
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name', 'text'], search: { text: ['name', 'text'], embed: true },
    sample: { task: 'rec_1', name: 'Write the release notes', comment: 'rec_c1', by: 'act_2', text: 'Mention the new export.' },
  }),
  'task.attached': event({
    group: 'tasks',
    description: 'A resource, file or run was attached to a task.',
    title: 'Attached {{label}} to "{{name}}"',
    payload: g.obj({
      task: TASK, name: NAME, attachment: g.field(g.text(), { docs: 'The attachment\'s record id (tasks/Attachment).' }),
      uri: g.field(g.text(), { docs: 'What was attached: a resource URI, a file or a run.' }), label: g.field(g.text(), { docs: 'Its name.' }), by: BY,
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name', 'label'], search: { text: ['name', 'label'], embed: false },
    sample: { task: 'rec_1', name: 'Write the release notes', attachment: 'rec_a1', uri: 'fs://docs/notes.md', label: 'notes.md', by: 'act_1' },
  }),
};

/** Executors, levels, repeats and the critical path. */
const workEvents = {
  'executor.run_started': event({
    group: 'tasks',
    description: 'An executor started working on a task: its run began (when the task was ready, on request, at its scheduled time, or as part of a level run).',
    title: '{{executorName}} started on "{{name}}"',
    payload: g.obj({
      exec: g.field(g.text(), { docs: 'The executor run\'s key in the tasks system.' }), task: TASK, name: NAME, board: BOARD,
      executor: g.field(g.text(), { docs: 'The executor\'s record id (tasks/Executor).' }), executorName: g.field(g.text(), { docs: 'The executor\'s name.' }),
      run: g.field(g.text(), { docs: 'The hub run doing the work.' }), trigger: g.field(g.enum([...EXEC_TRIGGERS]), { docs: 'What started it.' }),
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name'],
    sample: { exec: 'tasks:rec_1:1', task: 'rec_1', name: 'Write the release notes', board: 'rec_b1', executor: 'rec_e1', executorName: 'Writer', run: 'run_1', trigger: 'ready' },
    audit: true,
  }),
  'executor.run_finished': event({
    group: 'tasks',
    description: 'An executor\'s run on a task ended: done, sent to review, failed, handed to a chat, skipped, released, cancelled, refused or timed out, with what it spent and how long it took.',
    title: '{{executorName}} on "{{name}}": {{outcome}}',
    payload: g.obj({
      exec: g.field(g.text(), { docs: 'The executor run\'s key.' }), task: TASK, name: NAME, board: BOARD,
      executor: g.field(g.text(), { docs: 'The executor\'s record id.' }), executorName: g.field(g.text(), { docs: 'The executor\'s name.' }),
      run: g.field(g.text(), { docs: 'The hub run.' }), outcome: g.field(g.enum([...RUN_OUTCOMES]), { docs: 'How it ended.' }),
      spent: g.field(g.num({ min: 0 }), { docs: 'What the run spent, in USD.' }), ms: g.field(g.num({ min: 0 }), { docs: 'How long it took, in ms.' }),
      note: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'Why, for an outcome other than done.' }),
    }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name', 'note'], search: { text: ['name', 'note'], embed: false },
    sample: { exec: 'tasks:rec_1:1', task: 'rec_1', name: 'Write the release notes', board: 'rec_b1', executor: 'rec_e1', executorName: 'Writer', run: 'run_1', outcome: 'done', spent: 0.04, ms: 95_000 },
    audit: true,
  }),
  'executor.refused': event({
    group: 'tasks',
    description: 'A run asked of an executor (tasks/run, tasks/run_level) was refused before it started, because something must change first: the executor is off or gone, the board is paused or at its spend cap, or the admin no longer allows its kind. Not for a run that only waits (its limits for the day or at once).',
    title: 'Didn\'t start "{{name}}": {{why}}',
    payload: g.obj({ task: TASK, name: NAME, board: BOARD, executor: g.field(g.text(), { docs: 'The executor\'s record id.' }), why: g.field(g.text(), { docs: 'Why, in words.' }) }),
    subject: ABOUT_TASK, audience: ON_TASK, untrusted: ['name'],
    sample: { task: 'rec_1', name: 'Write the release notes', board: 'rec_b1', executor: 'rec_e1', why: 'The board "Launch" is paused: nothing starts on it.' },
  }),
  'level.started': event({
    group: 'tasks',
    description: 'tasks/run_level began a level of a plan: its ready tasks start through their executors, in parallel.',
    title: 'Level {{level}} started ({{count}} tasks)',
    payload: g.obj({
      board: g.field(g.optional(g.text()), { docs: 'The board, when the level run named one.' }), parent: g.field(g.optional(g.text()), { docs: 'The parent task, when the level run is under one.' }),
      level: g.field(g.num({ min: 0, whole: true }), { docs: 'Which level (0 first).' }), tasks: g.field(g.list(g.text()), { docs: 'Its tasks.' }), count: g.field(g.num({ min: 0, whole: true }), { docs: 'How many.' }),
      run: LEVEL_RUN,
    }),
    audience: { run: 'run' }, subject: { kind: 'run', field: 'run' },
    sample: { board: 'rec_b1', level: 0, tasks: ['rec_1', 'rec_2'], count: 2, run: 'run_1' },
  }),
  'level.finished': event({
    group: 'tasks',
    description: 'A level tasks/run_level began has ended: each task finished, failed or didn\'t finish in time. When one failed, the next level is not started.',
    title: 'Level {{level}} finished: {{done}} done, {{failed}} not',
    payload: g.obj({
      board: g.field(g.optional(g.text()), { docs: 'The board, when the level run named one.' }), parent: g.field(g.optional(g.text()), { docs: 'The parent task, when the level run is under one.' }),
      level: g.field(g.num({ min: 0, whole: true }), { docs: 'Which level.' }), tasks: g.field(g.list(g.text()), { docs: 'Its tasks.' }),
      done: g.field(g.num({ min: 0, whole: true }), { docs: 'How many were done (or sent to review).' }), failed: g.field(g.num({ min: 0, whole: true }), { docs: 'How many failed or didn\'t finish.' }),
      run: LEVEL_RUN,
    }),
    audience: { run: 'run' }, subject: { kind: 'run', field: 'run' },
    sample: { board: 'rec_b1', level: 0, tasks: ['rec_1', 'rec_2'], done: 2, failed: 0, run: 'run_1' },
  }),
  'series.task_made': event({
    group: 'tasks',
    description: 'A repeat series made its next task (on its schedule, or the gap after the last was done).',
    title: 'Repeat "{{name}}" made task {{n}}',
    payload: g.obj({ series: g.field(g.text(), { docs: 'The series\' id.' }), name: NAME, task: TASK, n: g.field(g.num({ min: 1, whole: true }), { docs: 'How many it has made, this one included.' }), owner: g.field(g.text(), { docs: 'The series\' owner.' }) }),
    subject: ABOUT_TASK, audience: [ON_TASK, { person: 'owner' }], untrusted: ['name'],
    sample: { series: 'ser_1', name: 'Water the plants', task: 'rec_9', n: 4, owner: 'act_1' },
  }),
  'series.skipped': event({
    group: 'tasks',
    description: 'A repeat series didn\'t make its next task this time: the last one is still open, its check fn said no, or its condition didn\'t hold.',
    title: 'Repeat "{{name}}" skipped: {{why}}',
    payload: g.obj({ series: g.field(g.text(), { docs: 'The series\' id.' }), name: NAME, why: g.field(g.text(), { docs: 'Why, in words.' }), open: g.field(g.optional(g.text()), { docs: 'The last task, when it is still open.' }), owner: g.field(g.text(), { docs: 'The series\' owner.' }) }),
    audience: { person: 'owner' }, untrusted: ['name', 'why'],
    sample: { series: 'ser_1', name: 'Water the plants', why: 'The last one is still open.', open: 'rec_8', owner: 'act_1' },
  }),
  'series.stopped': event({
    group: 'tasks',
    description: 'A repeat series was stopped (tasks/repeat_stop): no more tasks are made. The tasks it made stay.',
    title: 'Repeat "{{name}}" stopped',
    payload: g.obj({ series: g.field(g.text(), { docs: 'The series\' id.' }), name: NAME, by: BY, owner: g.field(g.text(), { docs: 'The series\' owner.' }) }),
    audience: { person: 'owner' }, untrusted: ['name'],
    sample: { series: 'ser_1', name: 'Water the plants', by: 'act_1', owner: 'act_1' },
    audit: true,
  }),
  'critical_path.changed': event({
    group: 'tasks',
    description: 'The tasks on a board\'s critical path (the chain that decides when its plan can finish) changed. Off by default: it can change on many edits.',
    title: 'The critical path of a board changed ({{count}} tasks)',
    payload: g.obj({ board: BOARD, tasks: g.field(g.list(g.text()), { docs: 'The critical tasks now, in no order.' }), count: g.field(g.num({ min: 0, whole: true }), { docs: 'How many.' }), finish: g.field(g.optional(g.timestamp()), { docs: 'When the plan can finish at the earliest, when known.' }) }),
    subject: ABOUT_BOARD, audience: ON_BOARD,
    sample: { board: 'rec_b1', tasks: ['rec_1', 'rec_2'], count: 2, finish: new Date('2026-12-22T17:00:00Z') },
    default: 'off',
  }),
};

/** Boards and caps. */
const boardEvents = {
  'board.paused': event({
    group: 'setup',
    description: 'A board was paused (pause-all): no executor starts on it until it is resumed.',
    title: 'Board "{{name}}" paused',
    payload: g.obj({ board: BOARD, name: g.field(g.text(), { docs: 'The board\'s name.' }), by: BY_OPT }),
    subject: ABOUT_BOARD, audience: ON_BOARD, untrusted: ['name'],
    sample: { board: 'rec_b1', name: 'Launch', by: 'act_1' }, audit: true,
  }),
  'board.resumed': event({
    group: 'setup',
    description: 'A paused board was resumed: its executors start again.',
    title: 'Board "{{name}}" resumed',
    payload: g.obj({ board: BOARD, name: g.field(g.text(), { docs: 'The board\'s name.' }), by: BY_OPT }),
    subject: ABOUT_BOARD, audience: ON_BOARD, untrusted: ['name'],
    sample: { board: 'rec_b1', name: 'Launch', by: 'act_1' }, audit: true,
  }),
  'board.member_added': event({
    group: 'setup',
    description: 'A person or group was put on a board, or their role there changed (viewer, editor, admin).',
    title: '{{member}} is on board "{{name}}" as {{role}}',
    payload: g.obj({ board: BOARD, name: g.field(g.text(), { docs: 'The board\'s name.' }), member: g.field(g.text(), { docs: 'The person\'s or group\'s actor id.' }), role: g.field(g.enum(['viewer', 'editor', 'admin']), { docs: 'Their role now.' }), by: BY_OPT }),
    subject: ABOUT_BOARD, audience: [ON_BOARD, { person: 'member' }], untrusted: ['name'],
    sample: { board: 'rec_b1', name: 'Launch', member: 'act_2', role: 'editor', by: 'act_1' }, audit: true,
  }),
  'board.member_removed': event({
    group: 'setup',
    description: 'A person or group was taken off a board: they no longer see its tasks.',
    title: '{{member}} left board "{{name}}"',
    payload: g.obj({ board: BOARD, name: g.field(g.text(), { docs: 'The board\'s name.' }), member: g.field(g.text(), { docs: 'The person\'s or group\'s actor id.' }), by: BY_OPT }),
    subject: ABOUT_BOARD, audience: [ON_BOARD, { person: 'member' }], untrusted: ['name'],
    sample: { board: 'rec_b1', name: 'Launch', member: 'act_2', by: 'act_1' }, audit: true,
  }),
  'board.spend_cap_reached': event({
    group: 'setup',
    description: 'Executors on a board have spent its spend cap: nothing more starts there until someone raises it. Fires once per board and cap.',
    title: 'Board "{{name}}" reached its spend cap',
    payload: g.obj({ board: BOARD, name: g.field(g.text(), { docs: 'The board\'s name.' }), cap: g.field(g.num({ min: 0 }), { docs: 'The cap, in USD.' }), spent: g.field(g.num({ min: 0 }), { docs: 'What its executors spent, in USD.' }) }),
    subject: ABOUT_BOARD, audience: ON_BOARD, untrusted: ['name'],
    sample: { board: 'rec_b1', name: 'Launch', cap: 20, spent: 20.13 },
  }),
  'agent_cap.reached': event({
    group: 'setup',
    description: 'An agent hit a cap on task changes (per run, or per person per day) and was refused: a person must let it go on, or wait until tomorrow. Fires once per run or day.',
    title: '{{agent}} reached its {{kind}} cap of {{cap}} task changes',
    payload: g.obj({
      agent: g.field(g.text(), { docs: 'The agent fn.' }), person: g.field(g.text(), { docs: 'The person it works for.' }),
      run: g.field(g.optional(g.text()), { docs: 'Its run.' }), kind: g.field(g.enum(['run', 'day']), { docs: 'Which cap: per run, or per person per day.' }),
      cap: g.field(g.num({ min: 1, whole: true }), { docs: 'The cap (the tasks config\'s agentChangesPerRun or agentChangesPerDay).' }),
    }),
    subject: { kind: 'person', field: 'person' }, audience: [{ person: 'person' }, 'admins'],
    sample: { agent: 'code/planner', person: 'act_1', run: 'run_1', kind: 'run', cap: 200 },
  }),
};

/** Every event the tasks system emits, as its contract's `events`. */
export const tasksEvents = { ...taskEvents, ...claimEvents, ...linkEvents, ...workEvents, ...boardEvents };
