/**
 * Outlook Calendar over the SDK's real link runtime and an in-memory hub, with the real `FetchGraphApi` against the
 * fake Microsoft Graph (`fake.ts`): the connect flow (sign-in URL, code for tokens, the account from its calendars),
 * every fn acting as the run's connection in the person's time zone, paging, repeating and all-day events,
 * throttling waited out or reported, tokens refreshed when Microsoft refuses them (and handed back to the hub), and an
 * expired connection reported.
 */
import { readFileSync } from 'node:fs';
import { ConnectDecl, SystemPackageManifest, mintId, type Json, type OutcomeWire, type QualifiedName, type RunConnection } from '@fnloom/core';
import { hostAllowed, serve, type RunningSystem } from '@fnloom/sdk/server';
import { FakeHub, TEST_USER, openMemoryStore } from '@fnloom/sdk/server/testing';
import { syncMigrations } from '@fnloom/sdk/server/sync';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OUTLOOK_CONNECT, outlookCalendar } from '../shared/index.ts';
import { endAfter, eventOf, isoOf, matches, timeOf } from './calendar.ts';
import { outlookEnv } from './env.ts';
import { FAKE_CLIENT, FAKE_ENDPOINTS, FAKE_OWNER, FakeGraph, HOLIDAYS, MAIN, WORK } from './fake.ts';
import { FetchGraphApi, GRAPH_ENDPOINTS, GraphProblem } from './graph.ts';
import { createOutlookImpl } from './impl.ts';
import { CalendarConnector } from './connector.ts';
import { instantIn, isoIn } from './zones.ts';

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));
const CONFIG = { ...FAKE_CLIENT, hubUrl: 'https://hub.example' };
const REDIRECT = 'https://hub.example/connect/callback';
const NOW = Date.parse('2026-11-08T12:00:00Z');
const NEW_YORK = 'America/New_York';

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

const Listed = z.object({ events: z.array(z.object({ id: z.string(), title: z.string(), start: z.string(), end: z.string(), allDay: z.boolean(), seriesId: z.string().optional() })), more: z.boolean() });

describe('outlook-calendar over the link', () => {
  let running: RunningSystem<'outlook-calendar'> | undefined;
  let hub: FakeHub;
  let graph: FakeGraph;
  let waits: number[];
  let api: FetchGraphApi;
  let connection: RunConnection | undefined;

  /** Run a fn as the hub does: with the person's connection, when there is one, in their time zone. */
  const run = (fn: QualifiedName, args: Json, timeZone = NEW_YORK) => hub.run(fn, args, {
    ...(connection === undefined ? {} : { connection }),
    run: hub.runInfo(fn, { time: { now: NOW, timeZone, local: isoIn(NOW, timeZone) } }),
  });
  const list = async (args: Json, timeZone = NEW_YORK) => Listed.parse(done(await run('outlook-calendar/list_events', args, timeZone)));
  /** The calendarView requests Graph got. */
  const views = () => graph.requests.filter((request) => request.path.endsWith('/calendarView'));

  /**
   * A connection made before the hub signed people in itself (the system's own flow with the admin's Entra app, still
   * in its config): the system refreshes its tokens and hands them back.
   */
  async function connect(settings: Json = {}): Promise<RunConnection> {
    const id = mintId('connection');
    const connector = new CalendarConnector(api, () => NOW);
    const started = connector.start(CONFIG, { connection: id, owner: TEST_USER.id, redirect: REDIRECT, state: 'signed-state' });
    const url = new URL(started.url);
    expect(url.origin + url.pathname).toBe(`${FAKE_ENDPOINTS.login}/common/oauth2/v2.0/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: CONFIG.clientId, redirect_uri: REDIRECT, response_type: 'code', response_mode: 'query', state: 'signed-state' });
    expect(url.searchParams.get('scope')?.split(' ')).toEqual(['offline_access', 'https://graph.microsoft.com/Calendars.ReadWrite', 'https://graph.microsoft.com/Calendars.Read.Shared']);
    const result = await connector.finish(CONFIG, { connection: id, owner: TEST_USER.id, redirect: REDIRECT, answer: { params: { code: 'good-code', state: 'signed-state', session_state: 'x' } } });
    if (!('credentials' in result)) { throw new Error(result.problem); }
    const main = { value: 'primary', label: 'Calendar', hint: 'Main', icon: 'calendar' };
    const work = { value: WORK, label: 'Work', icon: 'calendar' };
    expect(result.account).toEqual({
      label: FAKE_OWNER.address, detail: FAKE_OWNER.name,
      // the account's calendars become the settings pickers; a read-only one is never the default
      choices: { calendars: [main, work, { value: HOLIDAYS, label: 'United States holidays', icon: 'calendar' }], defaultCalendar: [main, work] },
    });
    connection = { id, owner: TEST_USER.id, credentials: result.credentials, settings };
    return connection;
  }

  beforeEach(async () => {
    graph = new FakeGraph();
    waits = [];
    connection = undefined;
    api = new FetchGraphApi({ fetch: graph.fetch, endpoints: FAKE_ENDPOINTS, timeout: 5_000, retry: { retries: 2, maxWait: 10_000 }, sleep: (ms) => { waits.push(ms); return Promise.resolve(); } });
    const impl = createOutlookImpl({ settings: outlookEnv.parse(), api, now: () => NOW });
    hub = new FakeHub({ config: CONFIG });
    running = await serve(outlookCalendar, impl, { hub: 'ws://hub.test/link', state: 'unused', version: packageManifest.version, store: { migrations: syncMigrations } }, hub.host({ storeConnect: () => openMemoryStore() }));
    await running.ready();
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('is named as system.json says; its connect declaration covers every fn, deleting on (and asking) by default', () => {
    expect(outlookCalendar.name).toBe(packageManifest.name);
    expect(ConnectDecl.parse(OUTLOOK_CONNECT).fns).toMatchObject({ list_events: { on: true, ask: false }, create_event: { on: true, ask: true }, delete_event: { on: true, ask: true }, cancel_event: { on: true, ask: true } });
    expect(Object.keys(OUTLOOK_CONNECT.fns).sort()).toEqual(hub.manifests[0]?.fns.map((f) => f.name).sort());
    expect(hub.manifests[0]?.groups?.map((group) => group.name)).toEqual(['events', 'schedule', 'changes', 'sync']);
    for (const decl of hub.manifests[0]?.fns ?? []) { expect(['events', 'schedule', 'changes', 'sync'], decl.name).toContain(decl.group); }
    // every change asks first, with a card (its preview), and the person may say "always allow" for it; turning sync
    // on asks once (it stores a copy), deleting the copy every time
    const asks: Record<string, unknown> = { sync_on: { preview: true, remember: true }, sync_delete_records: { preview: true, remember: false } };
    for (const decl of hub.manifests[0]?.fns ?? []) { expect(decl.approval, decl.name).toEqual(decl.group === 'changes' ? { preview: true, remember: true } : asks[decl.name]); }
  });

  it('may reach every Microsoft host it calls (its process’s proxy lets through only its grants.network)', () => {
    const network = hub.manifests[0]?.grants?.network ?? [];
    for (const url of [GRAPH_ENDPOINTS.graph, GRAPH_ENDPOINTS.login]) expect(hostAllowed(network, new URL(url).hostname), url).toBe(true);
    expect(hostAllowed(network, 'evil.example')).toBe(false);
  });

  it('fails every fn plainly without a connection', async () => {
    expect(await run('outlook-calendar/list_events', {})).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'not-connected' } });
  });

  it('keeps someone the connection is shared with to the calendars its owner chose', async () => {
    connection = { ...await connect({ calendars: [WORK] }), owner: mintId('actor') };
    done(await run('outlook-calendar/list_events', { calendar: WORK }));
    done(await run('outlook-calendar/create_event', { title: 'Offsite', start: '2026-11-10' }));
    expect(await run('outlook-calendar/list_events', { calendar: HOLIDAYS })).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'forbidden' } });
    expect(await run('outlook-calendar/create_event', { title: 'Sneaky', start: '2026-11-10', calendar: HOLIDAYS })).toMatchObject({ status: 'failed', error: { code: 'forbidden' } });
    expect(graph.requests.some((request) => request.path.includes(HOLIDAYS))).toBe(false);
  });

  it('creates, lists, searches, reads, changes and deletes events as the person, in their time zone', async () => {
    await connect({ calendars: ['primary', WORK] });
    const made = done(await run('outlook-calendar/create_event', { title: 'Dentist', start: '2026-11-09T09:00:00-05:00', location: 'Main St', description: 'Bring the form', attendees: ['sam@example.com'] }));
    expect(made).toMatchObject({ title: 'Dentist', calendar: 'primary', allDay: false, start: '2026-11-09T09:00:00-05:00', end: '2026-11-09T10:00:00-05:00', attendees: [{ email: 'sam@example.com', response: 'none' }], location: 'Main St', description: 'Bring the form', organizer: FAKE_OWNER.address, myResponse: 'organizer', status: 'confirmed' });
    // Graph was given the wall clock in the person's zone, not an offset
    expect(graph.events[0]).toMatchObject({ calendar: MAIN, start: { dateTime: '2026-11-09T09:00:00', timeZone: NEW_YORK }, end: { dateTime: '2026-11-09T10:00:00', timeZone: NEW_YORK }, isAllDay: false });
    expect(graph.requests.at(-1)?.prefer).toBe(`outlook.timezone="${NEW_YORK}", outlook.body-content-type="text"`);
    done(await run('outlook-calendar/create_event', { title: 'Offsite', start: '2026-11-10', calendar: WORK }));
    expect(graph.events[1]).toMatchObject({ calendar: WORK, isAllDay: true, start: { dateTime: '2026-11-10T00:00:00' }, end: { dateTime: '2026-11-11T00:00:00' } });

    const listed = await list({});
    expect(listed).toMatchObject({ events: [{ title: 'Dentist' }, { title: 'Offsite', allDay: true, start: '2026-11-10', end: '2026-11-11' }], more: false });
    expect(await list({ limit: 1 })).toMatchObject({ events: [{ title: 'Dentist' }], more: true });
    // the same event read from Tokyo comes back in Tokyo's time
    expect((await list({}, 'Asia/Tokyo')).events[0]).toMatchObject({ start: '2026-11-09T23:00:00+09:00' });
    expect(done(await run('outlook-calendar/search_events', { query: 'dentist' }))).toMatchObject({ events: [{ title: 'Dentist' }] });
    expect(done(await run('outlook-calendar/search_events', { query: 'sam@example.com form' }))).toMatchObject({ events: [{ title: 'Dentist' }] });
    expect(done(await run('outlook-calendar/search_events', { query: 'dentist offsite' }))).toEqual({ events: [], more: false });

    const { id } = z.object({ id: z.string() }).parse(made);
    expect(done(await run('outlook-calendar/update_event', { id, title: 'Dentist (moved)', start: '2026-11-09T10:00:00-05:00', end: '2026-11-09T11:00:00-05:00' }))).toMatchObject({ title: 'Dentist (moved)', start: '2026-11-09T10:00:00-05:00', location: 'Main St' });
    expect(done(await run('outlook-calendar/get_event', { id }))).toMatchObject({ title: 'Dentist (moved)', end: '2026-11-09T11:00:00-05:00' });
    expect(done(await run('outlook-calendar/delete_event', { id }))).toEqual({ deleted: true, title: 'Dentist (moved)', told: ['sam@example.com'] });
    expect(await run('outlook-calendar/get_event', { id })).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'not-found' } });
  });

  it('reads a date as the whole day in the person\'s zone', async () => {
    await connect();
    graph.add(MAIN, { subject: 'Late call', start: { dateTime: '2026-11-10T23:30:00', timeZone: NEW_YORK }, end: { dateTime: '2026-11-11T00:15:00', timeZone: NEW_YORK } });
    // 23:30 in New York is the next day in UTC; it is still on the 10th for the person
    expect((await list({ from: '2026-11-10', to: '2026-11-11' })).events.map((event) => event.title)).toEqual(['Late call']);
    expect(views().at(-1)?.query).toMatchObject({ startDateTime: '2026-11-10T05:00:00.000Z', endDateTime: '2026-11-11T05:00:00.000Z' });
  });

  it('follows @odata.nextLink pages up to the limit, and searches page after page', async () => {
    await connect();
    graph.maxPageSize = 3;
    for (let day = 1; day <= 8; day += 1) {
      graph.add(MAIN, { subject: day === 7 ? 'Quarterly review' : `Focus ${day}`, start: { dateTime: `2026-11-${String(day + 8).padStart(2, '0')}T15:00:00`, timeZone: 'UTC' }, end: { dateTime: `2026-11-${String(day + 8).padStart(2, '0')}T16:00:00`, timeZone: 'UTC' } });
    }
    const all = await list({ to: '2026-11-30' });
    expect(all.events).toHaveLength(8);
    expect(all.more).toBe(false);
    expect(views().map((request) => request.query['$skip'] ?? '0')).toEqual(['0', '3', '6']);
    // every page carries the zone, not only the first
    expect(views().every((request) => request.prefer?.includes(NEW_YORK) === true)).toBe(true);

    graph.requests.length = 0;
    expect(await list({ to: '2026-11-30', limit: 4 })).toMatchObject({ more: true });
    expect((await list({ to: '2026-11-30', limit: 4 })).events).toHaveLength(4);

    graph.requests.length = 0;
    expect(done(await run('outlook-calendar/search_events', { query: 'quarterly' }))).toMatchObject({ events: [{ title: 'Quarterly review' }], more: false });
    expect(views()).toHaveLength(3);
  });

  it('lists each occurrence of a repeating event, and changes or deletes one occurrence or the whole series', async () => {
    await connect();
    // every Monday at 9:00 in New York, from before the clocks change (November 1) to after
    const series = graph.add(MAIN, {
      subject: 'Standup', start: { dateTime: '2026-10-26T09:00:00', timeZone: NEW_YORK }, end: { dateTime: '2026-10-26T09:15:00', timeZone: NEW_YORK },
      recurrence: { pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday'] }, range: { type: 'endDate', startDate: '2026-10-26', endDate: '2026-11-30' } },
    });
    const utc = await list({ from: '2026-10-25T00:00:00Z', to: '2026-11-17T00:00:00Z' }, 'UTC');
    // the same 9:00 wall clock is 13:00 UTC before the change and 14:00 after
    expect(utc.events.map((event) => event.start)).toEqual(['2026-10-26T13:00:00Z', '2026-11-02T14:00:00Z', '2026-11-09T14:00:00Z', '2026-11-16T14:00:00Z']);
    expect(new Set(utc.events.map((event) => event.seriesId))).toEqual(new Set([series]));
    expect(new Set(utc.events.map((event) => event.id)).size).toBe(4);

    const local = await list({ from: '2026-11-01', to: '2026-11-17' });
    expect(local.events.map((event) => event.start)).toEqual(['2026-11-02T09:00:00-05:00', '2026-11-09T09:00:00-05:00', '2026-11-16T09:00:00-05:00']);
    const [first, second, third] = local.events;
    if (first === undefined || second === undefined || third === undefined) { throw new Error('three occurrences'); }

    // one occurrence moved and renamed; the others stay
    expect(done(await run('outlook-calendar/update_event', { id: first.id, title: 'Standup (late)', start: '2026-11-02T10:00:00-05:00', end: '2026-11-02T10:15:00-05:00' }))).toMatchObject({ title: 'Standup (late)', seriesId: series });
    done(await run('outlook-calendar/delete_event', { id: second.id }));
    expect((await list({ from: '2026-11-01', to: '2026-11-17' })).events.map((event) => [event.title, event.start])).toEqual([
      ['Standup (late)', '2026-11-02T10:00:00-05:00'], ['Standup', '2026-11-16T09:00:00-05:00'],
    ]);
    expect(await run('outlook-calendar/get_event', { id: second.id })).toMatchObject({ status: 'failed', error: { code: 'not-found' } });
    // the series itself, by its id
    expect(done(await run('outlook-calendar/get_event', { id: series }))).toMatchObject({ title: 'Standup', seriesId: series, start: '2026-10-26T09:00:00-04:00' });
    done(await run('outlook-calendar/update_event', { id: series, location: 'Room 4' }));
    expect((await list({ from: '2026-11-15', to: '2026-11-17' })).events[0]).toMatchObject({ title: 'Standup' });
    expect(done(await run('outlook-calendar/get_event', { id: third.id }))).toMatchObject({ location: 'Room 4' });
    expect(done(await run('outlook-calendar/delete_event', { id: series }))).toEqual({ deleted: true, title: 'Standup', told: [] });
    expect((await list({ from: '2026-10-01', to: '2026-12-31' })).events).toEqual([]);
  });

  it('keeps all-day events whole days in every zone, and refuses mixed or backwards times', async () => {
    await connect();
    graph.add(MAIN, { subject: 'Holiday', isAllDay: true, start: { dateTime: '2026-11-26T00:00:00', timeZone: 'UTC' }, end: { dateTime: '2026-11-28T00:00:00', timeZone: 'UTC' } });
    for (const zone of [NEW_YORK, 'Asia/Tokyo', 'UTC']) {
      expect((await list({ from: '2026-11-26', to: '2026-11-27' }, zone)).events).toMatchObject([{ title: 'Holiday', allDay: true, start: '2026-11-26', end: '2026-11-28' }]);
    }
    const made = done(await run('outlook-calendar/create_event', { title: 'Trip', start: '2026-12-01', end: '2026-12-04' }));
    expect(made).toMatchObject({ allDay: true, start: '2026-12-01', end: '2026-12-04' });
    expect(await run('outlook-calendar/create_event', { title: 'x', start: 'tomorrow' })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'start' }] } });
    expect(await run('outlook-calendar/create_event', { title: 'x', start: '2026-11-09', end: '2026-11-09T10:00:00Z' })).toMatchObject({ status: 'invalid-input' });
    expect(await run('outlook-calendar/create_event', { title: 'x', start: '2026-11-09T10:00:00Z', end: '2026-11-09T09:00:00Z' })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'end' }] } });
    expect(await run('outlook-calendar/list_events', { from: 'soon' })).toMatchObject({ status: 'invalid-input' });
  });

  it('waits out throttling as Retry-After asks, and says it is busy when that is too long or keeps happening', async () => {
    await connect();
    graph.throttle(2, 3);
    expect(done(await run('outlook-calendar/list_events', {}))).toMatchObject({ events: [] });
    expect(waits).toEqual([3_000, 3_000]);

    graph.throttle(5, 1);
    expect(await run('outlook-calendar/list_events', {})).toMatchObject({ status: 'failed', error: { class: 'retry', code: 'busy' } });

    waits.length = 0;
    graph.throttle(1, 120);
    const outcome = await run('outlook-calendar/list_events', {});
    expect(outcome).toMatchObject({ status: 'failed', error: { code: 'busy' } });
    expect(JSON.stringify(outcome)).toContain('120 seconds');
    expect(waits).toEqual([]);
  });

  it('refreshes a refused token once and hands the newest one to the hub; reports a connection Microsoft gave up on', async () => {
    const connected = await connect();
    const credentials = z.object({ accessToken: z.string(), refreshToken: z.string() }).parse(connected.credentials);
    graph.expire(credentials.accessToken);
    expect(await run('outlook-calendar/list_events', {})).toMatchObject({ status: 'done' });
    expect(hub.connectionUpdates).toHaveLength(1);
    // Microsoft sends a new refresh token with every refresh; the hub keeps it
    const updated = z.object({ credentials: z.object({ refreshToken: z.string() }) }).parse(hub.connectionUpdates[0]?.update);
    expect(updated.credentials.refreshToken).not.toBe(credentials.refreshToken);
    expect(graph.refreshTokens.has(updated.credentials.refreshToken)).toBe(true);

    graph.refreshTokens.clear();
    graph.live.clear();
    expect(await run('outlook-calendar/list_events', {})).toMatchObject({ status: 'failed', error: { class: 'fatal', code: 'reconnect' } });
    expect(JSON.stringify(hub.connectionUpdates.at(-1)?.update)).toContain('connect your Outlook calendar again');
  });

  it('says what went wrong connecting; disconnecting needs nothing from Microsoft', async () => {
    const id = mintId('connection');
    let client: typeof CONFIG = CONFIG;
    const connector = new CalendarConnector(api, () => NOW);
    const ask = (params: Record<string, string>) => connector.finish(client, { connection: id, owner: TEST_USER.id, redirect: REDIRECT, answer: { params } });
    expect(await ask({ error: 'access_denied', error_description: 'AADSTS65004: User declined to consent.' })).toEqual({ problem: 'You didn\'t allow access to your Outlook calendar.' });
    expect(JSON.stringify(await ask({ error: 'consent_required' }))).toContain('admin');
    expect(await ask({ error: 'server_error', error_description: 'Something broke.\r\nTrace ID: 1' })).toEqual({ problem: 'Microsoft said: server_error (Something broke.).' });
    expect(await ask({})).toHaveProperty('problem');
    expect(JSON.stringify(await ask({ code: 'bad' }))).toContain('AADSTS70008');
    graph.grantRefresh = false;
    expect(JSON.stringify(await ask({ code: 'good-code' }))).toContain('offline_access');
    graph.grantRefresh = true;
    expect(await connector.finish(CONFIG, { connection: id, owner: TEST_USER.id, redirect: REDIRECT, answer: { form: {} } })).toHaveProperty('problem');
    client = { ...CONFIG, clientSecret: 'wrong' };
    expect(JSON.stringify(await ask({ code: 'good-code' }))).toContain('client id or secret');
  });

  it('signs in through the hub: the account and its calendars from the fresh token, runs use it and never refresh it', async () => {
    expect(hub.manifests[0]?.connect?.how).toMatchObject({ flow: 'provider', provider: 'microsoft' });
    const tokens = await api.exchange(CONFIG, 'good-code', REDIRECT);
    const token = { token: tokens.access_token, provider: 'microsoft' as const, expiresAt: NOW + 3_600_000 };
    const id = mintId('connection');
    const account = await hub.connectAccount({ connection: id, owner: TEST_USER.id, token });
    expect(account).toMatchObject({ label: FAKE_OWNER.address, detail: FAKE_OWNER.name, choices: { calendars: [{ value: 'primary' }, { value: WORK }, { value: HOLIDAYS }] } });
    connection = { id, owner: TEST_USER.id, credentials: token, settings: {} };
    expect(await run('outlook-calendar/list_events', {})).toMatchObject({ status: 'done' });
    // a token for another provider is no Microsoft token
    connection = { ...connection, credentials: { token: 'x', provider: 'google' } };
    expect(await run('outlook-calendar/list_events', {})).toMatchObject({ status: 'failed', error: { code: 'reconnect' } });
    expect(hub.connectionUpdates).toHaveLength(0);
  });
});

describe('outlook time helpers', () => {
  it('reads the fns\' times as Graph takes them', () => {
    expect(timeOf('2026-11-08', NEW_YORK)).toEqual({ date: '2026-11-08' });
    // an offset is turned into the person's wall clock
    expect(timeOf('2026-11-08T14:00:00Z', NEW_YORK)).toEqual({ dateTime: '2026-11-08T09:00:00', timeZone: NEW_YORK });
    expect(timeOf('2026-11-08T09:00', NEW_YORK)).toEqual({ dateTime: '2026-11-08T09:00:00', timeZone: NEW_YORK });
    expect(timeOf('nope', 'UTC')).toBeUndefined();
    expect(endAfter({ date: '2026-12-31' })).toEqual({ date: '2027-01-01' });
    // an hour after 1:30 on the night the clocks go back is 1:30 again
    expect(endAfter({ dateTime: '2026-11-01T01:30:00', timeZone: NEW_YORK })).toEqual({ dateTime: '2026-11-01T01:30:00', timeZone: NEW_YORK });
    expect(endAfter({ dateTime: '2026-11-08T23:30:00', timeZone: NEW_YORK })).toEqual({ dateTime: '2026-11-09T00:30:00', timeZone: NEW_YORK });
    expect(instantIn('2026-11-08', NEW_YORK)).toBe(Date.parse('2026-11-08T05:00:00Z'));
    expect(instantIn('2026-07-08', NEW_YORK)).toBe(Date.parse('2026-07-08T04:00:00Z'));
  });

  it('turns Graph\'s wall clocks into ISO times with offsets, and its events into Events', () => {
    expect(isoOf({ dateTime: '2026-11-09T09:00:00.0000000', timeZone: NEW_YORK }, 'UTC')).toBe('2026-11-09T09:00:00-05:00');
    expect(isoOf({ dateTime: '2026-11-09T14:00:00.0000000', timeZone: 'UTC' }, NEW_YORK)).toBe('2026-11-09T14:00:00Z');
    // a Windows zone name the runtime doesn't know is read in the zone that was asked for
    expect(isoOf({ dateTime: '2026-11-09T09:00:00.0000000', timeZone: 'Eastern Standard Time' }, NEW_YORK)).toBe('2026-11-09T09:00:00-05:00');
    expect(isoOf({ dateTime: '2026-11-09T09:00:00.0000000', timeZone: 'Asia/Kolkata' }, 'UTC')).toBe('2026-11-09T09:00:00+05:30');
    expect(eventOf({ id: 'e', isAllDay: true, start: { dateTime: '2026-11-08T00:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-11-09T00:00:00.0000000', timeZone: 'UTC' }, subject: null, location: { displayName: '' }, body: { contentType: 'html', content: '<p>x</p>' }, bodyPreview: 'x' }, 'primary', 'UTC'))
      .toEqual({ id: 'e', calendar: 'primary', title: '(no title)', start: '2026-11-08', end: '2026-11-09', allDay: true, attendees: [], description: 'x', status: 'confirmed' });
    expect(eventOf({ id: 'm', isOrganizer: false, responseStatus: { response: 'tentativelyAccepted' }, organizer: { emailAddress: { address: 'sam@example.com' } }, attendees: [{ emailAddress: { address: 'sam@example.com' }, status: { response: 'none' } }, { emailAddress: { address: 'room@example.com' }, type: 'resource' }], onlineMeeting: { joinUrl: 'https://teams.example/j' }, onlineMeetingProvider: 'teamsForBusiness', isReminderOn: true, reminderMinutesBeforeStart: 15 }, 'primary', 'UTC'))
      .toMatchObject({ myResponse: 'maybe', attendees: [{ email: 'sam@example.com', response: 'organizer' }], conference: { link: 'https://teams.example/j', provider: 'Microsoft Teams' }, reminders: [{ minutes: 15 }] });
    expect(eventOf({ id: 'o', type: 'occurrence', seriesMasterId: 'm', isCancelled: true }, 'primary', 'UTC')).toMatchObject({ seriesId: 'm', status: 'cancelled' });
    expect(matches('ADA review')({ id: 'e', subject: 'Design review', attendees: [{ emailAddress: { name: 'Ada', address: 'ada@example.com' } }] })).toBe(true);
    expect(matches('ada standup')({ id: 'e', subject: 'Design review', attendees: [{ emailAddress: { address: 'ada@example.com' } }] })).toBe(false);
  });
});

describe('FetchGraphApi', () => {
  function api(answer: (url: string, init: RequestInit) => Response) {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, init: init ?? {} });
      return Promise.resolve(answer(url, init ?? {}));
    };
    return { graph: new FetchGraphApi({ fetch: fetchFn, endpoints: FAKE_ENDPOINTS, timeout: 1_000, retry: { retries: 0, maxWait: 0 } }), seen };
  }
  const client = { clientId: 'id', clientSecret: 'secret', tenant: 'organizations' };

  it('signs in through the tenant asked for, and trades a code with the client and scopes', async () => {
    const { graph, seen } = api(() => Response.json({ access_token: 'a', expires_in: 60, refresh_token: 'r' }));
    const url = new URL(graph.authUrl(client, REDIRECT, 'st'));
    expect(url.pathname).toBe('/organizations/oauth2/v2.0/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: 'id', redirect_uri: REDIRECT, state: 'st', response_type: 'code', prompt: 'select_account' });
    expect(await graph.exchange(client, 'c', REDIRECT)).toMatchObject({ access_token: 'a', refresh_token: 'r' });
    expect(seen[0]?.url).toBe(`${FAKE_ENDPOINTS.login}/organizations/oauth2/v2.0/token`);
    const form = new URLSearchParams(typeof seen[0]?.init.body === 'string' ? seen[0].init.body : '');
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: 'authorization_code', code: 'c', client_secret: 'secret', scope: 'offline_access https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/Calendars.Read.Shared' });
  });

  it('sends the bearer token and the zone, encodes ids, and reads the main calendar as /me/calendar', async () => {
    const { graph, seen } = api(() => Response.json({ id: 'A/B=', subject: 'A' }));
    await graph.event('tok', 'primary', 'A/B=', NEW_YORK);
    await graph.event('tok', 'AAMk/x', 'A/B=', NEW_YORK);
    expect(seen[0]?.url).toContain('/me/calendar/events/A%2FB%3D?');
    expect(seen[1]?.url).toContain('/me/calendars/AAMk%2Fx/events/A%2FB%3D?');
    const headers = new Headers(seen[0]?.init.headers);
    expect(headers.get('authorization')).toBe('Bearer tok');
    expect(headers.get('prefer')).toContain(`outlook.timezone="${NEW_YORK}"`);
  });

  it('turns statuses into problems, a refused refresh into expired, and never follows a next page off Graph', async () => {
    const statuses = [401, 403, 404, 429, 500, 400];
    const codes: string[] = [];
    for (const status of statuses) {
      const { graph } = api(() => Response.json({ error: { code: 'X', message: 'nope' } }, { status }));
      try { await graph.calendars('t'); } catch (error) { if (error instanceof GraphProblem) { codes.push(error.code); } }
    }
    expect(codes).toEqual(['unauthorized', 'forbidden', 'not-found', 'busy', 'busy', 'invalid']);
    const refused = api(() => Response.json({ error: 'invalid_grant', error_description: 'AADSTS70008: expired.' }, { status: 400 }));
    await expect(refused.graph.refresh(client, 'r')).rejects.toMatchObject({ code: 'expired' });
    const garbled = api(() => new Response('<html>', { status: 200 }));
    await expect(garbled.graph.calendars('t')).rejects.toMatchObject({ code: 'garbled' });
    const elsewhere = api(() => Response.json({ value: [], '@odata.nextLink': 'https://evil.example/v1.0/me/calendars?$skip=10' }));
    await expect(elsewhere.graph.calendars('t')).rejects.toMatchObject({ code: 'garbled' });
    const empty = api(() => new Response(null, { status: 204 }));
    await expect(empty.graph.remove('t', 'primary', 'e')).resolves.toBeUndefined();
  });
});
