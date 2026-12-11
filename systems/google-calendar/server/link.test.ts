/**
 * Google Calendar over the SDK's real link runtime and an in-memory hub, against the fake Google: the connect flow
 * (consent URL, code for tokens and account, revoke), every fn acting as the run's connection, tokens refreshed when
 * Google refuses them (and handed back to the hub), an expired connection reported, and the real `FetchGoogleApi`'s
 * requests and problems over a scripted `fetch`.
 */
import { readFileSync } from 'node:fs';
import { ConnectDecl, SystemPackageManifest, mintId, type Json, type OutcomeWire, type QualifiedName, type RunConnection } from '@fnloom/core';
import { hostAllowed, serve, type RunningSystem } from '@fnloom/sdk/server';
import { FakeHub, TEST_USER, openMemoryStore } from '@fnloom/sdk/server/testing';
import { syncMigrations } from '@fnloom/sdk/server/sync';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CALENDAR_CONNECT, googleCalendar } from '../shared/index.ts';
import { endAfter, eventOf, instantOf, timeOf } from './calendar.ts';
import { calendarEnv } from './env.ts';
import { FAKE_ACCOUNT, FakeGoogleApi } from './fake.ts';
import { FetchGoogleApi, GOOGLE_ENDPOINTS, GoogleProblem, type GoogleEndpoints } from './google.ts';
import { createCalendarImpl } from './impl.ts';
import { CalendarConnector } from './connector.ts';

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));
const CONFIG = { clientId: 'client-1', clientSecret: 'shh', hubUrl: 'https://hub.example' };
const REDIRECT = 'https://hub.example/connect/callback';
const NOW = Date.parse('2026-11-08T12:00:00Z');

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

describe('google-calendar over the link', () => {
  let running: RunningSystem<'google-calendar'> | undefined;
  let hub: FakeHub;
  let google: FakeGoogleApi;
  let connection: RunConnection | undefined;

  /** Run a fn as the hub does: with the person's connection, when there is one. */
  const run = (fn: QualifiedName, args: Json) => hub.run(fn, args, connection === undefined ? {} : { connection });

  /**
   * A connection made before the hub signed people in itself (the system's own flow with the admin's client, still in
   * its config): the system refreshes its tokens and hands them back.
   */
  async function connect(settings: Json = {}): Promise<RunConnection> {
    const id = mintId('connection');
    const connector = new CalendarConnector(google, () => NOW);
    const started = connector.start(CONFIG, { connection: id, owner: TEST_USER.id, redirect: REDIRECT, state: 'signed-state' });
    expect(new URL(started.url).searchParams.get('state')).toBe('signed-state');
    const result = await connector.finish(CONFIG, { connection: id, owner: TEST_USER.id, redirect: REDIRECT, answer: { params: { code: 'good-code', state: 'signed-state' } } });
    if (!('credentials' in result)) { throw new Error(result.problem); }
    expect(result.account).toEqual({
      label: FAKE_ACCOUNT.email, detail: FAKE_ACCOUNT.name,
      // the account's calendars become the settings pickers
      choices: {
        calendars: [{ value: 'primary', label: FAKE_ACCOUNT.email, hint: 'Primary', icon: 'calendar' }, { value: 'work', label: 'Work', icon: 'calendar' }],
        defaultCalendar: [{ value: 'primary', label: FAKE_ACCOUNT.email, hint: 'Primary', icon: 'calendar' }, { value: 'work', label: 'Work', icon: 'calendar' }],
      },
    });
    connection = { id, owner: TEST_USER.id, credentials: result.credentials, settings };
    return connection;
  }

  beforeEach(async () => {
    google = new FakeGoogleApi();
    connection = undefined;
    const impl = createCalendarImpl({ settings: calendarEnv.parse(), api: google, now: () => NOW });
    hub = new FakeHub({ config: CONFIG });
    running = await serve(googleCalendar, impl, { hub: 'ws://hub.test/link', state: 'unused', version: packageManifest.version, store: { migrations: syncMigrations } }, hub.host({ storeConnect: () => openMemoryStore() }));
    await running.ready();
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('is named as system.json says; its connect declaration covers every fn, deleting on (and asking) by default', () => {
    expect(googleCalendar.name).toBe(packageManifest.name);
    expect(ConnectDecl.parse(CALENDAR_CONNECT).fns).toMatchObject({ list_events: { on: true, ask: false }, create_event: { on: true, ask: true }, delete_event: { on: true, ask: true }, cancel_event: { on: true, ask: true } });
    expect(Object.keys(CALENDAR_CONNECT.fns).sort()).toEqual(hub.manifests[0]?.fns.map((f) => f.name).sort());
    // every fn is in one of its API groups, which the hub indexes (`<system>/api.<group>`)
    expect(hub.manifests[0]?.groups?.map((group) => group.name)).toEqual(['events', 'schedule', 'changes', 'sync']);
    for (const decl of hub.manifests[0]?.fns ?? []) { expect(['events', 'schedule', 'changes', 'sync'], decl.name).toContain(decl.group); }
    // every change asks first, with a card (its preview), and the person may say "always allow" for it; turning sync
    // on asks once (it stores a copy), deleting the copy every time
    const asks: Record<string, unknown> = { sync_on: { preview: true, remember: true }, sync_delete_records: { preview: true, remember: false } };
    for (const decl of hub.manifests[0]?.fns ?? []) { expect(decl.approval, decl.name).toEqual(decl.group === 'changes' ? { preview: true, remember: true } : asks[decl.name]); }
  });

  it('may reach every Google host it calls (its process’s proxy lets through only its grants.network)', () => {
    const network = hub.manifests[0]?.grants?.network ?? [];
    for (const url of [GOOGLE_ENDPOINTS.calendar, GOOGLE_ENDPOINTS.token, GOOGLE_ENDPOINTS.revoke, GOOGLE_ENDPOINTS.userinfo]) {
      expect(hostAllowed(network, new URL(url).hostname), url).toBe(true);
    }
    expect(hostAllowed(network, 'evil.example')).toBe(false);
  });

  it('fails every fn plainly without a connection', async () => {
    expect(await run('google-calendar/list_events', {})).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'not-connected' } });
  });

  it('keeps someone the connection is shared with to the calendars its owner chose', async () => {
    connection = { ...await connect({ calendars: ['work'] }), owner: mintId('actor') };
    done(await run('google-calendar/list_events', { calendar: 'work' }));
    done(await run('google-calendar/create_event', { title: 'Offsite', start: '2026-11-10' }));
    expect(await run('google-calendar/list_events', { calendar: 'secret' })).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'forbidden' } });
    expect(await run('google-calendar/create_event', { title: 'Sneaky', start: '2026-11-10', calendar: 'secret' })).toMatchObject({ status: 'failed', error: { code: 'forbidden' } });
    expect(google.calls.some((call) => call.includes('secret'))).toBe(false);
  });

  it('creates, lists, searches, reads, changes and deletes events as the person', async () => {
    await connect({ calendars: ['primary', 'work'] });
    const made = done(await run('google-calendar/create_event', { title: 'Dentist', start: '2026-11-09T09:00:00-05:00', location: 'Main St', attendees: ['sam@example.com'] }));
    expect(made).toMatchObject({ title: 'Dentist', calendar: 'primary', allDay: false, start: '2026-11-09T09:00:00-05:00', end: '2026-11-09T15:00:00.000Z', attendees: [{ email: 'sam@example.com', response: 'none' }], myResponse: 'organizer' });
    done(await run('google-calendar/create_event', { title: 'Offsite', start: '2026-11-10', calendar: 'work' }));
    expect(google.stored.get('work')?.[0]).toMatchObject({ start: { date: '2026-11-10' }, end: { date: '2026-11-11' } });

    const listed = done(await run('google-calendar/list_events', {}));
    expect(listed).toMatchObject({ events: [{ title: 'Dentist' }, { title: 'Offsite', calendar: 'work', allDay: true }], more: false });
    expect(done(await run('google-calendar/list_events', { limit: 1 }))).toMatchObject({ events: [{ title: 'Dentist' }], more: true });
    expect(done(await run('google-calendar/search_events', { query: 'dentist' }))).toMatchObject({ events: [{ title: 'Dentist' }] });
    expect(google.calls).toContain('events work q=dentist');

    const { id } = z.object({ id: z.string() }).parse(made);
    expect(done(await run('google-calendar/update_event', { id, title: 'Dentist (moved)', start: '2026-11-09T10:00:00-05:00' }))).toMatchObject({ title: 'Dentist (moved)', start: '2026-11-09T10:00:00-05:00', location: 'Main St' });
    expect(done(await run('google-calendar/get_event', { id }))).toMatchObject({ title: 'Dentist (moved)' });
    expect(done(await run('google-calendar/delete_event', { id }))).toEqual({ deleted: true, title: 'Dentist (moved)', told: ['sam@example.com'] });
    expect(google.calls).toContain(`remove primary ${id} send=all`);
    expect(await run('google-calendar/get_event', { id })).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'not-found' } });
  });

  it('refuses times that are not times, and a mixed all-day range', async () => {
    await connect();
    expect(await run('google-calendar/create_event', { title: 'x', start: 'tomorrow' })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'start' }] } });
    expect(await run('google-calendar/create_event', { title: 'x', start: '2026-11-09', end: '2026-11-09T10:00:00Z' })).toMatchObject({ status: 'invalid-input' });
    expect(await run('google-calendar/list_events', { from: 'soon' })).toMatchObject({ status: 'invalid-input' });
  });

  it('refreshes a refused token once and hands the new one to the hub; reports a connection Google gave up on', async () => {
    const connected = await connect();
    const token = z.object({ accessToken: z.string() }).parse(connected.credentials).accessToken;
    google.expire(token);
    expect(await run('google-calendar/list_events', {})).toMatchObject({ status: 'done' });
    expect(hub.connectionUpdates).toHaveLength(1);
    expect(hub.connectionUpdates[0]).toMatchObject({ connection: connected.id, update: { credentials: { refreshToken: 'refresh-1' } } });

    google.refreshTokens.clear();
    google.live.clear();
    expect(await run('google-calendar/list_events', {})).toMatchObject({ status: 'failed', error: { class: 'fatal', code: 'reconnect' } });
    expect(JSON.stringify(hub.connectionUpdates.at(-1)?.update)).toContain('connect your calendar again');
  });

  it('says what went wrong connecting, and revokes on disconnect', async () => {
    const id = mintId('connection');
    const connector = new CalendarConnector(google, () => NOW);
    const ask = (params: Record<string, string>) => connector.finish(CONFIG, { connection: id, owner: TEST_USER.id, redirect: REDIRECT, answer: { params } });
    expect(await ask({ error: 'access_denied' })).toEqual({ problem: 'You didn\'t allow access to your calendar.' });
    expect(await ask({})).toHaveProperty('problem');
    expect(await ask({ code: 'bad' })).toEqual({ problem: 'Bad code.' });
    google.grantRefresh = false;
    expect(await ask({ code: 'good-code' })).toHaveProperty('problem');
    expect(await connector.finish(CONFIG, { connection: id, owner: TEST_USER.id, redirect: REDIRECT, answer: { form: {} } })).toHaveProperty('problem');
    google.grantRefresh = true;
    const connected = await connect();
    expect(await connector.disconnect(connected)).toBe(true);
    expect(google.refreshTokens.size).toBe(0);
    expect(await connector.disconnect({ credentials: null })).toBe(false);
  });

  it('signs in through the hub: runs use the fresh token the hub hands over, and never refresh it themselves', async () => {
    // the sign-in the hub gets is the declaration's: scopes with the extras, fnloomScopes the base (fns.test.ts checks both)
    expect(hub.manifests[0]?.connect?.how).toEqual(CALENDAR_CONNECT.how);
    const tokens = await google.exchange(CONFIG, 'good-code');
    const token = { token: tokens.access_token, provider: 'google' as const, account: FAKE_ACCOUNT.email, expiresAt: NOW + 3_600_000 };
    // the hub asks for the account right after the sign-in: its calendars fill the settings pickers again
    expect(await hub.connectAccount({ connection: mintId('connection'), owner: TEST_USER.id, token })).toMatchObject({
      label: FAKE_ACCOUNT.email, choices: { calendars: [{ value: 'primary' }, { value: 'work' }], defaultCalendar: [{ value: 'primary' }, { value: 'work' }] },
    });
    connection = { id: mintId('connection'), owner: TEST_USER.id, credentials: token, settings: {} };
    expect(await run('google-calendar/list_events', {})).toMatchObject({ status: 'done' });
    // a refused token is the hub's to refresh: the run asks the person to reconnect, and nothing is handed back
    google.expire(tokens.access_token);
    expect(await run('google-calendar/list_events', {})).toMatchObject({ status: 'failed', error: { code: 'reconnect' } });
    expect(hub.connectionUpdates).toHaveLength(0);
    // a token for another provider is no Google token
    connection = { ...connection, credentials: { token: 'x', provider: 'github' } };
    expect(await run('google-calendar/list_events', {})).toMatchObject({ status: 'failed', error: { code: 'reconnect' } });
  });
});

describe('calendar helpers', () => {
  it('reads times as Google takes them', () => {
    expect(timeOf('2026-11-08', 'UTC')).toEqual({ date: '2026-11-08' });
    expect(timeOf('2026-11-08T09:00:00-05:00', 'America/New_York')).toEqual({ dateTime: '2026-11-08T09:00:00-05:00', timeZone: 'America/New_York' });
    expect(timeOf('nope', 'UTC')).toBeUndefined();
    expect(endAfter({ date: '2026-12-31' })).toEqual({ date: '2027-01-01' });
    // a time without an offset is the person's wall clock: the hour is added to it, whatever this machine's zone
    expect(endAfter({ dateTime: '2026-11-08T23:30:00', timeZone: 'America/New_York' })).toEqual({ dateTime: '2026-11-09T00:30:00.000', timeZone: 'America/New_York' });
    expect(endAfter({ dateTime: '2026-11-08T09:00:00-05:00', timeZone: 'America/New_York' })).toEqual({ dateTime: '2026-11-08T15:00:00.000Z', timeZone: 'America/New_York' });
    // a range's date is the person's day, a time without an offset their wall clock (not UTC, not this machine's)
    expect(instantOf('2026-11-08', 'UTC')).toBe('2026-11-08T00:00:00.000Z');
    expect(instantOf('2026-11-08', 'America/Los_Angeles')).toBe('2026-11-08T08:00:00.000Z');
    expect(instantOf('2026-11-08', 'Asia/Kolkata')).toBe('2026-11-07T18:30:00.000Z');
    expect(instantOf('2026-11-08', 'Pacific/Chatham')).toBe('2026-11-07T10:15:00.000Z');
    expect(instantOf('2026-11-08T13:00', 'America/New_York')).toBe('2026-11-08T18:00:00.000Z');
    // the day New York falls back: midnight is still daylight time
    expect(instantOf('2026-11-01', 'America/New_York')).toBe('2026-11-01T04:00:00.000Z');
    expect(instantOf('2026-11-08T13:00:00+01:00', 'America/New_York')).toBe('2026-11-08T12:00:00.000Z');
    expect(instantOf('nope', 'UTC')).toBeUndefined();
    expect(eventOf({ id: 'e', start: { date: '2026-11-08' }, end: { date: '2026-11-09' } }, 'primary')).toMatchObject({ title: '(no title)', allDay: true, attendees: [] });
  });
});

describe('FetchGoogleApi', () => {
  const endpoints: GoogleEndpoints = { auth: 'https://g.test/auth', token: 'https://g.test/token', revoke: 'https://g.test/revoke', userinfo: 'https://g.test/me', calendar: 'https://g.test/cal' };
  function api(answer: (url: string, init: RequestInit) => Response) {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, init: init ?? {} });
      return Promise.resolve(answer(url, init ?? {}));
    };
    return { google: new FetchGoogleApi({ fetch: fetchFn, endpoints, timeout: 1_000 }), seen };
  }
  const client = { clientId: 'id', clientSecret: 'secret' };

  it('asks for offline consent with the scopes, and trades a code with the client', async () => {
    const { google, seen } = api(() => Response.json({ access_token: 'a', expires_in: 60, refresh_token: 'r' }));
    const url = new URL(google.authUrl(client, REDIRECT, 'st'));
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: 'id', redirect_uri: REDIRECT, access_type: 'offline', prompt: 'consent', state: 'st', response_type: 'code' });
    expect(url.searchParams.get('scope')).toContain('calendar.events');
    expect(await google.exchange(client, 'c', REDIRECT)).toMatchObject({ access_token: 'a', refresh_token: 'r' });
    expect(seen[0]?.init.body).toContain('grant_type=authorization_code');
  });

  it('sends the bearer token, encodes ids, and reads pages of events', async () => {
    const { google, seen } = api(() => Response.json({ items: [{ id: 'e1', summary: 'A' }], nextPageToken: 'n' }));
    expect(await google.events('tok', 'me@example.com', { timeMin: '2026-01-01T00:00:00Z', timeMax: '2026-02-01T00:00:00Z', maxResults: 5, q: 'x' })).toEqual({ items: [{ id: 'e1', summary: 'A' }], more: true });
    expect(seen[0]?.url).toContain('/calendars/me%40example.com/events?');
    expect(new Headers(seen[0]?.init.headers).get('authorization')).toBe('Bearer tok');
  });

  it('turns statuses into problems, and a refused refresh into expired', async () => {
    const statuses = [401, 403, 404, 429, 500, 400];
    const codes: string[] = [];
    for (const status of statuses) {
      const { google } = api(() => new Response('{"error":"x"}', { status }));
      try { await google.account('t'); } catch (error) { if (error instanceof GoogleProblem) { codes.push(error.code); } }
    }
    expect(codes).toEqual(['unauthorized', 'forbidden', 'not-found', 'busy', 'busy', 'invalid']);
    const refused = api(() => new Response('{"error":"invalid_grant"}', { status: 400 }));
    await expect(refused.google.refresh(client, 'r')).rejects.toMatchObject({ code: 'expired' });
    const garbled = api(() => new Response('<html>', { status: 200 }));
    await expect(garbled.google.calendars('t')).rejects.toMatchObject({ code: 'garbled' });
    const empty = api(() => new Response(null, { status: 204 }));
    await expect(empty.google.remove('t', 'primary', 'e', 'all')).resolves.toBeUndefined();
  });
});
