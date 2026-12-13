/**
 * The tasks pages' view logic: filters to and from the URL and into fn args, the tree (roll-ups, collapsing,
 * reparenting), the board (columns, lanes, counts, the moves a drag makes), the graph's encoding and layout, and the
 * gantt's groups; and the shared roll-up and table the server's `tasks/table` gives.
 */
import { describe, expect, it } from 'vitest';
import { tasksTable, type TaskRow } from '../shared/index.ts';
import { boardOf, choiceFields, columnsFor, dropChange, dueBucket, fieldGrouping, groupingFrom, groupingLabel, groupsOf, moveArgs, moveFor, NONE, nextStates } from './logic/board.ts';
import { argsOf, assigneeOf, dueRange, filtersOf, keepsOnPage, pillsOf, queryOf, searchArgsOf } from './logic/filters.ts';
import { dueWords, durationWords } from './logic/format.ts';
import { withGroups } from './logic/gantt.ts';
import { layOut, neighboursOf, nodeLooks, nodeSize, NODE_MAX, NODE_MIN, rowsByLevel, shownEdges, STATE_COLORS } from './logic/graph.ts';
import { NEW_REPEAT, repeatArgs, repeatProblem, repeatWords } from './logic/repeat.ts';
import { parentsIn, reparent, treeOf, visibleRows } from './logic/tree.ts';

const HOUR = 3_600_000;
const NOW = new Date(2026, 11, 12, 10, 0).getTime();

/** A problem's words, or '' when there is none. */
const problemOf = (answer: object): string => ('problem' in answer && typeof answer.problem === 'string' ? answer.problem : '');
/** A cell as text. */
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

const task = (id: string, extra: Partial<TaskRow> = {}): TaskRow => ({
  id, name: id, state: 'open', board: 'b1', priority: 'normal', categories: [], created: new Date(NOW - 10 * HOUR), updated: new Date(NOW - HOUR),
  ready: true, blocked: false, critical: false, version: 1, ...extra,
});

describe('filters and the URL', () => {
  it('keeps sub-statuses in the URL by text, and passes them to the fns', () => {
    const filters = filtersOf({ sub: 'Waiting on vendor|Coding, part 2' });
    expect(filters.subStatuses).toEqual(['Waiting on vendor', 'Coding, part 2']);
    expect(queryOf(filters)['sub']).toBe('Waiting on vendor|Coding, part 2');
    expect(argsOf(filters, NOW)).toEqual({ subStatuses: ['Waiting on vendor', 'Coding, part 2'] });
    expect(pillsOf(filters).map((p) => p.label)).toEqual(['Sub-status: Waiting on vendor, Coding, part 2']);
    expect(pillsOf(filtersOf({ state: 'open' }), { state: () => 'To do' }).map((p) => p.label)).toEqual(['To do']);
  });

  it('reads every key and writes them back the same', () => {
    const query = { board: 'rec_b', q: 'launch', state: 'open,active', type: 'bug', cat: 'web,docs', priority: 'high', assignee: 'agent:code/builder', due: 'week', ready: 'yes', critical: 'no' };
    const filters = filtersOf(query);
    expect(filters).toMatchObject({ board: 'rec_b', text: 'launch', states: ['open', 'active'], types: ['bug'], categories: ['web', 'docs'], priorities: ['high'], assignee: { kind: 'agent', id: 'code/builder' }, due: 'week', ready: true, critical: false });
    const back = Object.fromEntries(Object.entries(queryOf(filters)).filter(([, v]) => v !== undefined));
    expect(back).toEqual(query);
  });

  it('drops what it does not understand and clears empty keys', () => {
    const filters = filtersOf({ state: 'open,sleeping', priority: 'huge', assignee: 'robot', due: 'someday', from: 'x' });
    expect(filters.states).toEqual(['open']);
    expect(filters.priorities).toEqual([]);
    expect(filters.assignee).toBeUndefined();
    expect(filters.due).toBeUndefined();
    expect(queryOf(filters)).toMatchObject({ state: 'open', priority: undefined, assignee: undefined, due: undefined, from: undefined });
  });

  it('keeps a due range only with a day on one end', () => {
    expect(filtersOf({ due: 'range' }).due).toBeUndefined();
    expect(filtersOf({ due: 'range', from: '2026-12-01' })).toMatchObject({ due: 'range', from: '2026-12-01' });
    expect(queryOf(filtersOf({ due: 'week', from: '2026-12-01' }))['from']).toBeUndefined();
  });

  it('reads assignees: me, nobody, a kind, one', () => {
    expect(assigneeOf('me')).toEqual({ me: true });
    expect(assigneeOf('none')).toEqual({ none: true });
    expect(assigneeOf('player')).toEqual({ kind: 'player' });
    expect(assigneeOf('person:act_1')).toEqual({ kind: 'person', id: 'act_1' });
  });

  it('turns due presets into ranges in the person\'s day', () => {
    expect(dueRange({ due: 'overdue' }, NOW)).toEqual({ dueBefore: '2026-12-12T10:00' });
    expect(dueRange({ due: 'today' }, NOW)).toEqual({ dueAfter: '2026-12-12T00:00', dueBefore: '2026-12-13T00:00' });
    expect(dueRange({ due: 'week' }, NOW)).toEqual({ dueAfter: '2026-12-12T00:00', dueBefore: '2026-12-20T00:00' });
    expect(dueRange({ due: 'range', from: '2026-12-01', to: '2026-12-31' }, NOW)).toEqual({ dueAfter: '2026-12-01T00:00', dueBefore: '2027-01-01T00:00' });
  });

  it('makes fn args: overdue means unfinished, nobody means unassigned, search pages by offset', () => {
    const filters = filtersOf({ board: 'rec_b', due: 'overdue', assignee: 'none', critical: 'yes' });
    expect(argsOf(filters, NOW)).toEqual({ board: 'rec_b', states: ['open', 'active', 'waiting', 'review', 'failed'], unassigned: true, dueBefore: '2026-12-12T10:00', critical: true });
    expect(searchArgsOf(filters, NOW, { sort: 'due', offset: 50, limit: 50 })).toEqual({ board: 'rec_b', states: ['open', 'active', 'waiting', 'review', 'failed'], dueBefore: '2026-12-12T10:00', critical: true, sort: 'due', limit: 50, cursor: '50' });
    expect(keepsOnPage(filters, { assignee: { kind: 'person', id: 'a' } })).toBe(false);
    expect(keepsOnPage(filtersOf({ due: 'none' }), { due: new Date(NOW) })).toBe(false);
  });

  it('says what is set in words, each with the keys that clear it', () => {
    const pills = pillsOf(filtersOf({ state: 'open,review', due: 'range', from: '2026-12-01', to: '2026-12-09', blocked: 'yes', cat: 'web' }), { category: (key) => (key === 'web' ? 'Website' : undefined) });
    expect(pills.map((pill) => pill.label)).toEqual(['Open or In review', 'Category: Website', 'Due 2026-12-01 to 2026-12-09', 'Blocked']);
    expect(pills.find((pill) => pill.key === 'due')?.clear).toEqual({ due: undefined, from: undefined, to: undefined });
  });
});

describe('the tree', () => {
  const tasks = [
    task('launch', { estimate: undefined }),
    task('copy', { state: 'done', estimate: 2 * HOUR }),
    task('design', { state: 'active', estimate: 6 * HOUR, actual: 3 * HOUR }),
    task('build', { estimate: 4 * HOUR }),
    task('lone'),
  ];
  const relations = [
    { from: 'launch', kind: 'parent' as const, to: 'copy' }, { from: 'launch', kind: 'parent' as const, to: 'design' }, { from: 'launch', kind: 'parent' as const, to: 'build' },
    { from: 'copy', kind: 'blocks' as const, to: 'build' },
  ];

  it('puts children under parents and rolls up estimates and progress by estimate', () => {
    const roots = treeOf(tasks, relations, NOW);
    expect(roots.map((node) => node.task.id)).toEqual(['launch', 'lone']);
    const launch = roots[0];
    expect(launch?.children.map((node) => node.task.id).sort()).toEqual(['build', 'copy', 'design']);
    expect(launch?.rolled.estimate).toBe(12 * HOUR);
    // copy done (2h of 12), design half done (3h of 6h): (2 + 3) / 12
    expect(launch?.rolled.progress).toBeCloseTo(5 / 12);
    expect(launch?.rolled).toMatchObject({ done: 1, total: 3 });
  });

  it('a filtered-out parent leaves its children as roots', () => {
    const roots = treeOf(tasks.filter((t) => t.id !== 'launch'), relations, NOW);
    expect(roots.map((node) => node.task.id).sort()).toEqual(['build', 'copy', 'design', 'lone']);
  });

  it('collapses: the rows under a closed parent are hidden', () => {
    const roots = treeOf(tasks, relations, NOW);
    expect(visibleRows(roots, new Set()).length).toBe(5);
    expect(visibleRows(roots, new Set(['launch'])).map((row) => row.node.task.id)).toEqual(['launch', 'lone']);
    expect(parentsIn(roots)).toEqual(['launch']);
  });

  it('moves a task under another, refusing itself, its own child and loops', () => {
    expect(reparent('lone', 'launch', tasks, relations)).toEqual({ add: { from: 'launch', kind: 'parent', to: 'lone' } });
    expect(reparent('design', 'lone', tasks, relations)).toEqual({ remove: { from: 'launch', kind: 'parent', to: 'design' }, add: { from: 'lone', kind: 'parent', to: 'design' } });
    expect(reparent('design', undefined, tasks, relations)).toEqual({ remove: { from: 'launch', kind: 'parent', to: 'design' } });
    expect(reparent('launch', 'design', tasks, relations)).toEqual({ problem: 'A task can\'t go under one of its own children.' });
    expect(problemOf(reparent('copy', 'copy', tasks, relations))).toContain('itself');
    // build waits for copy: copy under build would make a loop
    expect(problemOf(reparent('copy', 'build', tasks, relations))).toContain('loop');
  });
});

describe('the board', () => {
  const tasks = [
    task('a', { state: 'open', categories: ['web'], assignee: { kind: 'person', id: 'me', name: 'Sam' } }),
    task('b', { state: 'active', categories: [], assignee: { kind: 'agent', id: 'code/builder' } }),
    task('c', { state: 'done', categories: ['docs', 'web'] }),
    task('d', { state: 'cancelled' }),
  ];

  it('shows the usual columns unless states are chosen', () => {
    expect(columnsFor([])).toEqual(['open', 'active', 'waiting', 'review', 'failed', 'done']);
    expect(columnsFor(['done', 'draft', 'open'])).toEqual(['draft', 'open', 'done']);
  });

  it('groups into state columns with counts, and lanes by assignee or category', () => {
    const plain = boardOf(tasks, columnsFor([]), 'state', 'none');
    expect(plain.lanes).toHaveLength(1);
    expect(plain.columns.map((c) => c.key)).toEqual(['open', 'active', 'waiting', 'review', 'failed', 'done']);
    expect(plain.counts.get('open')).toBe(1);
    expect(plain.counts.get('done')).toBe(1);
    expect([...plain.counts.values()].reduce((a, b) => a + b, 0)).toBe(3);
    const byWho = boardOf(tasks, columnsFor([]), 'state', 'assignee', { me: 'me' });
    expect(byWho.lanes.map((lane) => lane.label)).toEqual(['code/builder', 'Me', 'Unassigned']);
    const byCategory = boardOf(tasks, columnsFor([]), 'state', 'category', { category: (key) => key.toUpperCase() });
    // a task in two categories is in both lanes
    expect(byCategory.lanes.map((lane) => [lane.label, lane.count])).toEqual([['DOCS', 1], ['WEB', 2], ['No category', 1]]);
  });

  it('groups columns and lanes by any field, in the field\'s own order', () => {
    const rows = [
      task('a', { priority: 'low', type: 'bug', executor: 'rec_e1', due: new Date(NOW - HOUR), categories: ['web'] }),
      task('b', { priority: 'urgent', board: 'b2', due: new Date(NOW + 2 * 24 * HOUR), assignee: { kind: 'person', id: 'p1', name: 'Pat' } }),
      task('c', { priority: 'high', type: 'page', due: new Date(NOW + 30 * 24 * HOUR), categories: ['web', 'docs'] }),
      task('d', { state: 'done', priority: 'none', due: new Date(NOW - HOUR) }),
    ];
    const states = columnsFor([]);
    const byPriority = boardOf(rows, states, 'priority', 'assignee');
    expect(byPriority.columns.map((c) => c.label)).toEqual(['Urgent', 'High', 'Normal', 'Low', 'No priority']);
    expect(byPriority.counts.get('urgent')).toBe(1);
    expect(byPriority.counts.get(NONE)).toBe(1);
    expect(byPriority.lanes.map((l) => [l.label, l.count])).toEqual([['Pat', 1], ['Unassigned', 3]]);
    expect(byPriority.lanes[0]?.cells.get('urgent')?.map((t) => t.id)).toEqual(['b']);
    const byType = boardOf(rows, states, 'type', 'none', { type: (k) => k.toUpperCase(), known: { type: ['chore', 'bug', 'page'] } });
    expect(byType.columns.map((c) => c.label)).toEqual(['BUG', 'CHORE', 'PAGE', 'No type']);
    expect(byType.counts.get('chore')).toBe(0);
    const byDue = boardOf(rows, states, 'due', 'none', { now: NOW });
    expect(byDue.columns.map((c) => [c.label, byDue.counts.get(c.key)])).toEqual([['Overdue', 1], ['This week', 2], ['Later', 1], ['No due date', 0]]);
    // a done task is never overdue
    expect(dueBucket({ state: 'done', due: new Date(NOW - HOUR) }, NOW)).toBe('week');
    const byExecutor = boardOf(rows, states, 'executor', 'board', { executor: () => 'Builder', board: (id) => id.toUpperCase() });
    expect(byExecutor.columns.map((c) => c.label)).toEqual(['Builder', 'No executor']);
    expect(byExecutor.lanes.map((l) => l.label)).toEqual(['B1', 'B2']);
    const byCategory = boardOf(rows, states, 'category', 'none');
    expect(byCategory.columns.map((c) => [c.key, byCategory.counts.get(c.key)])).toEqual([['docs', 1], ['web', 2], [NONE, 2]]);
  });

  it('groups by sub-status by its text across states, in the configured order, unlisted ones muted and last', () => {
    const styles = {
      states: [
        { state: 'open' as const, subStatuses: [{ text: 'Triaged' }, { text: 'Waiting on vendor' }] },
        { state: 'active' as const, subStatuses: [{ text: 'Coding' }, { text: 'waiting on  vendor' }] },
      ],
    };
    const rows = [
      task('a', { state: 'open', subStatus: 'Waiting on vendor' }),
      task('b', { state: 'active', subStatus: 'WAITING ON VENDOR' }),
      task('c', { state: 'active', subStatus: 'Old one' }),
      task('d', { state: 'open' }),
    ];
    const board = boardOf(rows, columnsFor([]), 'subStatus', 'none', { styles });
    expect(board.columns.map((c) => [c.label, board.counts.get(c.key)])).toEqual([['Triaged', 0], ['Waiting on vendor', 2], ['Coding', 0], ['Old one (no longer listed)', 1], ['No sub-status', 1]]);
    expect(board.columns.find((c) => c.label.startsWith('Old'))?.unlisted).toBe(true);
    // a drop sets a sub-status only when the task's state (after the drop) lists it
    const group = (label: string) => board.columns.find((c) => c.label === label) ?? { key: '?', label, rank: 0 };
    const at = (i: number) => rows[i] ?? task('missing');
    const [a, b, d] = [at(0), at(1), at(3)];
    expect(dropChange(d, 'subStatus', group('No sub-status'), group('Triaged'), undefined, { styles })).toMatchObject({ kind: 'update', fields: { subStatus: 'Triaged' } });
    expect(dropChange(d, 'subStatus', group('No sub-status'), group('Coding'), undefined, { styles })).toMatchObject({ kind: 'refused', problem: '“Coding” isn\'t a sub-status of open tasks.' });
    expect(dropChange(d, 'subStatus', group('No sub-status'), group('Coding'), undefined, { styles, after: 'active' })).toMatchObject({ kind: 'update', fields: { subStatus: 'Coding' } });
    expect(dropChange(b, 'subStatus', group('Waiting on vendor'), group('Waiting on vendor'), undefined, { styles })).toBeUndefined();
    expect(dropChange(a, 'subStatus', group('Waiting on vendor'), group('No sub-status'), undefined, { styles })).toMatchObject({ fields: { clear: ['subStatus'] } });
    // configured state names reach the columns and the move problems
    const named = boardOf(rows, ['open', 'active'], 'state', 'none', { state: (s) => (s === 'open' ? 'To do' : 'Doing') });
    expect(named.columns.map((c) => c.label)).toEqual(['To do', 'Doing']);
    expect(problemOf(moveFor('open', 'review', undefined, (s) => (s === 'open' ? 'To do' : s)))).toContain('A task that is to do');
  });

  it('says what a drop sets on each field', () => {
    const one = task('a', { state: 'open', categories: ['web', 'docs'], assignee: { kind: 'person', id: 'p1', name: 'Pat' } });
    const group = (kind: Parameters<typeof groupsOf>[1], t = one) => groupsOf(t, kind)[0] ?? { key: NONE, label: '', rank: 0 };
    expect(dropChange(one, 'state', group('state'), { key: 'active', label: 'Active', rank: 0 })).toEqual({ kind: 'move', to: 'active' });
    expect(dropChange(one, 'state', group('state'), { key: 'review', label: 'In review', rank: 0 })).toMatchObject({ kind: 'refused' });
    expect(dropChange(one, 'state', group('state'), group('state'))).toBeUndefined();
    const sam = { key: 'person:p2', label: 'Sam', rank: 0, assignee: { kind: 'person' as const, id: 'p2', name: 'Sam' } };
    expect(dropChange(one, 'assignee', group('assignee'), sam)).toMatchObject({ kind: 'update', fields: { assignee: { kind: 'person', id: 'p2', name: 'Sam' } } });
    expect(dropChange(one, 'assignee', group('assignee'), { key: NONE, label: 'Unassigned', rank: 0 })).toMatchObject({ fields: { clear: ['assignee'] } });
    expect(dropChange(one, 'priority', group('priority'), { key: 'urgent', label: 'Urgent', rank: 0 })).toMatchObject({ fields: { priority: 'urgent' } });
    expect(dropChange(one, 'type', group('type'), { key: 'bug', label: 'Bug', rank: 0 })).toMatchObject({ fields: { type: 'bug' } });
    expect(dropChange(task('t', { type: 'bug' }), 'type', { key: 'bug', label: 'Bug', rank: 0 }, { key: NONE, label: 'No type', rank: 0 })).toMatchObject({ fields: { clear: ['type'] } });
    expect(dropChange(one, 'executor', group('executor'), { key: 'rec_e', label: 'Builder', rank: 0 })).toMatchObject({ fields: { executor: 'rec_e' } });
    // a category swaps the card's old one for the new one, keeping the others
    expect(dropChange(one, 'category', { key: 'web', label: 'Web', rank: 0 }, { key: 'ops', label: 'Ops', rank: 0 })).toMatchObject({ fields: { categories: ['docs', 'ops'] } });
    expect(dropChange(one, 'category', { key: 'web', label: 'Web', rank: 0 }, { key: 'docs', label: 'Docs', rank: 0 })).toMatchObject({ fields: { categories: ['docs'] } });
    expect(dropChange(one, 'category', { key: 'web', label: 'Web', rank: 0 }, { key: NONE, label: 'No category', rank: 0 })).toMatchObject({ fields: { categories: ['docs'] } });
    expect(dropChange(task('n'), 'category', { key: NONE, label: '', rank: 0 }, { key: 'ops', label: 'Ops', rank: 0 })).toMatchObject({ fields: { categories: ['ops'] } });
    expect(dropChange(one, 'board', group('board'), { key: 'b2', label: 'Other', rank: 0 })).toMatchObject({ fields: { board: 'b2' } });
    expect(dropChange(one, 'due', { key: NONE, label: '', rank: 0 }, { key: 'week', label: 'This week', rank: 0 })).toMatchObject({ kind: 'refused' });
    expect(dropChange(one, 'none', group('state'), { key: 'x', label: 'x', rank: 0 })).toBeUndefined();
  });

  it('a drag runs the fn its move needs', () => {
    expect(moveFor('open', 'active')).toEqual({ fn: 'tasks/start', args: {} });
    expect(moveFor('waiting', 'active')).toEqual({ fn: 'tasks/set_state', args: { state: 'active' } });
    expect(moveFor('active', 'done')).toEqual({ fn: 'tasks/complete', args: {} });
    expect(moveFor('review', 'done')).toEqual({ fn: 'tasks/set_state', args: { state: 'done' } });
    expect(moveFor('active', 'failed')).toEqual({ fn: 'tasks/fail', args: {}, ask: 'reason' });
    expect(moveFor('open', 'cancelled')).toMatchObject({ fn: 'tasks/cancel' });
    expect(moveFor('done', 'open')).toEqual({ fn: 'tasks/set_state', args: { state: 'open' } });
  });

  it('refuses moves the transitions don\'t allow, saying where it can go', () => {
    expect(moveFor('open', 'review')).toEqual({ problem: 'A task that is open can\'t move to in review; it can move to active, waiting, done, cancelled.' });
    expect(problemOf(moveFor('done', 'active'))).toContain('open');
    // a type with only open, active, done (open, done and cancelled always stay)
    expect(nextStates('active', ['open', 'active', 'done'])).toEqual(['done', 'open', 'cancelled']);
    expect(moveFor('active', 'waiting', ['open', 'active', 'done'])).toHaveProperty('problem');
  });

  describe("by a task type's own choice field", () => {
    const field = (key: string, kind: 'text' | 'choice', choices?: string[], required?: boolean) => ({ key, label: key === 'severity' ? 'Severity' : key, kind, ...(choices === undefined ? {} : { choices }), ...(required === undefined ? {} : { required }) });
    const bug = { fields: [field('severity', 'choice', ['minor', 'major', 'critical']), field('repro', 'text'), field('area', 'choice', ['ui', 'api'])] };
    const incident = { fields: [field('severity', 'choice', ['major', 'sev0'], true), field('area', 'text')] };

    it('offers the choice fields every shown type has: none when a task has no type, or no tasks are shown', () => {
      expect(choiceFields([bug]).map((one) => one.key)).toEqual(['severity', 'area']);
      // both types: severity only (area is text on incidents), its values from both in order, required if either says so
      expect(choiceFields([bug, incident])).toEqual([{ key: 'severity', label: 'Severity', choices: ['minor', 'major', 'critical', 'sev0'], required: true }]);
      expect(choiceFields([bug, undefined])).toEqual([]);
      expect(choiceFields([])).toEqual([]);
      const offered = choiceFields([bug]);
      expect(groupingFrom('field:severity', offered)).toBe('field:severity');
      expect(groupingFrom('field:repro', offered)).toBeUndefined();
      expect(groupingFrom('priority', offered)).toBe('priority');
      expect(groupingLabel(fieldGrouping('area'), offered)).toBe('area');
      expect(groupingLabel('executor', offered)).toBe('Executor');
    });

    it("puts tasks in a column per value, in the field's order, every value standing, the tasks without one last", () => {
      const fields = choiceFields([bug]);
      const rows = [
        task('a', { type: 'bug', fields: [{ field: 'severity', value: 'major' }, { field: 'repro', value: 'Click twice' }] }),
        task('b', { type: 'bug', fields: [{ field: 'severity', value: 'minor' }] }),
        task('c', { type: 'bug', state: 'active' }),
        task('d', { type: 'bug', fields: [{ field: 'severity', value: 'blocker' }] }),
      ];
      const board = boardOf(rows, columnsFor([]), fieldGrouping('severity'), 'state', { fields });
      expect(board.columns.map((c) => [c.key, c.label])).toEqual([
        ['minor', 'minor'], ['major', 'major'], ['critical', 'critical'], ['blocker', 'blocker (no longer offered)'], [NONE, 'No severity'],
      ]);
      expect(board.counts.get('critical')).toBe(0);
      expect(board.lanes.map((lane) => [lane.key, lane.cells.get('major')?.map((t) => t.id)])).toEqual([['open', ['a']], ['active', []]]);
      expect(groupsOf(rows[2] ?? task('none'), fieldGrouping('severity'), { fields })).toEqual([{ key: NONE, label: 'No severity', rank: Number.MAX_SAFE_INTEGER }]);
    });

    it("sets the field on a drop, keeping the task's other field values; takes it off unless its type needs one", () => {
      const fields = choiceFields([bug, incident]);
      const a = task('a', { type: 'bug', fields: [{ field: 'severity', value: 'major' }, { field: 'repro', value: 'Click twice' }] });
      const major = groupsOf(a, fieldGrouping('severity'), { fields })[0] ?? { key: '', label: '', rank: 0 };
      expect(dropChange(a, fieldGrouping('severity'), major, { key: 'critical', label: 'critical', rank: 2 }, undefined, { fields })).toEqual({
        kind: 'update', fields: { fields: [{ field: 'repro', value: 'Click twice' }, { field: 'severity', value: 'critical' }] }, label: 'Severity: critical',
      });
      expect(dropChange(a, fieldGrouping('severity'), major, major, undefined, { fields })).toBeUndefined();
      // incidents need a severity: it can't be taken off
      expect(dropChange(a, fieldGrouping('severity'), major, { key: NONE, label: 'No severity', rank: 9 }, undefined, { fields })).toEqual({ kind: 'refused', problem: 'Severity is required by its type.' });
      const area = choiceFields([bug]);
      const ui = task('u', { type: 'bug', fields: [{ field: 'area', value: 'ui' }] });
      expect(dropChange(ui, fieldGrouping('area'), { key: 'ui', label: 'ui', rank: 0 }, { key: NONE, label: 'No area', rank: 9 }, undefined, { fields: area })).toEqual({ kind: 'update', fields: { fields: [] }, label: 'Took its area off' });
      expect(dropChange(ui, fieldGrouping('area'), { key: 'ui', label: 'ui', rank: 0 }, { key: 'web', label: 'web', rank: 9 }, undefined, { fields: area })).toEqual({ kind: 'refused', problem: "Its type doesn't offer “web” for area." });
    });
  });

  it('puts the reason or note where each fn takes it', () => {
    expect(moveArgs({ fn: 'tasks/fail', args: {}, ask: 'reason' }, 't1', ' The key expired ')).toEqual({ task: 't1', reason: 'The key expired' });
    expect(moveArgs({ fn: 'tasks/set_state', args: { state: 'waiting' } }, 't1', 'On the client')).toEqual({ task: 't1', state: 'waiting', note: 'On the client' });
    expect(moveArgs({ fn: 'tasks/complete', args: {} }, 't1')).toEqual({ task: 't1' });
  });
});

describe('the graph', () => {
  const tasks = [
    task('a', { estimate: 8 * HOUR, critical: true }),
    task('b', { estimate: 2 * HOUR, due: new Date(NOW - HOUR) }),
    task('c', { state: 'done', due: new Date(NOW - HOUR) }),
    task('d'),
  ];
  const relations = [
    { from: 'a', kind: 'blocks' as const, to: 'b' }, { from: 'b', kind: 'blocks' as const, to: 'c' }, { from: 'a', kind: 'blocks' as const, to: 'c' },
    { from: 'd', kind: 'related' as const, to: 'a' }, { from: 'a', kind: 'parent' as const, to: 'x' },
  ];

  it('colours by state, sizes by estimate by area, rings overdue unfinished tasks', () => {
    const looks = nodeLooks(tasks, NOW, false);
    expect(looks.map((look) => look.color)).toEqual([STATE_COLORS.open[0], STATE_COLORS.open[0], STATE_COLORS.done[0], STATE_COLORS.open[0]]);
    expect(looks.map((look) => look.overdue)).toEqual([false, true, false, false]);
    expect(looks[0]?.size).toBe(NODE_MAX);
    expect(looks[3]?.size).toBe(NODE_MIN);
    expect(nodeSize(2 * HOUR, 8 * HOUR)).toBe(Math.round(Math.sqrt(NODE_MIN ** 2 + 0.25 * (NODE_MAX ** 2 - NODE_MIN ** 2))));
    expect(nodeLooks(tasks, NOW, true)[0]?.color).toBe(STATE_COLORS.open[1]);
  });

  it('draws only the kinds turned on, between tasks shown', () => {
    expect(shownEdges(tasks, relations, ['blocks']).length).toBe(3);
    expect(shownEdges(tasks, relations, ['related', 'parent'])).toEqual([{ from: 'd', kind: 'related', to: 'a' }]);
  });

  it('lays out top to bottom by the longest chain of blockers', () => {
    expect(Object.fromEntries(rowsByLevel(tasks, relations))).toEqual({ a: 0, b: 1, c: 2, d: 0 });
    const at = layOut(tasks, relations);
    expect(at.get('c')?.y).toBeGreaterThan(at.get('b')?.y ?? Infinity);
    expect(at.get('a')?.y).toBe(at.get('d')?.y);
  });

  it('lights a task and its neighbours', () => {
    expect([...neighboursOf('b', shownEdges(tasks, relations, ['blocks']))].sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('the gantt table', () => {
  const tasks = [
    task('plan', { name: 'Plan' }),
    task('brief', { name: 'Write the brief', state: 'done', startedAt: new Date(NOW - 20 * HOUR), doneAt: new Date(NOW - 10 * HOUR), estimate: 8 * HOUR }),
    task('design', { name: 'Design', es: new Date(NOW), ef: new Date(NOW + 6 * HOUR), estimate: 6 * HOUR, critical: true, due: new Date(NOW + 2 * HOUR) }),
    task('deep', { name: 'Deep step', es: new Date(NOW + 6 * HOUR), ef: new Date(NOW + 6 * HOUR) }),
    task('alone', { name: 'Alone', start: new Date(NOW + HOUR) }),
  ];
  const relations = [
    { from: 'plan', kind: 'parent' as const, to: 'brief' }, { from: 'plan', kind: 'parent' as const, to: 'design' }, { from: 'design', kind: 'parent' as const, to: 'deep' },
    { from: 'brief', kind: 'blocks' as const, to: 'design' }, { from: 'outside', kind: 'blocks' as const, to: 'design' },
  ];

  it('gives the gantt\'s columns: bars, dependencies inside the table, progress rolled up', () => {
    const table = tasksTable(tasks, relations, NOW);
    const col = (name: string) => table.columns.findIndex((c) => c.name === name);
    const row = (id: string) => table.rows.find((r) => r[col('id')] === id) ?? [];
    expect(row('design')[col('depends_on')]).toEqual(['brief']);
    expect(row('design')[col('critical')]).toBe(true);
    expect(row('brief')[col('start')]).toBe(new Date(NOW - 20 * HOUR).toISOString());
    expect(row('brief')[col('progress')]).toBe(100);
    // no estimate: one day; a parent's estimate adds up its children's
    expect(Date.parse(text(row('deep')[col('end')])) - Date.parse(text(row('deep')[col('start')]))).toBe(24 * HOUR);
    expect(row('plan')[col('estimate_hours')]).toBe(14);
    expect(row('alone')[col('start')]).toBe(new Date(NOW + HOUR).toISOString());
  });

  it('groups every task under its top task, the head first', () => {
    const table = withGroups(tasksTable(tasks, relations, NOW));
    const col = (name: string) => table.columns.findIndex((c) => c.name === name);
    const groups = Object.fromEntries(table.rows.map((r) => [text(r[col('id')]), r[col('group')]]));
    expect(groups).toEqual({ plan: null, brief: 'plan', design: 'plan', deep: 'plan', alone: null });
    const order = table.rows.map((r) => r[col('id')]);
    expect(order.indexOf('plan')).toBeLessThan(order.indexOf('deep'));
  });
});

describe('words', () => {
  it('says durations and due dates plainly', () => {
    expect(durationWords(45 * 60_000)).toBe('45 min');
    expect(durationWords(3 * HOUR)).toBe('3 h');
    expect(durationWords(60 * HOUR)).toBe('2.5 d');
    expect(dueWords({ state: 'open', due: new Date(NOW + 26 * HOUR) }, NOW)).toEqual({ text: 'Due tomorrow', late: false });
    expect(dueWords({ state: 'open', due: new Date(NOW - 50 * HOUR) }, NOW)).toEqual({ text: '2 days late', late: true });
    expect(dueWords({ state: 'done', due: new Date(NOW - 50 * HOUR) }, NOW)?.late).toBe(false);
  });
});

describe('repeats', () => {
  const template = { name: 'Water the plants', board: 'b1' };

  it('makes repeat_set\'s args on the calendar and after done', () => {
    expect(repeatArgs(template, { ...NEW_REPEAT, weekdays: [4, 1], time: '08:00' })).toEqual({ template, anchor: 'calendar', when: { dayOfWeek: [1, 4], times: ['08:00'] } });
    expect(repeatArgs(template, { ...NEW_REPEAT, every: 'month', dayOfMonth: 15 })).toMatchObject({ when: { dayOfMonth: [15], times: ['09:00'] } });
    expect(repeatArgs(template, { ...NEW_REPEAT, anchor: 'after-done', days: 90, condition: ' only on school days ' })).toEqual({ template, anchor: 'after-done', gap: 90 * 86_400_000, condition: 'only on school days' });
  });

  it('says what is missing, and the repeat in words', () => {
    expect(repeatProblem({ ...NEW_REPEAT, weekdays: [] })).toBe('Pick at least one day of the week.');
    expect(repeatProblem({ ...NEW_REPEAT, anchor: 'after-done', days: 0 })).toContain('days');
    expect(repeatWords({ ...NEW_REPEAT, weekdays: [4, 1] })).toBe('Every Mon and Thu at 09:00');
  });
});
