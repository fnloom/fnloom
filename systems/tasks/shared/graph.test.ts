/**
 * The task graph's algorithms: blocked worked out from open blockers (direct and inherited from ancestors; done and
 * cancelled blockers no longer block), ready tasks (open, unblocked, no open children), Kahn's levels over undone
 * tasks (diamonds, parents after children, inherited blockers, closed tasks dropped), the critical path and slack
 * (a chain, parallel branches, own start dates, due dates and lateness), and the refusal of relations that would
 * close a loop, with the loop's path in words.
 */
import { describe, expect, it } from 'vitest';
import { findLoop, kahn, normalRelation, TaskGraph, walk, type GraphTask, type Relation } from './graph.ts';
import { calendarDate, canMove, moveProblem, type TaskState } from './states.ts';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 14, 9);

const task = (id: string, state: TaskState = 'open', more: Partial<GraphTask> = {}): GraphTask => ({ id, state, name: id.toUpperCase(), ...more });
const blocks = (from: string, to: string): Relation => ({ from, to, kind: 'blocks' });
const parent = (from: string, to: string): Relation => ({ from, to, kind: 'parent' });

describe('states', () => {
  it('moves along the decided transitions, and a type may narrow them but never strand a task', () => {
    expect(canMove('open', 'active')).toBe(true);
    expect(canMove('done', 'active')).toBe(false);
    expect(canMove('done', 'open')).toBe(true);
    expect(canMove('active', 'review', ['open', 'active', 'done'])).toBe(false);
    expect(canMove('active', 'done', ['active'])).toBe(true);
    expect(moveProblem('done', 'active')).toBe('A task that is done can\'t become active; it can become open.');
    expect(moveProblem('open', 'open')).toBe('It is already open.');
  });
});

describe('blocked and ready', () => {
  it('works blocked out from open blockers: a done or cancelled blocker no longer blocks', () => {
    const g = new TaskGraph([task('a'), task('b'), task('c', 'done'), task('d', 'cancelled'), task('e')], [blocks('a', 'b'), blocks('c', 'e'), blocks('d', 'e')]);
    expect(g.isBlocked('b')).toBe(true);
    expect(g.openBlockers('b')).toEqual([{ id: 'a' }]);
    expect(g.isBlocked('e')).toBe(false);
    expect(g.ready()).toEqual(['a', 'e']);
  });

  it('gives a child its ancestors\' blockers, saying which ancestor each comes through', () => {
    const g = new TaskGraph([task('x'), task('p'), task('c'), task('gc')], [blocks('x', 'p'), parent('p', 'c'), parent('c', 'gc')]);
    expect(g.blockersOf('gc')).toEqual([{ id: 'x', via: 'p' }]);
    expect(g.isReady('gc')).toBe(false);
    expect(g.ready()).toEqual(['x']);
  });

  it('keeps a parent waiting for its open children, and only open tasks are ready', () => {
    const g = new TaskGraph([task('p'), task('c1', 'done'), task('c2'), task('w', 'waiting'), task('d', 'draft')], [parent('p', 'c1'), parent('p', 'c2')]);
    expect(g.openChildren('p')).toEqual(['c2']);
    expect(g.ready()).toEqual(['c2']);
  });

  it('counts a blocker it doesn\'t know as open, so nothing is ready by mistake', () => {
    const g = new TaskGraph([task('b')], [blocks('elsewhere', 'b')]);
    expect(g.isBlocked('b')).toBe(true);
  });

  it('walks ancestors and descendants, each once', () => {
    const g = new TaskGraph(['r', 'a', 'b', 'a1', 'a2'].map((id) => task(id)), [parent('r', 'a'), parent('r', 'b'), parent('a', 'a1'), parent('a', 'a2')]);
    expect(g.ancestors('a2')).toEqual(['a', 'r']);
    expect(g.descendants('r')).toEqual(['a', 'b', 'a1', 'a2']);
    expect(walk('r', (id) => g.childrenOf(id), 1)).toEqual(['a', 'b']);
  });
});

describe('levels (Kahn)', () => {
  it('groups a diamond into three levels', () => {
    const g = new TaskGraph(['a', 'b', 'c', 'd'].map((id) => task(id)), [blocks('a', 'b'), blocks('a', 'c'), blocks('b', 'd'), blocks('c', 'd')]);
    expect(g.levels().levels).toEqual([['a'], ['b', 'c'], ['d']]);
  });

  it('puts a parent after its children and an inherited blocker before the children', () => {
    const g = new TaskGraph(['x', 'p', 'c1', 'c2'].map((id) => task(id)), [blocks('x', 'p'), parent('p', 'c1'), parent('p', 'c2')]);
    const { levels, levelOf } = g.levels();
    expect(levels).toEqual([['x'], ['c1', 'c2'], ['p']]);
    expect(levelOf.get('p')).toBe(2);
  });

  it('leaves done and cancelled tasks out, so what they blocked moves down', () => {
    const g = new TaskGraph([task('a', 'done'), task('b'), task('c', 'cancelled'), task('d')], [blocks('a', 'b'), blocks('b', 'd'), blocks('c', 'd')]);
    expect(g.levels().levels).toEqual([['b'], ['d']]);
  });

  it('reports what is left in a loop instead of running forever', () => {
    const result = kahn(['a', 'b', 'c'], [{ from: 'a', to: 'b', why: 'blocks' }, { from: 'b', to: 'a', why: 'blocks' }, { from: 'b', to: 'c', why: 'blocks' }]);
    expect(result.levels).toEqual([]);
    expect(result.stuck).toEqual(['a', 'b', 'c']);
  });

  it('counts a pair waiting for two reasons once', () => {
    const result = kahn(['a', 'b'], [{ from: 'a', to: 'b', why: 'blocks' }, { from: 'a', to: 'b', why: 'inherited', via: 'p' }]);
    expect(result.levels).toEqual([['a'], ['b']]);
  });
});

describe('loops', () => {
  it('refuses a blocks relation that closes a loop, with its path', () => {
    const g = new TaskGraph(['a', 'b', 'c'].map((id) => task(id)), [blocks('a', 'b'), blocks('b', 'c')]);
    expect(g.relationProblem(blocks('c', 'a'))).toBe('That would make a loop, so nothing could ever start: "C" (c) blocks "A" (a), "A" (a) blocks "B" (b), "B" (b) blocks "C" (c). Drop one of these links instead.');
    expect(g.relationProblem(blocks('a', 'c'))).toBeUndefined();
  });

  it('refuses a parent loop, a second parent, a self relation and a repeat of one already there', () => {
    const g = new TaskGraph(['a', 'b', 'c'].map((id) => task(id)), [parent('a', 'b'), parent('b', 'c')]);
    expect(g.relationProblem(parent('c', 'a'))).toContain('That would make a loop');
    expect(g.relationProblem(parent('a', 'c'))).toBe('"C" (c) already has a parent ("B" (b)): a task has one parent. Remove that relation first, or keep it.');
    expect(g.relationProblem(blocks('a', 'a'))).toBe('A task can\'t be blocks itself.');
    expect(g.relationProblem(parent('a', 'b'))).toBe('"A" (a) already is the parent of "B" (b).');
  });

  it('refuses a parent blocking its own child, and a child blocking what blocks its parent', () => {
    const g = new TaskGraph(['p', 'c', 'x'].map((id) => task(id)), [parent('p', 'c'), blocks('x', 'p')]);
    // the child would wait for the parent, which waits for the child
    expect(g.relationProblem(blocks('p', 'c'))).toContain('"P" (p) blocks "C" (c), "P" (p) waits for its child "C" (c)');
    // x blocks p, so c (p's child) waits for x; c blocking x closes the loop through the inherited blocker
    const loop = g.loopWith(blocks('c', 'x'));
    expect(loop?.map((edge) => edge.why).sort()).toEqual(['blocks', 'inherited']);
    expect(g.relationProblem(blocks('c', 'x'))).toContain('so also its descendant "C" (c)');
  });

  it('lets other kinds through, symmetric ones kept once', () => {
    const g = new TaskGraph(['a', 'b'].map((id) => task(id)), [blocks('a', 'b')]);
    expect(g.relationProblem({ from: 'b', to: 'a', kind: 'related' })).toBeUndefined();
    expect(normalRelation({ from: 'b', to: 'a', kind: 'related' })).toEqual({ from: 'a', to: 'b', kind: 'related' });
    expect(normalRelation({ from: 'b', to: 'a', kind: 'duplicate' })).toEqual({ from: 'b', to: 'a', kind: 'duplicate' });
    expect(findLoop([])).toBeUndefined();
  });
});

describe('critical path and slack', () => {
  it('runs a chain end to end with no slack', () => {
    const g = new TaskGraph([task('a', 'open', { estimate: 2 * HOUR }), task('b', 'open', { estimate: 3 * HOUR })], [blocks('a', 'b')]);
    const cp = g.criticalPath({ now: NOW, duration: (t) => t.estimate ?? 0 });
    expect(cp.finish).toBe(NOW + 5 * HOUR);
    expect(cp.path).toEqual(['a', 'b']);
    expect(cp.timings.get('b')).toEqual({ es: NOW + 2 * HOUR, ef: NOW + 5 * HOUR, ls: NOW + 2 * HOUR, lf: NOW + 5 * HOUR, slack: 0, critical: true, lateBy: 0 });
  });

  it('gives the shorter of two branches its slack', () => {
    const tasks = [task('s', 'open', { estimate: HOUR }), task('long', 'open', { estimate: 5 * HOUR }), task('short', 'open', { estimate: 2 * HOUR }), task('end', 'open', { estimate: HOUR })];
    const g = new TaskGraph(tasks, [blocks('s', 'long'), blocks('s', 'short'), blocks('long', 'end'), blocks('short', 'end')]);
    const cp = g.criticalPath({ now: NOW, duration: (t) => t.estimate ?? 0 });
    expect(cp.path).toEqual(['s', 'long', 'end']);
    expect(cp.timings.get('short')?.slack).toBe(3 * HOUR);
    expect(cp.timings.get('short')?.critical).toBe(false);
    expect(cp.finish).toBe(NOW + 7 * HOUR);
  });

  it('starts a task no sooner than its own start date, and says how late it runs past its due date', () => {
    const g = new TaskGraph([
      task('a', 'open', { estimate: HOUR, start: NOW + 10 * HOUR }),
      task('b', 'open', { estimate: 2 * HOUR, due: NOW + 12 * HOUR }),
      task('done', 'done', { estimate: 50 * HOUR }),
    ], [blocks('a', 'b'), blocks('done', 'b')]);
    const cp = g.criticalPath({ now: NOW, duration: (t) => t.estimate ?? 0 });
    expect(cp.timings.get('a')?.es).toBe(NOW + 10 * HOUR);
    expect(cp.timings.get('b')?.ef).toBe(NOW + 13 * HOUR);
    expect(cp.timings.get('b')?.lateBy).toBe(HOUR);
    // a done task is not in the schedule
    expect(cp.timings.has('done')).toBe(false);
  });

  it('schedules a parent after its children, and lets a stand-in duration fill a missing estimate', () => {
    const g = new TaskGraph([task('p', 'open'), task('c1', 'open', { estimate: HOUR }), task('c2', 'open')], [parent('p', 'c1'), parent('p', 'c2')]);
    const cp = g.criticalPath({ now: NOW, duration: (t) => t.estimate ?? 4 * HOUR });
    expect(cp.timings.get('p')?.es).toBe(NOW + 4 * HOUR);
    expect(cp.path).toEqual(['c2', 'p']);
    expect(cp.timings.get('c1')?.slack).toBe(3 * HOUR);
  });
});

describe('calendar date', () => {
  it('is the scheduled time, else the due date, else none', () => {
    const due = new Date(NOW);
    const scheduled = new Date(NOW - HOUR);
    expect(calendarDate({ scheduled, due })).toEqual({ at: scheduled, allDay: false, by: 'scheduled' });
    expect(calendarDate({ due, dueAllDay: true })).toEqual({ at: due, allDay: true, by: 'due' });
    expect(calendarDate({})).toBeUndefined();
  });
});
