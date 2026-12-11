/**
 * schedule's config page: a blank limit left out for its default, history kept as a pair, the problems to fix, and
 * the page itself: a first run says the defaults suit most hubs, a typed limit is handed back in its stored unit, and
 * refusing runs that need approval is saved while waiting (the default) is left out.
 */
import type { SystemClient } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { LIMIT_DEFAULTS, schedule, type ScheduleContract } from '../shared/index.ts';
import { scheduleProblems, withKeep, withLimit, type ScheduleConfig } from './config.ts';
import ScheduleConfigPage from './ScheduleConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

describe('schedule’s config logic', () => {
  it('leaves a blank limit out, and keeps history as a pair', () => {
    expect(withLimit({ perPerson: 10, grace: 60_000 }, 'perPerson', undefined)).toEqual({ grace: 60_000 });
    expect(withLimit({}, 'minGap', 300_000)).toEqual({ minGap: 300_000 });
    expect(withKeep({}, { days: 30 })).toEqual({ keep: { perSchedule: LIMIT_DEFAULTS.keep.perSchedule, days: 30 } });
    expect(withKeep({ keep: { perSchedule: 100, days: 30 } }, { days: undefined })).toEqual({ keep: { perSchedule: 100, days: LIMIT_DEFAULTS.keep.days } });
    expect(withKeep({ keep: { perSchedule: 100, days: 30 } }, { perSchedule: undefined, days: undefined })).toEqual({});
  });

  it('asks for a gap of a minute or more and whole numbers', () => {
    expect(scheduleProblems({})).toEqual({});
    expect(scheduleProblems({ minGap: 10_000, perPerson: 0, firingsPerDay: 2.5, grace: -1 })).toEqual({
      minGap: ['At least a minute: runs closer together than that would flood people’s notifications.'],
      perPerson: ['A whole number, 1 or more.'], firingsPerDay: ['A whole number, 1 or more.'], grace: ['Give a time of 0 or more.'],
    });
  });
});

/** The page, recording each `change`. */
function page(config: ScheduleConfig | undefined) {
  const changes: ScheduleConfig[] = [];
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'schedule', page: 'config' });
  const run = new Proxy({}, { get: () => () => Promise.reject(new Error('no runs on a config page')) });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in for every fn: the page never starts one
  const system: SystemClient<ScheduleContract['defs']> = { online: true, send: {}, run: run as SystemClient<ScheduleContract['defs']>['run'] };
  const wrapper = mount(ScheduleConfigPage, {
    props: {
      config, type: schedule.defs.config, validate: () => Promise.resolve([]), system,
      change: (value: ScheduleConfig) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes };
}

describe('schedule’s config page', () => {
  it('starts a first run with the defaults', async () => {
    const { wrapper, changes } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('the defaults suit most hubs');
    await wrapper.find('[data-testid="schedule-use-defaults"]').trigger('click');
    expect(changes.at(-1)).toEqual({});
  });

  it('hands a typed limit back, and saves refusing approvals but leaves waiting out', async () => {
    const { wrapper, changes } = page({ approvals: 'refuse' });
    await flushPromises();
    await wrapper.find('[data-testid="schedule-per-person"] [data-part="Input"] input').setValue('20');
    expect(changes.at(-1)).toEqual({ approvals: 'refuse', perPerson: 20 });
    expect(wrapper.find('[data-testid="schedule-approvals"]').text()).toContain('can’t let a schedule’s runs go ahead');
    await wrapper.find('[data-choice="wait"] input').setValue(true);
    expect(changes.at(-1)).toEqual({ perPerson: 20 });
  });
});
