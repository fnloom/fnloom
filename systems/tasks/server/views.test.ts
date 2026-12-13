/**
 * The pages' reads with the SDK's fake hub and a real SQLite store: `graph` gives a board's tasks with their
 * relations, levels, ready and critical flags under the filters; `table` gives the gantt's columns; `history` a task's
 * state changes; `setup_records` the boards with the person's role and the other lists as whole records.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QualifiedName, type RunInfo } from '@fnloom/core';
import { localStoreConnect, TEST_USER } from '@fnloom/sdk/server/testing';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { tasks } from '../shared/index.ts';
import { createTasksImpl } from './impl.ts';
import { tasksMigrations } from './store.ts';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 14, 9);

type Kit = TestSystem<'tasks', (typeof tasks)['defs']>;

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) { await step(); }
  cleanup = [];
});

async function served(): Promise<Kit> {
  const dir = mkdtempSync(join(tmpdir(), 'tasks-views-'));
  const kit = await testHub(tasks, createTasksImpl({ clock: () => NOW }), { serve: { store: { migrations: tasksMigrations } }, host: { storeConnect: localStoreConnect(dir) } });
  cleanup.push(async () => { await kit.stop(); rmSync(dir, { recursive: true, force: true }); });
  return kit;
}

const as = (kit: Kit, fn: string): { run: RunInfo } => ({ run: kit.hub.runInfo(QualifiedName.parse(`tasks/${fn}`), { user: TEST_USER, time: { now: NOW, timeZone: TEST_USER.timeZone, local: '' } }) });

/** A small plan: design and copy at once, then build, all under launch; and a loose task. */
async function plan(kit: Kit): Promise<Record<string, string>> {
  const { result } = await kit.call('create', {
    tasks: [
      { key: 'launch', name: 'Launch the pricing page' },
      { key: 'copy', name: 'Write the page copy', parent: 'launch', estimate: { time: 2 * HOUR } },
      { key: 'design', name: 'Design the page', parent: 'launch', estimate: { time: 3 * HOUR }, assignee: { kind: 'agent', id: 'design/agent', name: 'Designer' } },
      { key: 'build', name: 'Build the page', parent: 'launch', blockedBy: ['copy', 'design'], estimate: { time: 4 * HOUR }, due: '2026-12-14T10:00Z' },
      { key: 'loose', name: 'Tidy the docs' },
    ],
  }, as(kit, 'create'));
  return Object.fromEntries(result.created.map((c) => [c.key ?? c.name, c.id]));
}

describe('graph', () => {
  it('gives the tasks with every relation between them and what the graph says of each', async () => {
    const kit = await served();
    const ids = await plan(kit);
    const { result } = await kit.call('graph', {}, as(kit, 'graph'));
    expect(result.tasks).toHaveLength(5);
    expect(result.more).toBe(false);
    const byName = new Map(result.tasks.map((t) => [t.name, t]));
    expect(byName.get('Write the page copy')).toMatchObject({ ready: true, blocked: false, estimate: 2 * HOUR, level: 0 });
    expect(byName.get('Build the page')).toMatchObject({ ready: false, blocked: true, critical: true });
    expect(byName.get('Design the page')?.assignee).toEqual({ kind: 'agent', id: 'design/agent', name: 'Designer' });
    const kinds = result.relations.map((r) => `${r.from === ids['launch'] ? 'launch' : r.from === ids['copy'] ? 'copy' : 'design'} ${r.kind}`).sort();
    expect(kinds).toEqual(['copy blocks', 'design blocks', 'launch parent', 'launch parent', 'launch parent']);
  });

  it('keeps to the filters: a parent\'s descendants, ready ones, words', async () => {
    const kit = await served();
    const ids = await plan(kit);
    const under = await kit.call('graph', { parent: ids['launch'] ?? '' }, as(kit, 'graph'));
    expect(under.result.tasks.map((t) => t.name).sort()).toEqual(['Build the page', 'Design the page', 'Write the page copy']);
    expect(under.result.relations.every((r) => r.kind === 'blocks')).toBe(true);
    const ready = await kit.call('graph', { ready: true, limit: 2 }, as(kit, 'graph'));
    expect(ready.result.tasks).toHaveLength(2);
    expect(ready.result.more).toBe(true);
  });

  it("carries each task's own type field values, which a board drop then sets", async () => {
    const kit = await served();
    await kit.call('type_save', {
      key: 'bug', label: 'Bug',
      fields: [{ key: 'severity', label: 'Severity', kind: 'choice', choices: ['minor', 'major', 'critical'] }, { key: 'repro', label: 'Steps', kind: 'text' }],
    }, as(kit, 'type_save'));
    const { result } = await kit.call('create', {
      tasks: [
        { key: 'a', name: 'Login fails', type: 'bug', fields: [{ field: 'severity', value: 'major' }, { field: 'repro', value: 'Sign in twice' }] },
        { key: 'b', name: 'Typo on the footer', type: 'bug' },
        { key: 'c', name: 'Plain task' },
      ],
    }, as(kit, 'create'));
    const [a] = result.created.map((c) => c.id);
    const fieldsOf = async () => new Map((await kit.call('graph', {}, as(kit, 'graph'))).result.tasks.map((t) => [t.name, t.fields]));
    const before = await fieldsOf();
    expect(before.get('Login fails')).toEqual([{ field: 'severity', value: 'major' }, { field: 'repro', value: 'Sign in twice' }]);
    expect(before.get('Typo on the footer')).toBeUndefined();
    expect(before.get('Plain task')).toBeUndefined();
    // what the board's drop on the "critical" column sends: the other values kept, this one set
    await kit.call('update', { tasks: [{ id: a ?? '', fields: [{ field: 'repro', value: 'Sign in twice' }, { field: 'severity', value: 'critical' }] }] }, as(kit, 'update'));
    expect((await fieldsOf()).get('Login fails')).toEqual([{ field: 'repro', value: 'Sign in twice' }, { field: 'severity', value: 'critical' }]);
  });
});

describe('table', () => {
  it('gives the gantt\'s columns, dependencies by id and the critical path', async () => {
    const kit = await served();
    const ids = await plan(kit);
    const { result } = await kit.call('table', {}, as(kit, 'table'));
    const names = result.columns.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['task', 'start', 'end', 'id', 'parent', 'depends_on', 'critical', 'progress', 'due']));
    const at = (name: string) => names.indexOf(name);
    const build = result.rows.find((row) => row[at('id')] === ids['build']);
    expect(build?.[at('depends_on')]).toEqual(expect.arrayContaining([ids['copy'], ids['design']]));
    expect(build?.[at('parent')]).toBe(ids['launch']);
    expect(build?.[at('critical')]).toBe(true);
    expect(build?.[at('start')]).toBe(new Date(NOW + 3 * HOUR).toISOString());
  });
});

describe('history and setup', () => {
  it('gives a task\'s state changes, oldest first', async () => {
    const kit = await served();
    const ids = await plan(kit);
    await kit.call('start', { task: ids['copy'] ?? '' }, as(kit, 'start'));
    const { result } = await kit.call('history', { task: ids['copy'] ?? '' }, as(kit, 'history'));
    expect(result.transitions.map((t) => [t.from ?? null, t.to])).toEqual([[null, 'open'], ['open', 'active']]);
    expect(result.spent).toBe(0);
  });

  it('gives the boards with the person\'s role, and the lists as records', async () => {
    const kit = await served();
    await plan(kit);
    await kit.call('category_save', { key: 'web', label: 'Website', color: '#123456' }, as(kit, 'category_save'));
    const { result } = await kit.call('setup_records', {}, as(kit, 'setup_records'));
    expect(result.boards.map((b) => [b.value.name, b.role])).toEqual([['My tasks', 'admin']]);
    expect(result.categories.map((c) => c.value)).toEqual([expect.objectContaining({ key: 'web', color: '#123456' })]);
  });
});
