/**
 * Inbound webhooks on the real stack: the admin makes an endpoint through the web API, an outside sender (a plain
 * HTTP client with no sign-in) POSTs JSON to its URL, and the call is in the admin's event log as
 * `hub/webhook.received` with the body and the kept headers; a body over 32 KB and a GET are refused; a new URL
 * retires the old one; turning it off and deleting it make the URL answer "not found". (Who may make endpoints, the
 * caps and the audience are covered on a real store in `packages/hub/src/events/webhooks.test.ts`.)
 */
import { EventId, WEBHOOK_BODY_MAX, type WebhookId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { SignedIn } from '../scripts/hub-client.ts';
import { admin } from './kit.ts';

let me: SignedIn;
const made: WebhookId[] = [];

beforeAll(async () => { me = await admin(); });
afterAll(async () => {
  for (const id of made) await me.hub.call('webhookDelete', { id }).catch(() => undefined);
  me.close();
});

/** The URL the hub handed out, on the address this test reaches the hub at. */
const here = (url: string): string => new URL(new URL(url).pathname, inject('e2eHub').url).toString();

/** Post to an endpoint as an outside sender would. */
const send = (url: string, body: string, init: RequestInit = {}) => fetch(here(url), { method: 'POST', body, ...init });

describe('inbound webhooks', () => {
  it('turns a sender’s call into an event in the owner’s log', async () => {
    const rules = await me.hub.call('webhookRules', {});
    expect(rules).toMatchObject({ mayMake: true, admin: true });
    const endpoint = await me.hub.call('webhookCreate', { name: 'e2e sender' });
    made.push(endpoint.endpoint.id);
    expect(endpoint.url).toMatch(/\/hooks\/in\/[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(await me.hub.call('webhookList', {}))).not.toContain(new URL(endpoint.url).pathname.split('/').pop());

    const body = JSON.stringify({ action: 'opened', number: 7 });
    const res = await send(endpoint.url, body, { headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', cookie: 'not=kept' } });
    expect(res.status).toBe(202);
    const answer = await res.json() as { event: string }; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the route's JSON answer
    const detail = await me.hub.call('eventGet', { id: EventId.parse(answer.event) });
    expect(detail.event).toMatchObject({ name: 'hub/webhook.received', title: 'Webhook e2e sender called' });
    expect(detail.event.payload).toMatchObject({ endpoint: endpoint.endpoint.id, method: 'POST', contentType: 'application/json', body, headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request' } });
    expect(detail.event.payload?.['headers']).not.toHaveProperty('cookie');
    expect(detail.untrusted).toEqual(expect.arrayContaining(['body', 'headers']));
    const log = await me.hub.call('eventLog', { events: ['hub/webhook.received'], limit: 5 });
    expect(log.items.map((one) => one.id)).toContain(answer.event);
    expect((await me.hub.call('webhookList', {})).find((one) => one.id === endpoint.endpoint.id)).toMatchObject({ calls: 1 });
  });

  it('refuses a body over 32 KB and other methods, and stops answering once replaced, off or deleted', async () => {
    const endpoint = await me.hub.call('webhookCreate', { name: 'e2e refusals' });
    made.push(endpoint.endpoint.id);
    expect((await send(endpoint.url, 'x'.repeat(WEBHOOK_BODY_MAX + 1))).status).toBe(413);
    expect((await fetch(here(endpoint.url))).status).toBe(405);
    const rotated = await me.hub.call('webhookRotate', { id: endpoint.endpoint.id });
    expect((await send(endpoint.url, '{}')).status).toBe(404);
    expect((await send(rotated.url, '{}')).status).toBe(202);
    await me.hub.call('webhookUpdate', { id: endpoint.endpoint.id, enabled: false });
    expect((await send(rotated.url, '{}')).status).toBe(404);
    await me.hub.call('webhookUpdate', { id: endpoint.endpoint.id, enabled: true });
    await me.hub.call('webhookDelete', { id: endpoint.endpoint.id });
    expect((await send(rotated.url, '{}')).status).toBe(404);
    expect((await fetch(new URL('/hooks/in/never-made-0123456789abcdef', inject('e2eHub').url), { method: 'POST', body: '{}' })).status).toBe(404);
  });
});
