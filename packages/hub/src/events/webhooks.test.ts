/**
 * Inbound webhooks on a real store and a real HTTP server: making, listing, changing and deleting endpoints (admins
 * and people, as the admin's setting allows), and calls to `/hooks/in/<token>` becoming `hub/webhook.received` events
 * for the endpoint's owner, with the body capped, the headers kept to the allowed list, each endpoint's own cap, the
 * event's switch, and every refusal answering as little as an unknown token.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  ActorId, EVENTS_HUB_DEFAULT, EVENTS_OPTION, QualifiedName, WEBHOOK_BODY_MAX, type EventsHubSettings, type UserActor, type WebhookId,
} from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { openScope, type AccessScope } from '../access/index.ts';
import { WebhookRoute } from '../api/webhooks.ts';
import { openTestStore } from '../store/fixtures.ts';
import type { HubStore } from '../store/index.ts';
import { memoryLog, RecordingBus } from '../testing.ts';
import { AudienceJudge } from './audience.ts';
import { EventCatalog } from './catalog.ts';
import { EventService } from './service.ts';
import { webhookTokenHash, WebhookEndpoints } from './webhooks.ts';

const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const CAL = ActorId.parse('act_cal');
const RECEIVED = QualifiedName.parse('hub/webhook.received');

const person = (id: ActorId, role: 'admin' | 'member', disabled = false): UserActor => ({
  id, kind: 'user', name: id.slice(4), about: '', createdAt: 1, disabled, email: `${id.slice(4)}@example.test`, role,
});

/** A member's scope: their own, not an admin. */
const memberScope = (actor: ActorId): AccessScope => ({ ...openScope(actor), admin: false });

interface World {
  readonly store: HubStore;
  readonly bus: RecordingBus;
  readonly catalog: EventCatalog;
  readonly hooks: WebhookEndpoints;
  /** POST (or another method) to a path on the real server. */
  call(path: string, init?: RequestInit): Promise<Response>;
  now: number;
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => { server.close(resolve); });
});

async function world(options: { tokens?: string[] } = {}): Promise<World> {
  const store = await openTestStore();
  const bus = new RecordingBus();
  const state = { now: Date.parse('2026-12-29T10:00:30Z') };
  const clock = () => state.now;
  const log = memoryLog().log;
  const catalog = new EventCatalog({ store, clock, log, manifest: () => Promise.resolve(undefined) });
  const service = new EventService({ store, bus, clock, log, catalog, boot: 'hub_a' });
  await catalog.syncNative();
  for (const one of [person(ADA, 'admin'), person(BEN, 'member'), person(CAL, 'member')]) await store.table('actors').put(one);
  const tokens = [...(options.tokens ?? [])];
  let made = 0;
  const hooks = new WebhookEndpoints({
    store, clock, bus, service: () => service, hubUrl: 'https://hub.example.test/', publicUrl: true,
    scope: (actor) => Promise.resolve(actor === ADA ? openScope(actor) : memberScope(actor)),
    token: () => tokens.shift() ?? `token-number-${String((made += 1))}-abcdefghijklmnop`,
  });
  const route = new WebhookRoute(() => hooks);
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://hub').pathname;
    void route.serve(req, res, path).then((served) => { if (!served) res.writeHead(404).end('not mine'); });
  });
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as AddressInfo).port; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a TCP server's address
  return {
    store, bus, catalog, hooks,
    call: (path, init) => fetch(`http://127.0.0.1:${String(port)}${path}`, { method: 'POST', ...init }),
    get now() { return state.now; }, set now(at: number) { state.now = at; },
  };
}

/** The path of a URL the hub handed out. */
const pathOf = (url: string): string => new URL(url).pathname;

async function setWho(store: HubStore, who: NonNullable<EventsHubSettings['webhooks']>['who'] | undefined): Promise<void> {
  const value: EventsHubSettings = { ...EVENTS_HUB_DEFAULT, ...(who === undefined ? {} : { webhooks: { who } }) };
  await store.table('hubOptions').put({ key: EVENTS_OPTION, value, setBy: ADA, updatedAt: 1 });
}

describe('webhook endpoints', () => {
  it('makes an endpoint whose URL is shown once and whose token is kept only as a hash', async () => {
    const w = await world({ tokens: ['secret-token-0123456789-abcdefWXYZ'] });
    const made = await w.hooks.create({ name: 'GitHub pushes' }, { id: ADA });
    expect(made.url).toBe('https://hub.example.test/hooks/in/secret-token-0123456789-abcdefWXYZ');
    expect(made.endpoint).toMatchObject({ name: 'GitHub pushes', owner: ADA, enabled: true, calls: 0, tokenHint: 'WXYZ', base: 'https://hub.example.test/hooks/in' });
    expect(made.endpoint).not.toHaveProperty('tokenHash');
    const row = await w.store.table('webhookEndpoints').get(made.endpoint.id);
    expect(row?.tokenHash).toBe(webhookTokenHash('secret-token-0123456789-abcdefWXYZ'));
    expect(JSON.stringify(row)).not.toContain('secret-token-0123456789');
    expect(JSON.stringify(await w.hooks.list({ id: ADA }))).not.toContain('secret-token-0123456789');
    expect(w.bus.of('admin.action')).toEqual([{ by: ADA, endpoint: 'webhookCreate', read: false }]);
  });

  it('turns a call into hub/webhook.received for the owner, with the body and only the allowed headers', async () => {
    const w = await world();
    const made = await w.hooks.create({ name: 'Stripe' }, { id: ADA });
    const body = JSON.stringify({ type: 'invoice.paid', id: 'evt_1' });
    const res = await w.call(pathOf(made.url), {
      body, headers: { 'content-type': 'application/json', 'user-agent': 'Stripe/1.0', 'stripe-signature': 't=1,v1=abc', authorization: 'Bearer nope', cookie: 'a=b', 'x-gitlab-token': 'shared-secret', 'x-other': 'dropped' },
    });
    expect(res.status).toBe(202);
    const answer = await res.json() as { ok: boolean; event: string }; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the route's JSON answer
    expect(answer.ok).toBe(true);
    const events = (await w.store.table('events').find({ where: { name: RECEIVED }, limit: 100 })).items;
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.id).toBe(answer.event);
    expect(event?.title).toBe('Webhook Stripe called');
    expect(event?.actor).toBe(ADA);
    expect(event?.audOwner).toBe(ADA);
    expect(event?.payload).toEqual({
      endpoint: made.endpoint.id, name: 'Stripe', owner: ADA, method: 'POST', contentType: 'application/json', body,
      headers: { 'content-type': 'application/json', 'user-agent': 'Stripe/1.0', 'stripe-signature': 't=1,v1=abc' },
    });
    const row = await w.store.table('webhookEndpoints').get(made.endpoint.id);
    expect(row).toMatchObject({ calls: 1, lastCalledAt: w.now });
  });

  it('lets only the owner (and admins) see a person’s webhook events', async () => {
    const w = await world();
    await setWho(w.store, 'everyone');
    const made = await w.hooks.create({ name: 'Mine' }, { id: BEN });
    expect((await w.call(pathOf(made.url), { body: 'hello' })).status).toBe(202);
    const event = (await w.store.table('events').find({ where: { name: RECEIVED }, limit: 100 })).items[0];
    if (event === undefined) throw new Error('no event');
    const judge = new AudienceJudge(w.store);
    expect((await judge.visible(event, { kind: 'person', scope: memberScope(BEN), groups: [] })).visible).toBe(true);
    expect((await judge.visible(event, { kind: 'person', scope: memberScope(CAL), groups: [] })).visible).toBe(false);
  });

  it('answers 404 alike for an unknown token, one turned off, one replaced, one deleted and a gone owner', async () => {
    const w = await world();
    await setWho(w.store, 'everyone');
    expect((await w.call('/hooks/in/never-made-0123456789abcdef', { body: 'x' })).status).toBe(404);
    expect((await w.call('/hooks/in/short', { body: 'x' })).status).toBe(404);
    expect((await w.call('/hooks/in/', { body: 'x' })).status).toBe(404);
    const made = await w.hooks.create({ name: 'A' }, { id: ADA });
    await w.hooks.update({ id: made.endpoint.id, enabled: false }, { id: ADA });
    const off = await w.call(pathOf(made.url), { body: 'x' });
    expect(off.status).toBe(404);
    expect(await off.json()).toEqual({ ok: false, error: 'not found' });
    await w.hooks.update({ id: made.endpoint.id, enabled: true }, { id: ADA });
    const rotated = await w.hooks.rotate(made.endpoint.id, { id: ADA });
    expect(rotated.url).not.toBe(made.url);
    expect((await w.call(pathOf(made.url), { body: 'x' })).status).toBe(404);
    expect((await w.call(pathOf(rotated.url), { body: 'x' })).status).toBe(202);
    await w.hooks.remove(made.endpoint.id, { id: ADA });
    expect((await w.call(pathOf(rotated.url), { body: 'x' })).status).toBe(404);
    // a person turned off: their endpoint stops answering
    const ben = await w.hooks.create({ name: 'B' }, { id: BEN });
    await w.store.table('actors').put(person(BEN, 'member', true));
    expect((await w.call(pathOf(ben.url), { body: 'x' })).status).toBe(404);
    expect((await w.store.table('events').find({ where: { name: RECEIVED }, limit: 100 })).items).toHaveLength(1);
  });

  it('refuses a body over 32 KB with 413 and stores nothing, and other methods with 405', async () => {
    const w = await world();
    const made = await w.hooks.create({ name: 'Big' }, { id: ADA });
    const big = await w.call(pathOf(made.url), { body: 'x'.repeat(WEBHOOK_BODY_MAX + 1) });
    expect(big.status).toBe(413);
    expect((await w.call(pathOf(made.url), { body: 'x'.repeat(WEBHOOK_BODY_MAX) })).status).toBe(202);
    const get = await w.call(pathOf(made.url), { method: 'GET' });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST, PUT, PATCH');
    expect((await w.call(pathOf(made.url), { method: 'PUT', body: '{}' })).status).toBe(202);
    expect((await w.store.table('events').find({ where: { name: RECEIVED }, limit: 100 })).items).toHaveLength(2);
  });

  it('holds each endpoint to its own calls a minute (429 with Retry-After), counted apart from other endpoints', async () => {
    const w = await world();
    const slow = await w.hooks.create({ name: 'Slow', perMinute: 2 }, { id: ADA });
    const other = await w.hooks.create({ name: 'Other', perMinute: 2 }, { id: ADA });
    expect((await w.call(pathOf(slow.url), { body: '1' })).status).toBe(202);
    expect((await w.call(pathOf(slow.url), { body: '2' })).status).toBe(202);
    const over = await w.call(pathOf(slow.url), { body: '3' });
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toBe('60');
    expect((await w.call(pathOf(other.url), { body: '1' })).status).toBe(202);
    expect(await w.store.table('webhookEndpoints').get(slow.endpoint.id)).toMatchObject({ calls: 2, refused: 1 });
    w.now += 60_000;
    expect((await w.call(pathOf(slow.url), { body: '4' })).status).toBe(202);
    // back to the default
    const reset = await w.hooks.update({ id: slow.endpoint.id, perMinute: null }, { id: ADA });
    expect(reset.perMinute).toBeUndefined();
  });

  it('answers 503 while an admin has turned the event off', async () => {
    const w = await world();
    const made = await w.hooks.create({ name: 'Off' }, { id: ADA });
    await w.catalog.update(RECEIVED, { enabled: false }, ADA);
    expect((await w.call(pathOf(made.url), { body: 'x' })).status).toBe(503);
    expect((await w.store.table('events').find({ where: { name: RECEIVED }, limit: 100 })).items).toHaveLength(0);
  });
});

describe('who may make endpoints', () => {
  it('is admins only until the admin lets people, then each person manages only their own', async () => {
    const w = await world();
    expect(await w.hooks.rules({ id: BEN })).toEqual({ mayMake: false, admin: false, base: 'https://hub.example.test/hooks/in', publicUrl: true });
    await expect(w.hooks.create({ name: 'Nope' }, { id: BEN })).rejects.toMatchObject({ status: 403 });
    await setWho(w.store, 'everyone');
    expect((await w.hooks.rules({ id: BEN })).mayMake).toBe(true);
    const ben = await w.hooks.create({ name: 'Ben’s' }, { id: BEN });
    const cal = await w.hooks.create({ name: 'Cal’s' }, { id: CAL });
    expect((await w.hooks.list({ id: BEN })).map((one) => one.id)).toEqual([ben.endpoint.id]);
    expect((await w.hooks.list({ id: ADA })).map((one) => one.id).sort()).toEqual([ben.endpoint.id, cal.endpoint.id].sort());
    // another's endpoint is not found, whatever is asked of it
    await expect(w.hooks.update({ id: cal.endpoint.id, enabled: false }, { id: BEN })).rejects.toMatchObject({ status: 404 });
    await expect(w.hooks.rotate(cal.endpoint.id, { id: BEN })).rejects.toMatchObject({ status: 404 });
    await expect(w.hooks.remove(cal.endpoint.id, { id: BEN })).rejects.toMatchObject({ status: 404 });
    await expect(w.hooks.create({ name: 'For Cal', owner: CAL }, { id: BEN })).rejects.toMatchObject({ status: 403 });
    // a person's own changes aren't admin actions
    expect(w.bus.of('admin.action')).toEqual([]);
    // the admin takes the permission back: people's endpoints stop answering, admins' still do
    await setWho(w.store, 'admins');
    expect((await w.call(pathOf(ben.url), { body: 'x' })).status).toBe(404);
  });

  it('lets an admin make an endpoint for a person, and lets the members of chosen groups make their own', async () => {
    const w = await world();
    const forBen = await w.hooks.create({ name: 'For Ben', owner: BEN }, { id: ADA });
    expect(forBen.endpoint).toMatchObject({ owner: BEN, createdBy: ADA });
    await expect(w.hooks.create({ name: 'Nobody', owner: ActorId.parse('act_nobody') }, { id: ADA })).rejects.toMatchObject({ status: 400 });
    // made for Ben by an admin: it answers though Ben may not make endpoints himself
    expect((await w.call(pathOf(forBen.url), { body: 'x' })).status).toBe(202);
    // Ben sees it and may change it, but not make another
    expect((await w.hooks.list({ id: BEN })).map((one) => one.id)).toEqual([forBen.endpoint.id]);
    await expect(w.hooks.create({ name: 'Another' }, { id: BEN })).rejects.toMatchObject({ status: 403 });
    const team = ActorId.parse('act_team');
    await w.store.table('memberships').put({ group: team, user: BEN, addedBy: ADA, addedAt: 1 });
    await setWho(w.store, [team]);
    expect((await w.hooks.rules({ id: BEN })).mayMake).toBe(true);
    expect((await w.hooks.rules({ id: CAL })).mayMake).toBe(false);
    expect((await w.call(pathOf(forBen.url), { body: 'x' })).status).toBe(202);
    const id: WebhookId = forBen.endpoint.id;
    expect((await w.hooks.update({ id, name: 'Renamed' }, { id: BEN })).name).toBe('Renamed');
  });
});
