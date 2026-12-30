/**
 * The webhooks pages: the endpoint list (an admin's with every person's, a person's own), making one (its URL shown
 * once), turning one off, its calls a minute, a new URL and deleting; the warning on a hub without a public address;
 * and the Settings card, which shows a person's own only when the admin lets them make webhooks.
 */
import { ActorId, WebhookId, type WebhookEndpoint, type WebhookRules } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import { STORES } from '../../state/stores.ts';
import { fakeCaller, fakeStores } from '../../test/fakes.ts';
import { EVENTS_API, type EventsApi } from './api.ts';
import WebhookEndpoints from './WebhookEndpoints.vue';
import WebhooksSettings from './WebhooksSettings.vue';

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { document.body.innerHTML = ''; });

const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const BASE = 'https://hub.example.test/hooks/in';

const endpoint = (n: number, over: Partial<WebhookEndpoint> = {}): WebhookEndpoint => ({
  id: WebhookId.parse(`whk_${String(n)}`), name: `Hook ${String(n)}`, owner: ADA, tokenHint: `ab${String(n)}z`, enabled: true, createdBy: ADA,
  createdAt: n, updatedAt: n, calls: 0, base: BASE, ...over,
});

/** The events callers with webhooks on fakes; the rest refuse. */
function fakeApi(rules: WebhookRules, list: WebhookEndpoint[]) {
  const unused = () => Promise.reject(new Error('not in this test'));
  let rows = [...list];
  let next = 10;
  const webhooks = {
    webhookRules: fakeCaller<'webhookRules'>(() => Promise.resolve(rules)),
    webhookList: fakeCaller<'webhookList'>(() => Promise.resolve(rows)),
    webhookCreate: fakeCaller<'webhookCreate'>(({ name, owner, perMinute }) => {
      const made = endpoint((next += 1), { name, owner: owner ?? ADA, ...(perMinute === undefined ? {} : { perMinute }) });
      rows = [made, ...rows];
      return Promise.resolve({ endpoint: made, url: `${BASE}/the-secret-token-${String(next)}` });
    }),
    webhookUpdate: fakeCaller<'webhookUpdate'>(({ id, enabled, perMinute }) => {
      const had = rows.find((one) => one.id === id) ?? endpoint(0);
      const { perMinute: _rate, ...rest } = had;
      const changed: WebhookEndpoint = { ...rest, ...(enabled === undefined ? {} : { enabled }), ...(perMinute === null ? {} : { perMinute: perMinute ?? had.perMinute }) };
      rows = rows.map((one) => (one.id === id ? changed : one));
      return Promise.resolve(changed);
    }),
    webhookRotate: fakeCaller<'webhookRotate'>(({ id }) => Promise.resolve({ endpoint: { ...(rows.find((one) => one.id === id) ?? endpoint(0)), tokenHint: 'new1' }, url: `${BASE}/a-brand-new-token` })),
    webhookDelete: fakeCaller<'webhookDelete'>(({ id }) => { rows = rows.filter((one) => one.id !== id); return Promise.resolve({ ok: true as const }); }),
  };
  const api: EventsApi = {
    eventLog: fakeCaller<'eventLog'>(unused), eventGet: fakeCaller<'eventGet'>(unused), eventSearch: fakeCaller<'eventSearch'>(unused), eventTypes: fakeCaller<'eventTypes'>(unused),
    hookRules: fakeCaller<'hookRules'>(unused), tail: () => () => undefined,
    eventCatalog: fakeCaller<'eventCatalog'>(unused), setEventSettings: fakeCaller<'setEventSettings'>(unused), setSystemEvents: fakeCaller<'setSystemEvents'>(unused),
    eventCounts: fakeCaller<'eventCounts'>(unused), eventConsumers: fakeCaller<'eventConsumers'>(unused), setConsumerPersonal: fakeCaller<'setConsumerPersonal'>(unused),
    eventsSettings: fakeCaller<'eventsSettings'>(unused), setEventsSettings: fakeCaller<'setEventsSettings'>(unused), systemFns: fakeCaller<'systemFns'>(unused),
    ...webhooks,
  };
  return { api, webhooks };
}

function mountWith(component: Parameters<typeof mount>[0], api: EventsApi) {
  const fakes = fakeStores({ signedIn: true });
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/admin/events/webhooks', name: 'admin-webhooks', component: { template: '<div />' } }, { path: '/:any(.*)*', component: { template: '<div />' } }] });
  return mount(component, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores, [EVENTS_API]: api } } });
}

const ADMIN: WebhookRules = { mayMake: true, admin: true, base: BASE, publicUrl: true };
const PERSON: WebhookRules = { mayMake: true, admin: false, base: BASE, publicUrl: true };

describe('the webhook endpoints', () => {
  it('makes an endpoint and shows its URL once, then lists it', async () => {
    const { api, webhooks } = fakeApi(ADMIN, [endpoint(1, { owner: BEN, calls: 3, lastCalledAt: Date.now() - 60_000 })]);
    const page = mountWith(WebhookEndpoints, api);
    await flushPromises();
    expect(page.find('[data-testid=webhook-whk_1]').text()).toContain('Hook 1');
    expect(page.find('[data-testid=webhook-whk_1]').text()).toContain(`${BASE}/••••ab1z`);
    expect(page.find('[data-testid=webhook-whk_1]').text()).toContain('3 calls');
    expect(page.find('[data-testid=webhook-list]').text()).toContain('Every webhook');
    await page.find('[data-testid=webhook-name] input').setValue('GitHub pushes');
    await page.find('[data-testid=webhook-rate] input').setValue('30');
    await page.find('[data-testid=webhook-new]').trigger('submit');
    await flushPromises();
    expect(webhooks.webhookCreate.calls[0]?.[0]).toEqual({ name: 'GitHub pushes', perMinute: 30 });
    // the URL, hidden until revealed, in the once-only dialog
    const dialog = document.querySelector('[data-testid=secret-dialog]');
    expect(dialog).not.toBeNull();
    (document.querySelector('[data-testid=secret-reveal]') as HTMLElement).click(); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the dialog's button
    await flushPromises();
    expect(document.querySelector('[data-testid=secret-value]')?.textContent).toBe(`${BASE}/the-secret-token-11`);
    expect(page.find('[data-testid=webhook-whk_11]').text()).toContain('GitHub pushes');
  });

  it('turns an endpoint off, sets its calls a minute, gives it a new URL and deletes it after asking', async () => {
    const { api, webhooks } = fakeApi(PERSON, [endpoint(1)]);
    const page = mountWith(WebhookEndpoints, api);
    await flushPromises();
    expect(page.find('[data-testid=webhook-list]').text()).toContain('Your webhooks');
    await page.find('[data-testid=webhook-enabled-whk_1] button').trigger('click');
    await flushPromises();
    expect(webhooks.webhookUpdate.calls[0]?.[0]).toEqual({ id: 'whk_1', enabled: false });
    expect(page.find('[data-testid=webhook-whk_1]').text()).toContain('Off');
    await page.find('[data-testid=webhook-rate-whk_1] input').setValue('5');
    await page.find('[data-testid=webhook-rate-save-whk_1]').trigger('click');
    await flushPromises();
    expect(webhooks.webhookUpdate.calls[1]?.[0]).toEqual({ id: 'whk_1', perMinute: 5 });
    await page.find('[data-testid=webhook-rotate-whk_1]').trigger('click');
    await flushPromises();
    expect(webhooks.webhookRotate.calls[0]?.[0]).toEqual({ id: 'whk_1' });
    expect(page.find('[data-testid=webhook-whk_1]').text()).toContain('••••new1');
    (document.querySelector('[data-testid=secret-done]') as HTMLElement).click(); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the dialog's button
    await flushPromises();
    await page.find('[data-testid=webhook-delete-whk_1]').trigger('click');
    await flushPromises();
    expect(webhooks.webhookDelete.calls).toHaveLength(0);
    (document.querySelector('[data-testid=confirm]') as HTMLElement).click(); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the dialog's button
    await flushPromises();
    expect(webhooks.webhookDelete.calls[0]?.[0]).toEqual({ id: 'whk_1' });
    expect(page.find('[data-testid=webhook-whk_1]').exists()).toBe(false);
  });

  it('says when only admins may make webhooks, and warns on a hub without a public address', async () => {
    const { api } = fakeApi({ mayMake: false, admin: false, base: 'http://192.168.1.5:4310/hooks/in', publicUrl: false }, []);
    const page = mountWith(WebhookEndpoints, api);
    await flushPromises();
    expect(page.find('[data-testid=webhook-new]').exists()).toBe(false);
    expect(page.find('[data-testid=webhooks-not-allowed]').exists()).toBe(true);
    expect(page.find('[data-testid=webhooks-no-public-url]').text()).toContain('FNLOOM_PUBLIC_URL');
  });
});

describe('the Settings card', () => {
  it('shows a person their own webhooks only when they may make them, and an admin the way to every one', async () => {
    const allowed = mountWith(WebhooksSettings, fakeApi(PERSON, [endpoint(1)]).api);
    await flushPromises();
    expect(allowed.find('[data-testid=webhook-whk_1]').exists()).toBe(true);
    allowed.unmount();
    const refused = mountWith(WebhooksSettings, fakeApi({ ...PERSON, mayMake: false }, []).api);
    await flushPromises();
    expect(refused.find('[data-testid=webhooks-settings]').exists()).toBe(false);
    refused.unmount();
    const admin = mountWith(WebhooksSettings, fakeApi(ADMIN, []).api);
    await flushPromises();
    expect(admin.find('[data-testid=webhooks-settings]').text()).toContain('Manage every webhook');
    expect(admin.find('[data-testid=webhook-list]').exists()).toBe(false);
  });
});
