/**
 * The calendar kit's fns in outlook-calendar, with the real `FetchGraphApi` against the fake Graph: calendars,
 * searching by guest, organizer and calendar, repeating events (made with an RRULE; changed or deleted for this
 * occurrence, the series, or this and following), Outlook always telling the guests of the person's meetings,
 * cancelling with a message, guests added and taken off, answering invitations, free time, other people's free/busy
 * (`getSchedule`) and meeting times (`findMeetingTimes`), and each change's approval card saying who Outlook will tell.
 */
import { readFileSync } from 'node:fs';
import { QualifiedName, SystemPackageManifest, mintId, type Json, type OutcomeWire, type PreviewAnswer, type RunConnection } from '@fnloom/core';
import { serve, type RunningSystem } from '@fnloom/sdk/server';
import { FakeHub, TEST_USER, openMemoryStore } from '@fnloom/sdk/server/testing';
import { syncMigrations } from '@fnloom/sdk/server/sync';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CALENDAR_BASE_SCOPES, CALENDAR_SCOPES, OUTLOOK_CONNECT, outlookCalendar } from '../shared/index.ts';
import { outlookEnv } from './env.ts';
import { FAKE_CLIENT, FAKE_ENDPOINTS, FAKE_OWNER, FakeGraph, MAIN, WORK } from './fake.ts';
import { FetchGraphApi, GRAPH_SCOPES } from './graph.ts';
import { createOutlookImpl } from './impl.ts';
import { isoIn } from './zones.ts';

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));
const NOW = Date.parse('2026-11-09T12:00:00Z');
const UTC = 'UTC';
const utc = (wall: string) => ({ dateTime: wall, timeZone: UTC });

/** Asymmetric matchers, typed as plain values. */
const containing = (text: string): unknown => expect.stringContaining(text);
const anyText: unknown = expect.any(String);

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

const Listed = z.object({ events: z.array(z.object({ id: z.string(), title: z.string(), start: z.string(), seriesId: z.string().optional(), location: z.string().optional() })), more: z.boolean() });
const Card = z.object({ preview: z.object({ title: z.string(), parts: z.array(z.object({ type: z.literal('text'), text: z.string() })), irreversible: z.boolean() }) });
const cardText = (answer: PreviewAnswer): string => Card.parse(answer).preview.parts.map((part) => part.text).join('\n');
const Id = z.object({ id: z.string() });

describe('outlook-calendar fns', () => {
  let running: RunningSystem<'outlook-calendar'> | undefined;
  let hub: FakeHub;
  let graph: FakeGraph;
  let connection: RunConnection;

  const run = (fn: string, args: Json) => hub.run(QualifiedName.parse(`outlook-calendar/${fn}`), args, { connection, run: hub.runInfo(QualifiedName.parse(`outlook-calendar/${fn}`), { time: { now: NOW, timeZone: UTC, local: isoIn(NOW, UTC) } }) });
  const list = async (args: Json) => Listed.parse(done(await run('list_events', args)));
  const card = (fn: string, args: Json) => hub.preview({ run: mintId('run'), fn, args, user: { ...TEST_USER, timeZone: UTC }, connection });
  /** The Graph requests of a method and path ending. */
  const requests = (method: string, ending: string) => graph.requests.filter((request) => request.method === method && request.path.endsWith(ending));

  beforeEach(async () => {
    graph = new FakeGraph();
    const api = new FetchGraphApi({ fetch: graph.fetch, endpoints: FAKE_ENDPOINTS, timeout: 5_000, sleep: () => Promise.resolve() });
    const impl = createOutlookImpl({ settings: outlookEnv.parse(), api, now: () => NOW });
    hub = new FakeHub({ config: FAKE_CLIENT });
    running = await serve(outlookCalendar, impl, { hub: 'ws://hub.test/link', state: 'unused', version: packageManifest.version, store: { migrations: syncMigrations } }, hub.host({ storeConnect: () => openMemoryStore() }));
    await running.ready();
    const tokens = await api.exchange(FAKE_CLIENT, 'good-code', 'https://hub.example/cb');
    connection = { id: mintId('connection'), owner: TEST_USER.id, credentials: { token: tokens.access_token, provider: 'microsoft', expiresAt: NOW + 3_600_000 }, settings: {} };
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('signs in with the calendar and shared-calendar permissions', () => {
    expect(CALENDAR_SCOPES).toEqual(['Calendars.ReadWrite', 'Calendars.Read.Shared']);
    const how = z.object({ scopes: z.array(z.string()), fnloomScopes: z.array(z.string()).optional() }).parse(OUTLOOK_CONNECT.how);
    expect(how.fnloomScopes ?? how.scopes).toEqual([...CALENDAR_BASE_SCOPES]);
    if (how.fnloomScopes !== undefined) { expect(how.scopes).toEqual([...CALENDAR_SCOPES]); }
    expect(GRAPH_SCOPES).toEqual(['offline_access', 'https://graph.microsoft.com/Calendars.ReadWrite', 'https://graph.microsoft.com/Calendars.Read.Shared']);
  });

  it('still offers the sign-in through fnloom.com with the permissions fnloom Connect allows today', () => {
    // fnloom.com's Microsoft list (fnloom-site server/src/connect/providers.ts, 2026-12-10)
    const today = new Set(['openid', 'email', 'profile', 'offline_access', 'User.Read', 'Files.Read.All', 'Sites.Read.All', 'Calendars.ReadWrite', 'Calendars.Read']);
    const how = z.object({ scopes: z.array(z.string()), fnloomScopes: z.array(z.string()).optional() }).parse(hub.manifests[0]?.connect?.how);
    expect((how.fnloomScopes ?? how.scopes).filter((scope) => !today.has(scope))).toEqual([]);
  });

  it('refuses meeting times for an account without the shared-calendars permission, saying to sign in again; free/busy still works', async () => {
    graph.people.set('ada@example.com', []);
    connection = { ...connection, account: { id: connection.id, label: FAKE_OWNER.address, isDefault: true, status: 'connected', via: 'connect', scopes: ['https://graph.microsoft.com/Calendars.ReadWrite'] } };
    expect(await run('suggest_meeting_times', { attendees: ['ada@example.com'] })).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'needs-permission', message: containing('Sign in again on the Outlook Calendar page to allow free/busy') } });
    expect(requests('POST', '/me/findMeetingTimes')).toHaveLength(0);
    expect(done(await run('availability', { people: ['ada@example.com'] }))).toMatchObject({ people: [{ email: 'ada@example.com', busy: [] }] });
  });

  it('lists the person\'s calendars, marking the ones the chat reads', async () => {
    connection = { ...connection, settings: { calendars: [WORK] } };
    expect(done(await run('list_calendars', {}))).toEqual({ calendars: [
      { id: 'primary', name: 'Calendar', primary: true, canEdit: true, used: false, color: '#e74856' },
      { id: WORK, name: 'Work', primary: false, canEdit: true, used: true },
      { id: anyText, name: 'United States holidays', primary: false, canEdit: false, used: false },
    ] });
  });

  it('searches by guest, organizer and calendar, and gives guests\' answers and the person\'s', async () => {
    graph.add(MAIN, { subject: 'Roadmap', start: utc('2026-11-10T15:00:00'), end: utc('2026-11-10T16:00:00'), organizer: { address: 'sam@example.com', name: 'Sam' }, attendees: ['sam@example.com', FAKE_OWNER.address, 'ada@example.com'], answer: 'tentativelyAccepted' });
    graph.add(WORK, { subject: 'Retro', start: utc('2026-11-11T15:00:00'), end: utc('2026-11-11T16:00:00') });
    connection = { ...connection, settings: { calendars: ['primary', WORK] } };
    expect(done(await run('search_events', { attendee: 'ada' }))).toMatchObject({ events: [{
      title: 'Roadmap', myResponse: 'maybe',
      attendees: [{ email: 'sam@example.com', response: 'organizer' }, { email: FAKE_OWNER.address, response: 'maybe' }, { email: 'ada@example.com', response: 'none' }],
    }] });
    expect(done(await run('search_events', { organizer: 'Sam' }))).toMatchObject({ events: [{ title: 'Roadmap' }] });
    expect(done(await run('search_events', { query: 'roadmap', organizer: 'nobody' }))).toEqual({ events: [], more: false });
    expect(done(await run('search_events', { calendar: WORK }))).toMatchObject({ events: [{ title: 'Retro', myResponse: 'organizer' }] });
    expect(await run('search_events', {})).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'query' }] } });
  });

  it('makes a repeating event, and changes this occurrence, the whole series, or this and following', async () => {
    const made = done(await run('create_event', { title: 'Standup', start: '2026-11-09T09:00:00Z', end: '2026-11-09T09:15:00Z', recurrence: 'RRULE:FREQ=DAILY;COUNT=5' }));
    expect(made).toMatchObject({ title: 'Standup', recurrence: 'RRULE:FREQ=DAILY;COUNT=5' });
    expect(graph.events[0]?.recurrence).toMatchObject({ pattern: { type: 'daily', interval: 1 }, range: { type: 'numbered', startDate: '2026-11-09', numberOfOccurrences: 5 } });
    const series = Id.parse(made).id;
    const all = await list({ from: '2026-11-09', to: '2026-11-20' });
    expect(all.events.map((event) => event.start)).toEqual(['2026-11-09T09:00:00Z', '2026-11-10T09:00:00Z', '2026-11-11T09:00:00Z', '2026-11-12T09:00:00Z', '2026-11-13T09:00:00Z']);
    const [, second, third, fourth] = all.events;
    if (second === undefined || third === undefined || fourth === undefined) { throw new Error('occurrences'); }

    done(await run('update_event', { id: second.id, location: 'Room 1' }));
    expect((await list({ from: '2026-11-09', to: '2026-11-20' })).events.map((event) => event.location)).toEqual([undefined, 'Room 1', undefined, undefined, undefined]);

    // the whole series, moved an hour later from one occurrence
    done(await run('update_event', { id: third.id, start: '2026-11-11T10:00:00Z', end: '2026-11-11T10:15:00Z', scope: 'series' }));
    expect(requests('PATCH', `/events/${encodeURIComponent(series)}`)).toHaveLength(1);
    expect((await list({ from: '2026-11-09', to: '2026-11-20' })).events.map((event) => event.start.slice(11, 16))).toEqual(['10:00', '10:00', '10:00', '10:00', '10:00']);

    // this and following: the series ends the day before the 12th; a new series with the two left starts there
    const split = done(await run('update_event', { id: fourth.id, title: 'Standup (new)', scope: 'following' }));
    expect(split).toMatchObject({ title: 'Standup (new)', recurrence: 'RRULE:FREQ=DAILY;COUNT=2' });
    expect(graph.events.find((event) => event.id === series)?.recurrence?.range).toMatchObject({ type: 'endDate', endDate: '2026-11-11' });
    expect((await list({ from: '2026-11-09', to: '2026-11-20' })).events.map((event) => event.title)).toEqual(['Standup', 'Standup', 'Standup', 'Standup (new)', 'Standup (new)']);
    expect(await run('create_event', { title: 'x', start: '2026-11-09', recurrence: 'FREQ=MONTHLY;BYDAY=MO,TU' })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'recurrence' }] } });
  });

  it('splits "this and following" on the series\' own days, for a person in another zone', async () => {
    const inZone = (zone: string) => async (fn: string, args: Json) => done(await hub.run(QualifiedName.parse(`outlook-calendar/${fn}`), args, {
      connection, run: hub.runInfo(QualifiedName.parse(`outlook-calendar/${fn}`), { user: { ...TEST_USER, timeZone: zone }, time: { now: NOW, timeZone: zone, local: isoIn(NOW, zone) } }),
    }));
    const ny = inZone('America/New_York');
    const tokyo = inZone('Asia/Tokyo');
    // 18:00 daily in New York for five days from Monday 9 November: 08:00 the next morning in Tokyo
    const series = Id.parse(await ny('create_event', { title: 'Evening', start: '2026-11-09T18:00:00-05:00', end: '2026-11-09T18:30:00-05:00', recurrence: 'RRULE:FREQ=DAILY;COUNT=5' })).id;
    const seen = Listed.parse(await tokyo('list_events', { from: '2026-11-09', to: '2026-11-20' })).events;
    expect(seen.map((event) => event.start)).toEqual(['2026-11-10T08:00:00+09:00', '2026-11-11T08:00:00+09:00', '2026-11-12T08:00:00+09:00', '2026-11-13T08:00:00+09:00', '2026-11-14T08:00:00+09:00']);
    const fourth = seen[3];
    if (fourth === undefined) { throw new Error('occurrences'); }
    // the 12th in New York (the 13th in Tokyo): the old series ends on New York's 11th, not Tokyo's 12th (which repeated one)
    expect(await tokyo('update_event', { id: fourth.id, title: 'Evening (new)', scope: 'following' })).toMatchObject({ recurrence: 'RRULE:FREQ=DAILY;COUNT=2' });
    expect(graph.events.find((event) => event.id === series)?.recurrence?.range).toMatchObject({ type: 'endDate', endDate: '2026-11-11', recurrenceTimeZone: 'America/New_York' });
    const next = graph.events.find((event) => event.subject === 'Evening (new)');
    expect(next?.recurrence?.range).toMatchObject({ startDate: '2026-11-12', recurrenceTimeZone: 'America/New_York' });
    expect(next?.start).toMatchObject({ dateTime: '2026-11-12T18:00:00', timeZone: 'America/New_York' });
    expect(Listed.parse(await tokyo('list_events', { from: '2026-11-09', to: '2026-11-20' })).events.map((event) => `${event.title} ${event.start}`)).toEqual([
      'Evening 2026-11-10T08:00:00+09:00', 'Evening 2026-11-11T08:00:00+09:00', 'Evening 2026-11-12T08:00:00+09:00', 'Evening (new) 2026-11-13T08:00:00+09:00', 'Evening (new) 2026-11-14T08:00:00+09:00',
    ]);
  });

  it('deletes this occurrence, this and following, or the whole series; refuses a quiet delete of a meeting with guests', async () => {
    const made = done(await run('create_event', { title: 'Sync', start: '2026-11-09T14:00:00Z', end: '2026-11-09T14:30:00Z', recurrence: 'RRULE:FREQ=WEEKLY;COUNT=6', attendees: ['ada@example.com'] }));
    const series = Id.parse(made).id;
    const weeks = (await list({ from: '2026-11-01', to: '2027-01-31' })).events;
    expect(weeks).toHaveLength(6);
    const [first, second, , fourth] = weeks;
    if (first === undefined || second === undefined || fourth === undefined) { throw new Error('weeks'); }
    // Outlook always tells the guests of the person's own meeting
    expect(await run('delete_event', { id: second.id, notify: false })).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'not-allowed', message: containing('always tells the guests') } });
    expect(await card('delete_event', { id: second.id, notify: false })).toEqual({ refused: containing('always tells the guests') });
    expect(done(await run('delete_event', { id: second.id }))).toEqual({ deleted: true, title: 'Sync', told: ['ada@example.com'] });
    done(await run('delete_event', { id: fourth.id, scope: 'following' }));
    expect((await list({ from: '2026-11-01', to: '2027-01-31' })).events.map((event) => event.start.slice(0, 10))).toEqual(['2026-11-09', '2026-11-23']);
    done(await run('delete_event', { id: first.id, scope: 'series' }));
    expect(requests('DELETE', `/events/${encodeURIComponent(series)}`)).toHaveLength(1);
    expect((await list({ from: '2026-11-01', to: '2027-01-31' })).events).toEqual([]);
  });

  it('cancels a meeting with a message to its guests, and only the organizer may', async () => {
    const made = Id.parse(done(await run('create_event', { title: 'Review', start: '2026-11-10T15:00:00Z', attendees: ['ada@example.com', 'sam@example.com'] })));
    expect(done(await run('cancel_event', { id: made.id, message: 'Sorry, I am ill.' }))).toEqual({ cancelled: true, title: 'Review', told: ['ada@example.com', 'sam@example.com'] });
    expect(graph.cancellations).toEqual([{ id: made.id, comment: 'Sorry, I am ill.' }]);
    const theirs = graph.add(MAIN, { subject: 'Their meeting', start: utc('2026-11-10T15:00:00'), end: utc('2026-11-10T16:00:00'), organizer: { address: 'sam@example.com' }, attendees: [FAKE_OWNER.address] });
    expect(await run('cancel_event', { id: theirs })).toMatchObject({ status: 'failed', error: { code: 'not-allowed' } });
  });

  it('invites and takes off guests, keeping the others', async () => {
    const event = graph.add(MAIN, { subject: 'Planning', start: utc('2026-11-10T15:00:00'), end: utc('2026-11-10T16:00:00'), attendees: ['ada@example.com'] });
    expect(done(await run('add_attendees', { id: event, attendees: ['sam@example.com', 'ADA@example.com'], optional: true }))).toMatchObject({
      attendees: [{ email: 'ada@example.com' }, { email: 'sam@example.com', optional: true }],
    });
    expect(done(await run('remove_attendees', { id: event, attendees: ['ada@example.com'] }))).toMatchObject({ attendees: [{ email: 'sam@example.com', optional: true }] });
    expect(await run('remove_attendees', { id: event, attendees: ['sam@example.com'], notify: false })).toMatchObject({ status: 'failed', error: { code: 'not-allowed' } });
  });

  it('answers an invitation with a comment, telling the organizer or not, for one occurrence or the series', async () => {
    const theirs = graph.add(MAIN, {
      subject: '1:1', start: utc('2026-11-10T15:00:00'), end: utc('2026-11-10T15:30:00'), organizer: { address: 'sam@example.com' }, attendees: [FAKE_OWNER.address],
      recurrence: { pattern: { type: 'weekly', interval: 1, daysOfWeek: ['tuesday'] }, range: { type: 'numbered', startDate: '2026-11-10', numberOfOccurrences: 3 } },
    });
    const [first] = (await list({ from: '2026-11-10', to: '2026-12-31' })).events;
    if (first === undefined) { throw new Error('first'); }
    expect(done(await run('respond_event', { id: first.id, response: 'decline', comment: 'Away' }))).toEqual({ response: 'declined', title: '1:1', told: ['sam@example.com'] });
    expect(done(await run('respond_event', { id: first.id, response: 'maybe', scope: 'series', notify: false }))).toEqual({ response: 'maybe', title: '1:1', told: [] });
    expect(graph.answers).toEqual([{ id: first.id, action: 'decline', comment: 'Away', sendResponse: true }, { id: theirs, action: 'tentativelyAccept', comment: undefined, sendResponse: false }]);
    expect(done(await run('get_event', { id: theirs }))).toMatchObject({ myResponse: 'maybe' });
  });

  it('finds free time in the working day, from the person\'s events', async () => {
    graph.add(MAIN, { subject: 'Busy', start: utc('2026-11-10T10:00:00'), end: utc('2026-11-10T11:30:00') });
    graph.add(MAIN, { subject: 'Declined', start: utc('2026-11-10T14:00:00'), end: utc('2026-11-10T15:00:00'), organizer: { address: 'sam@example.com' }, attendees: [FAKE_OWNER.address], answer: 'declined' });
    expect(done(await run('find_free_time', { from: '2026-11-10', to: '2026-11-11', minutes: 60 }))).toEqual({ slots: [
      { start: '2026-11-10T09:00:00Z', end: '2026-11-10T10:00:00Z', minutes: 60 },
      { start: '2026-11-10T11:30:00Z', end: '2026-11-10T17:00:00Z', minutes: 330 },
    ], more: false });
  });

  it('gives other people\'s free/busy, and meeting times when everyone is free first', async () => {
    graph.people.set('ada@example.com', [{ start: Date.parse('2026-11-10T09:00:00Z'), end: Date.parse('2026-11-10T10:00:00Z') }]);
    graph.add(MAIN, { subject: 'Mine', start: utc('2026-11-10T10:00:00'), end: utc('2026-11-10T11:00:00') });
    expect(done(await run('availability', { people: ['ada@example.com', 'zed@example.com'], from: '2026-11-10', to: '2026-11-11' }))).toEqual({ people: [
      { email: 'ada@example.com', busy: [{ start: '2026-11-10T09:00:00Z', end: '2026-11-10T10:00:00Z' }] },
      { email: 'zed@example.com', busy: [], problem: 'Outlook can\'t see this person\'s calendar (The specified user could not be found.).' },
    ] });
    const suggested = done(await run('suggest_meeting_times', { attendees: ['ada@example.com', 'zed@example.com'], minutes: 60, from: '2026-11-10T09:00:00Z', to: '2026-11-10T13:00:00Z', limit: 2 }));
    expect(suggested).toEqual({
      suggestions: [
        { start: '2026-11-10T11:00:00Z', end: '2026-11-10T12:00:00Z', free: ['you', 'ada@example.com'], busy: [] },
        { start: '2026-11-10T11:30:00Z', end: '2026-11-10T12:30:00Z', free: ['you', 'ada@example.com'], busy: [] },
      ],
      problems: [{ email: 'zed@example.com', problem: 'Outlook can\'t see this person\'s calendar.' }],
    });
    // the working day is sent as the time slots to look in
    expect(requests('POST', '/me/findMeetingTimes')).toHaveLength(1);
  });

  it('acts as the account a call names, lists the person\'s accounts, and says which account free/busy used', async () => {
    // every fn takes `account` and declares it, so the hub picks the account the call names (its email or the person's name for it)
    for (const decl of hub.manifests[0]?.fns ?? []) {
      expect(decl.connectAccount, decl.name).toEqual({ arg: 'account' });
      expect(JSON.stringify(decl.args), decl.name).toContain('"account"');
    }
    const work = { id: connection.id, label: 'tess@work.example', name: 'work', isDefault: false, status: 'connected' as const, via: 'own' as const, scopes: [...CALENDAR_SCOPES] };
    const home = { id: mintId('connection'), label: 'tess@example.com', isDefault: true, status: 'connected' as const, via: 'connect' as const };
    // the hub picked "work" (named by the call, by name or email): the run carries that account and lists both
    connection = { ...connection, account: work, accounts: [home, work] };
    expect(done(await run('list_accounts', { account: 'work' }))).toEqual({ accounts: [
      { id: home.id, email: 'tess@example.com', isDefault: true, connected: true, via: 'connect' },
      { id: work.id, email: 'tess@work.example', name: 'work', isDefault: false, connected: true, via: 'own', scopes: [...CALENDAR_SCOPES] },
    ] });
    expect(done(await run('availability', { people: ['ada@example.com'], from: '2026-11-10', to: '2026-11-11', account: 'tess@work.example' }))).toMatchObject({ account: 'work (tess@work.example)' });
    expect(done(await run('suggest_meeting_times', { attendees: ['ada@example.com'], from: '2026-11-10', to: '2026-11-11', account: 'WORK' }))).toMatchObject({ account: 'work (tess@work.example)' });
  });

  it('shows on each change\'s card what it does and who Outlook will tell', async () => {
    const made = Id.parse(done(await run('create_event', { title: 'Review', start: '2026-11-10T15:00:00Z', end: '2026-11-10T16:00:00Z', attendees: ['ada@example.com'] })));
    const deleting = await card('delete_event', { id: made.id });
    expect(Card.parse(deleting).preview).toMatchObject({ title: 'Delete "Review"', irreversible: true });
    expect(cardText(deleting)).toContain('**Who will be told:** ada@example.com (Outlook sends each a cancellation)');
    expect(cardText(await card('create_event', { title: 'Kickoff', start: '2026-11-12T15:00:00Z', attendees: ['sam@example.com'] }))).toContain('sam@example.com (Outlook sends each an invitation)');
    expect(await card('create_event', { title: 'Kickoff', start: '2026-11-12T15:00:00Z', attendees: ['sam@example.com'], notify: false })).toEqual({ refused: containing('always tells') });
    const theirs = graph.add(MAIN, { subject: '1:1', start: utc('2026-11-10T15:00:00'), end: utc('2026-11-10T15:30:00'), organizer: { address: 'sam@example.com' }, attendees: [FAKE_OWNER.address] });
    expect(cardText(await card('respond_event', { id: theirs, response: 'accept' }))).toContain('**Who will be told:** sam@example.com (the organizer gets your answer)');
    expect(cardText(await card('respond_event', { id: theirs, response: 'accept', notify: false }))).toContain('**Nobody will be told**: you chose not to tell the organizer');
    expect(cardText(await card('delete_event', { id: theirs }))).toContain('**Nobody will be told**: it only leaves your calendar');
  });
});
