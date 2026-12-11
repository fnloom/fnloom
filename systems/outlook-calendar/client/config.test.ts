/**
 * outlook-calendar's config page: the problems to fix (half an app, an id that isn't a GUID, a directory that isn't
 * one), who may connect, and the page itself: a first run says there is usually nothing to set, choosing one
 * organization asks for its directory, and the app is checked with Microsoft through the config action.
 */
import { durationWords, type ClientCheckValue, type MachineSettingsValue } from '@fnloom/calendar-kit/config';
import type { Delivery, SystemClient } from '@fnloom/sdk';
import { SECRET_KEPT } from '@fnloom/sdk/client-ui/state';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { outlookCalendar, type OutlookContract } from '../shared/index.ts';
import { canCheck, outlookOutcome, outlookProblems, tenantChoice, withText, type OutlookCalendarConfig } from './config.ts';
import OutlookCalendarConfigPage from './OutlookCalendarConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

const ID = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

describe('outlook-calendar’s config problems', () => {
  it('asks for both halves of the app, a GUID id, and a real directory', () => {
    expect(outlookProblems({})).toEqual({});
    expect(outlookProblems({ clientId: ID })['clientSecret']).toHaveLength(1);
    expect(outlookProblems({ clientId: 'calendar-app', clientSecret: 'x' })['clientId']?.[0]).toContain('looks like 0f1e2d3c');
    expect(outlookProblems({ tenant: 'my org' })['tenant']?.[0]).toContain('tenant ID');
    expect(outlookProblems({ clientId: ID, clientSecret: SECRET_KEPT, tenant: 'contoso.onmicrosoft.com' })).toEqual({});
    expect(outlookProblems({ tenant: 'organizations' })).toEqual({});
  });

  it('reads who may connect, leaves a blank field out, and checks only with both halves', () => {
    expect([undefined, 'common', 'consumers', ID].map(tenantChoice)).toEqual(['common', 'common', 'consumers', 'directory']);
    expect(withText({ tenant: 'consumers' }, 'tenant', '')).toEqual({});
    expect(canCheck({ clientId: ID, clientSecret: SECRET_KEPT })).toBe(true);
    expect(canCheck({ clientSecret: 'x' })).toBe(false);
    expect(outlookOutcome({ verdict: 'bad-tenant', detail: 'AADSTS90002' })).toMatchObject({ ok: false, title: 'Microsoft doesn’t know this directory' });
    expect(durationWords(90_000)).toBe('90 seconds');
  });
});

/** A delivery already answered with `value`. */
function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

const MACHINE: MachineSettingsValue = { settings: [{ env: 'OUTLOOK_RETRIES', label: 'Tries again when Microsoft is busy', value: 2, kind: 'count' }] };

/** The page with a fake system whose check answers `check`, recording each `change`. */
function page(config: OutlookCalendarConfig | undefined, check: ClientCheckValue = { verdict: 'ok', detail: 'AADSTS9002313' }) {
  const changes: OutlookCalendarConfig[] = [];
  const checkClient = vi.fn((_input: { clientId: string; clientSecret: string; tenant?: string | undefined }) => answered(check));
  const machine = vi.fn((_input: Record<string, never>) => answered(MACHINE));
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'outlook-calendar', page: 'config' });
  const run = new Proxy({}, { get: () => () => Promise.reject(new Error('no runs on a config page')) });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in for every fn: the page never starts one
  const system: SystemClient<OutlookContract['defs']> = { online: true, send: { check_client: checkClient, machine }, run: run as SystemClient<OutlookContract['defs']>['run'] };
  const wrapper = mount(OutlookCalendarConfigPage, {
    props: {
      config, type: outlookCalendar.defs.config, validate: () => Promise.resolve([]), system,
      change: (value: OutlookCalendarConfig) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes, checkClient };
}

describe('outlook-calendar’s config page', () => {
  it('starts a first run saying there is usually nothing to set, and takes the defaults', async () => {
    const { wrapper, changes } = page(undefined);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('there’s usually nothing to set');
    await wrapper.find('[data-testid="ocal-use-defaults"]').trigger('click');
    expect(changes.at(-1)).toEqual({});
  });

  it('checks the app with Microsoft in the directory it names', async () => {
    const { wrapper, checkClient } = page({ clientId: ID, clientSecret: SECRET_KEPT, tenant: 'contoso.onmicrosoft.com' });
    await flushPromises();
    expect(wrapper.find('[data-testid="ocal-directory"]').exists()).toBe(true);
    await wrapper.find('[data-testid="ocal-check"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(checkClient).toHaveBeenCalledWith({ clientId: ID, clientSecret: SECRET_KEPT, tenant: 'contoso.onmicrosoft.com' });
    expect(wrapper.find('[data-testid="config-check-outcome"]').text()).toContain('Microsoft knows this app and its secret');
  });

  it('asks for a directory once one organization is chosen, and forgets it for anyone', async () => {
    const { wrapper, changes } = page({ clientId: ID, clientSecret: SECRET_KEPT, tenant: 'consumers' });
    await flushPromises();
    expect(wrapper.find('[data-testid="ocal-directory"]').exists()).toBe(false);
    await wrapper.find('[data-testid="ocal-tenant"] [data-part="Select"] input').setValue('directory');
    expect(wrapper.find('[data-testid="ocal-directory"]').exists()).toBe(true);
    expect(changes.at(-1)).toEqual({ clientId: ID, clientSecret: SECRET_KEPT });
    await wrapper.find('[data-testid="ocal-directory"] input').setValue('contoso.com');
    expect(changes.at(-1)?.tenant).toBe('contoso.com');
    await wrapper.find('[data-testid="ocal-tenant"] [data-part="Select"] input').setValue('common');
    expect(changes.at(-1)).toEqual({ clientId: ID, clientSecret: SECRET_KEPT });
    expect(wrapper.find('[data-testid="ocal-directory"]').exists()).toBe(false);
  });
});
