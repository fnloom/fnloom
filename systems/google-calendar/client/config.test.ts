/**
 * google-calendar's config page: the problems to fix (half an app, an id that isn't Google's), a blank field left out
 * rather than saved as '', a check's answer in words, and the page itself: a first run says there is usually nothing
 * to set, the app is checked with Google through the config action, and the machine's tunables are shown read only.
 */
import { machineFacts, type ClientCheckValue, type MachineSettingsValue } from '@fnloom/calendar-kit/config';
import type { Delivery, SystemClient } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { SECRET_KEPT } from '@fnloom/sdk/client-ui/state';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { googleCalendar, type CalendarContract } from '../shared/index.ts';
import { canCheck, googleOutcome, googleProblems, withText, type GoogleCalendarConfig } from './config.ts';
import GoogleCalendarConfigPage from './GoogleCalendarConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

const ID = '1234-abc.apps.googleusercontent.com';

describe('google-calendar’s config problems', () => {
  it('asks for both halves of the app, and an id that is Google’s', () => {
    expect(googleProblems({})).toEqual({});
    expect(googleProblems({ clientId: ID })).toEqual({ clientSecret: ['Add the client secret too: the app is only used with both.'] });
    expect(googleProblems({ clientSecret: 'GOCSPX-x' })).toEqual({ clientId: ['Add the client ID too, or clear the secret.'] });
    expect(googleProblems({ clientId: 'my-app', clientSecret: 'GOCSPX-x' })['clientId']?.[0]).toContain('ends in .apps.googleusercontent.com');
    expect(googleProblems({ clientId: ID, clientSecret: SECRET_KEPT })).toEqual({});
  });

  it('leaves a blank field out, trims an id, and checks only with both halves', () => {
    expect(withText({ clientId: ID }, 'clientId', '  ')).toEqual({});
    expect(withText({}, 'clientId', ` ${ID} `)).toEqual({ clientId: ID });
    expect(withText({ hubUrl: 'https://old' }, 'hubUrl', undefined)).toEqual({});
    expect(canCheck({ clientId: ID })).toBe(false);
    expect(canCheck({ clientId: ID, clientSecret: SECRET_KEPT })).toBe(true);
  });

  it('says what Google answered, and that a deleted app means signing in again', () => {
    expect(googleOutcome({ verdict: 'ok', detail: 'Google accepted the app.' })).toMatchObject({ ok: true, title: 'Google knows this app and its secret' });
    expect(googleOutcome({ verdict: 'bad-secret', detail: 'Unauthorized' })).toMatchObject({ ok: false, title: 'Google refused the secret' });
    expect(googleOutcome({ verdict: 'gone', detail: 'The OAuth client was deleted.' })).toMatchObject({ ok: false, status: 'needs-sign-in' });
  });
});

/** A delivery already answered with `value`. */
function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

const MACHINE: MachineSettingsValue = { settings: [{ env: 'CALENDAR_RETRIES', label: 'Tries again when Google is busy', value: 2, kind: 'count' }, { env: 'CALENDAR_LIST_AHEAD', label: 'A list looks ahead', value: 604_800_000, kind: 'duration' }] };

/** The page with a fake system whose check answers `check`, recording each `change`. */
function page(config: GoogleCalendarConfig | undefined, check: ClientCheckValue = { verdict: 'ok', detail: 'Google accepted the app.' }) {
  const changes: GoogleCalendarConfig[] = [];
  const checkClient = vi.fn((_input: { clientId: string; clientSecret: string }) => answered(check));
  const machine = vi.fn((_input: Record<string, never>) => answered(MACHINE));
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'google-calendar', page: 'config' });
  // the page sends config actions only; it never starts a run
  const run = new Proxy({}, { get: () => () => Promise.reject(new Error('no runs on a config page')) });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in for every fn: the page never starts one
  const system: SystemClient<CalendarContract['defs']> = { online: true, send: { check_client: checkClient, machine }, run: run as SystemClient<CalendarContract['defs']>['run'] };
  const wrapper = mount(GoogleCalendarConfigPage, {
    props: {
      config, type: googleCalendar.defs.config, validate: () => Promise.resolve([]), system,
      change: (value: GoogleCalendarConfig) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes, checkClient, machine };
}

describe('google-calendar’s config page', () => {
  it('starts a first run saying there is usually nothing to set, and takes the defaults', async () => {
    const { wrapper, changes } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('there’s usually nothing to set');
    expect(wrapper.find('[data-testid="gcal-ways"]').text()).toContain('other people’s free/busy');
    await wrapper.find('[data-testid="gcal-use-defaults"]').trigger('click');
    expect(changes.at(-1)).toEqual({});
  });

  it('checks the app with Google, the kept secret sent as it is', async () => {
    const { wrapper, checkClient } = page({ clientId: ID, clientSecret: SECRET_KEPT });
    await flushPromises();
    await wrapper.find('[data-testid="gcal-check"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(checkClient).toHaveBeenCalledWith({ clientId: ID, clientSecret: SECRET_KEPT });
    expect(wrapper.find('[data-testid="config-check-outcome"]').text()).toContain('Google knows this app and its secret');
  });

  it('shows half an app as a problem, and the machine’s tunables under Advanced', async () => {
    const { wrapper, changes, machine } = page({ clientId: ID, hubUrl: 'https://hub.example' });
    await flushPromises();
    expect(wrapper.find('[data-testid="gcal-client-secret"] [data-part="Input"]').attributes('error')).toBe('Add the client secret too: the app is only used with both.');
    expect(machine).toHaveBeenCalledOnce();
    expect(wrapper.find('[data-testid="gcal-machine"] [data-part="Facts"]').exists()).toBe(true);
    expect(machineFacts(MACHINE).map((fact) => fact.value)).toEqual(['2', '7 days']);
    await wrapper.find('[data-testid="gcal-hub-url"] input').setValue('');
    expect(changes.at(-1)).toEqual({ clientId: ID });
  });
});
