/**
 * tasks' config page: a blank limit left out for its default, executor targets left out while every one is allowed,
 * the problems to fix, and the page itself: a first run says the defaults suit most hubs, a typed limit is handed back,
 * and turning a target off saves the ones left.
 */
import type { SystemClient } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { tasks, type TasksContract } from '../shared/index.ts';
import { targetsOf, tasksProblems, withLimit, withMarker, withPriorityStyle, withRelationColor, withStateStyle, withSubStatus, withTarget, type TasksConfig } from './config.ts';
import TasksConfigPage from './TasksConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

describe('tasks’ config logic', () => {
  it('leaves a blank limit out, and the targets out while every one is allowed', () => {
    expect(withLimit({ lease: 60_000, levelParallel: 2 }, 'lease', undefined)).toEqual({ levelParallel: 2 });
    expect(withLimit({}, 'tasksPerCall', 50)).toEqual({ tasksPerCall: 50 });
    const noChats = withTarget({}, 'chat', false);
    expect(noChats).toEqual({ executorTargets: ['fn', 'claude', 'hub'] });
    expect(targetsOf(noChats)).toEqual(['fn', 'claude', 'hub']);
    expect(withTarget(noChats, 'chat', true)).toEqual({});
    expect(targetsOf({})).toEqual(['fn', 'chat', 'claude', 'hub']);
  });

  it('asks for whole numbers in range, a sensible claim, and a day’s cap no lower than a run’s', () => {
    expect(tasksProblems({})).toEqual({});
    expect(tasksProblems({ agentChangesPerRun: 0, tasksPerCall: 5_000, levelParallel: 2.5, lease: 10_000, levelWait: 1_000 })).toEqual({
      agentChangesPerRun: ['A whole number, 1 or more.'], tasksPerCall: ['At most 1,000.'], levelParallel: ['A whole number, 1 or more.'],
      lease: ['Between a minute and a day: shorter claims run out mid-task, longer ones hold up tasks nobody is working on.'], levelWait: ['Between a minute and a week.'],
    });
    expect(tasksProblems({ agentChangesPerRun: 500, agentChangesPerDay: 100 })).toEqual({ agentChangesPerDay: ['At least the changes one run may make (500).'] });
  });
});

describe('tasks’ config styles and sub-statuses', () => {
  it('sets a look, and leaves a state, priority, marker or relation out once it is back to its defaults', () => {
    const red = withStateStyle({}, 'open', { color: '#ff0000', icon: 'flag' });
    expect(red).toEqual({ states: [{ state: 'open', color: '#ff0000', icon: 'flag' }] });
    expect(withStateStyle(red, 'open', { color: undefined, icon: undefined })).toEqual({});
    expect(withPriorityStyle({}, 'urgent', { icon: 'warning' })).toEqual({ priorities: [{ priority: 'urgent', icon: 'warning' }] });
    expect(withMarker(withMarker({}, 'overdue', '#f00'), 'overdue', undefined)).toEqual({});
    expect(withRelationColor({}, 'blocks', '#123456')).toEqual({ relations: [{ kind: 'blocks', color: '#123456' }] });
  });

  it('adds, orders, renames, recolours and removes sub-statuses, the default following along', () => {
    let config: TasksConfig = {};
    config = withSubStatus(config, 'open', { kind: 'add', text: '  Triaged ' });
    config = withSubStatus(config, 'open', { kind: 'add', text: 'triaged' });
    config = withSubStatus(config, 'open', { kind: 'add', text: 'Waiting on vendor' });
    config = withSubStatus(config, 'open', { kind: 'default', text: 'Triaged' });
    expect(config).toEqual({ states: [{ state: 'open', subStatuses: [{ text: 'Triaged' }, { text: 'Waiting on vendor' }], defaultSubStatus: 'Triaged' }] });
    config = withSubStatus(config, 'open', { kind: 'move', at: 1, by: -1 });
    config = withSubStatus(config, 'open', { kind: 'text', at: 1, text: 'Looked at' });
    config = withSubStatus(config, 'open', { kind: 'color', at: 0, color: '#aa5500' });
    expect(config.states?.[0]).toEqual({ state: 'open', subStatuses: [{ text: 'Waiting on vendor', color: '#aa5500' }, { text: 'Looked at' }], defaultSubStatus: 'Looked at' });
    config = withSubStatus(config, 'open', { kind: 'remove', at: 1 });
    expect(config.states?.[0]).toEqual({ state: 'open', subStatuses: [{ text: 'Waiting on vendor', color: '#aa5500' }] });
    expect(withSubStatus(config, 'open', { kind: 'remove', at: 0 })).toEqual({});
  });

  it('names what is wrong with the styles', () => {
    expect(tasksProblems({ states: [{ state: 'open', subStatuses: [{ text: 'A' }, { text: 'a' }], defaultSubStatus: 'B' }] })).toEqual({
      'states.0.subStatuses.1': ['The sub-status "a" is written twice; the first one is used.'],
      'states.0.defaultSubStatus': ['"B" is not one of open\'s sub-statuses.'],
    });
  });
});

/** The page, recording each `change`. */
function page(config: TasksConfig | undefined) {
  const changes: TasksConfig[] = [];
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'tasks', page: 'config' });
  const run = new Proxy({}, { get: () => () => Promise.reject(new Error('no runs on a config page')) });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in for every fn: the page never starts one
  const system: SystemClient<TasksContract['defs']> = { online: true, send: {}, run: run as SystemClient<TasksContract['defs']>['run'] };
  const wrapper = mount(TasksConfigPage, {
    props: {
      config, type: tasks.defs.config, validate: () => Promise.resolve([]), system,
      change: (value: TasksConfig) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes };
}

describe('tasks’ config page', () => {
  it('starts a first run with the defaults', async () => {
    const { wrapper, changes } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('the defaults suit most hubs');
    await wrapper.find('[data-testid="tasks-use-defaults"]').trigger('click');
    expect(changes.at(-1)).toEqual({});
  });

  it('hands a typed limit back, and saves the executor targets left on', async () => {
    const { wrapper, changes } = page({ levelParallel: 2 });
    await flushPromises();
    await wrapper.find('[data-testid="tasks-agent-per-run"] [data-part="Input"] input').setValue('50');
    expect(changes.at(-1)).toEqual({ levelParallel: 2, agentChangesPerRun: 50 });
    await wrapper.find('[data-testid="tasks-target-hub"] input').setValue(false);
    expect(changes.at(-1)).toEqual({ levelParallel: 2, agentChangesPerRun: 50, executorTargets: ['fn', 'chat', 'claude'] });
  });
});
