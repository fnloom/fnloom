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
import { targetsOf, tasksProblems, withLimit, withTarget, type TasksConfig } from './config.ts';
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
