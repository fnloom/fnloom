/**
 * The calendar kit's fns in google-calendar, over the SDK's link runtime and the fake Google: calendars, searching by
 * guest, organizer and calendar, repeating events (made with an RRULE; changed or deleted for this occurrence, the
 * series, or this and following), telling guests or not, cancelling with a message, guests added and taken off,
 * answering invitations, free time, other people's free/busy and meeting times, and each change's approval card
 * saying who Google will email; plus waiting out a busy Google, and the scopes it signs in with.
 */
import { readFileSync } from 'node:fs';
import { QualifiedName, SystemPackageManifest, mintId, type Json, type OutcomeWire, type PreviewAnswer, type RunConnection } from '@fnloom/core';
import { serve, type RunningSystem } from '@fnloom/sdk/server';
import { FakeHub, TEST_USER, openMemoryStore } from '@fnloom/sdk/server/testing';
import { syncMigrations } from '@fnloom/sdk/server/sync';
import { isoIn } from '@fnloom/calendar-kit/zones';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CALENDAR_BASE_SCOPES, CALENDAR_CONNECT, CALENDAR_EXTRA_SCOPES, CALENDAR_SCOPES, googleCalendar } from '../shared/index.ts';
import { calendarEnv } from './env.ts';
import { FAKE_ACCOUNT, FakeGoogleApi } from './fake.ts';
import { FetchGoogleApi, GOOGLE_SCOPES } from './google.ts';
import { createCalendarImpl } from './impl.ts';

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));
const NOW = Date.parse('2026-11-09T12:00:00Z');
const UTC = 'UTC';

/** Asymmetric matchers, typed as plain values. */
const containing = (text: string): unknown => expect.stringContaining(text);

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

const Listed = z.object({ events: z.array(z.object({ id: z.string(), title: z.string(), start: z.string(), seriesId: z.string().optional(), location: z.string().optional() })), more: z.boolean() });
const Card = z.object({ preview: z.object({ title: z.string(), parts: z.array(z.object({ type: z.literal('text'), text: z.string() })), irreversible: z.boolean() }) });

/** The card's words. */
function cardText(answer: PreviewAnswer): string {
  return Card.parse(answer).preview.parts.map((part) => part.text).join('\n');
}

describe('google-calendar fns', () => {
  let running: RunningSystem<'google-calendar'> | undefined;
  let hub: FakeHub;
  let google: FakeGoogleApi;
  let connection: RunConnection;

  const run = (fn: string, args: Json) => hub.run(QualifiedName.parse(`google-calendar/${fn}`), args, { connection, run: hub.runInfo(QualifiedName.parse(`google-calendar/${fn}`), { time: { now: NOW, timeZone: UTC, local: isoIn(NOW, UTC) } }) });
  const list = async (args: Json) => Listed.parse(done(await run('list_events', args)));
  /** The card the hub would show before a change, with the person's connection, as it asks for it. */
  const card = (fn: string, args: Json) => hub.preview({ run: mintId('run'), fn, args, user: { ...TEST_USER, timeZone: UTC }, connection });

  beforeEach(async () => {
    google = new FakeGoogleApi();
    const impl = createCalendarImpl({ settings: calendarEnv.parse(), api: google, now: () => NOW });
    hub = new FakeHub({ config: {} });
    running = await serve(googleCalendar, impl, { hub: 'ws://hub.test/link', state: 'unused', version: packageManifest.version, store: { migrations: syncMigrations } }, hub.host({ storeConnect: () => openMemoryStore() }));
    await running.ready();
    const tokens = await google.exchange({ clientId: 'c', clientSecret: 's' }, 'good-code');
    connection = { id: mintId('connection'), owner: TEST_USER.id, credentials: { token: tokens.access_token, provider: 'google', expiresAt: NOW + 3_600_000 }, settings: {} };
  });
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('signs in with the calendar list, events and free/busy scopes', () => {
    expect(CALENDAR_SCOPES).toEqual([
      'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/calendar.events.freebusy',
    ]);
    expect(CALENDAR_EXTRA_SCOPES).toEqual(['https://www.googleapis.com/auth/calendar.events.freebusy']);
    // the system's own (older) sign-in asks for everything
    expect(GOOGLE_SCOPES).toEqual(['openid', 'email', ...CALENDAR_SCOPES]);
    // the hub's sign-in: the extras go to the hub's own app only, when the hub knows a scope list per way (fnloomScopes)
    const how = z.object({ scopes: z.array(z.string()), fnloomScopes: z.array(z.string()).optional() }).parse(CALENDAR_CONNECT.how);
    expect(how.fnloomScopes ?? how.scopes).toEqual([...CALENDAR_BASE_SCOPES]);
    if (how.fnloomScopes !== undefined) { expect(how.scopes).toEqual([...CALENDAR_SCOPES]); }
  });

  it('still offers the sign-in through fnloom.com with the scopes fnloom Connect allows today', () => {
    // fnloom.com's Google list (fnloom-site server/src/connect/providers.ts, 2026-12-10); the hub offers the fnloom.com
    // way only when it lists every scope that way asks for (ProviderSignIns.fnloomWhyNot)
    const today = new Set(['openid', 'email', 'profile', 'https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly']);
    const how = z.object({ scopes: z.array(z.string()), fnloomScopes: z.array(z.string()).optional() }).parse(hub.manifests[0]?.connect?.how);
    expect((how.fnloomScopes ?? how.scopes).filter((scope) => !today.has(scope))).toEqual([]);
  });

  it('lists the person\'s calendars, marking the ones the chat reads', async () => {
    connection = { ...connection, settings: { calendars: ['work'] } };
    expect(done(await run('list_calendars', {}))).toEqual({ calendars: [
      { id: 'primary', name: FAKE_ACCOUNT.email, primary: true, canEdit: true, used: false, color: '#9fe1e7', timeZone: 'America/New_York' },
      { id: 'work', name: 'Work', primary: false, canEdit: true, used: true },
    ] });
    // someone it is shared with sees only the calendars its owner chose (and the default)
    connection = { ...connection, owner: mintId('actor'), settings: { calendars: ['work'], defaultCalendar: 'work' } };
    expect(done(await run('list_calendars', {}))).toMatchObject({ calendars: [{ id: 'work' }] });
  });

  it('searches by guest, organizer and calendar, and gives guests\' answers and the person\'s', async () => {
    google.add('primary', {
      summary: 'Roadmap', start: { dateTime: '2026-11-10T15:00:00Z' }, end: { dateTime: '2026-11-10T16:00:00Z' },
      organizer: { email: 'sam@example.com' }, hangoutLink: 'https://meet.google.com/abc-defg-hij',
      attendees: [{ email: 'sam@example.com', organizer: true, responseStatus: 'accepted' }, { email: FAKE_ACCOUNT.email, self: true, responseStatus: 'tentative' }, { email: 'ada@example.com', displayName: 'Ada', responseStatus: 'declined', optional: true }],
    });
    google.add('work', { summary: 'Retro', start: { dateTime: '2026-11-11T15:00:00Z' }, end: { dateTime: '2026-11-11T16:00:00Z' }, organizer: { email: FAKE_ACCOUNT.email, self: true } });
    connection = { ...connection, settings: { calendars: ['primary', 'work'] } };
    expect(done(await run('search_events', { attendee: 'ada' }))).toMatchObject({ events: [{
      title: 'Roadmap', myResponse: 'maybe', conference: { link: 'https://meet.google.com/abc-defg-hij', provider: 'Google Meet' },
      attendees: [{ email: 'sam@example.com', response: 'organizer' }, { email: FAKE_ACCOUNT.email, response: 'maybe' }, { email: 'ada@example.com', name: 'Ada', response: 'declined', optional: true }],
    }] });
    expect(google.calls).toContain('events primary q=ada');
    expect(done(await run('search_events', { organizer: 'sam@example.com' }))).toMatchObject({ events: [{ title: 'Roadmap' }] });
    expect(done(await run('search_events', { organizer: 'nobody@example.com' }))).toEqual({ events: [], more: false });
    expect(done(await run('search_events', { calendar: 'work' }))).toMatchObject({ events: [{ title: 'Retro', myResponse: 'organizer' }] });
    expect(await run('search_events', {})).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'query' }] } });
  });

  it('makes a repeating event, and changes this occurrence, the whole series, or this and following', async () => {
    const made = done(await run('create_event', { title: 'Standup', start: '2026-11-09T09:00:00Z', end: '2026-11-09T09:15:00Z', recurrence: 'FREQ=DAILY;COUNT=5', attendees: ['ada@example.com'] }));
    expect(made).toMatchObject({ title: 'Standup', recurrence: 'RRULE:FREQ=DAILY;COUNT=5' });
    expect(await run('create_event', { title: 'x', start: '2026-11-09', recurrence: 'FREQ=HOURLY' })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'recurrence' }] } });
    const series = z.object({ id: z.string() }).parse(made).id;
    const all = await list({ from: '2026-11-09', to: '2026-11-20' });
    expect(all.events.map((event) => event.start)).toEqual(['2026-11-09T09:00:00.000Z', '2026-11-10T09:00:00.000Z', '2026-11-11T09:00:00.000Z', '2026-11-12T09:00:00.000Z', '2026-11-13T09:00:00.000Z']);
    expect(new Set(all.events.map((event) => event.seriesId))).toEqual(new Set([series]));
    const [, second, third] = all.events;
    if (second === undefined || third === undefined) { throw new Error('occurrences'); }

    // this occurrence only, quietly
    done(await run('update_event', { id: second.id, location: 'Room 1', notify: false }));
    expect(google.calls).toContain(`patch primary ${second.id} send=none`);
    expect((await list({ from: '2026-11-09', to: '2026-11-20' })).events.map((event) => event.location)).toEqual([undefined, 'Room 1', undefined, undefined, undefined]);

    // the whole series, moved an hour later from one occurrence
    done(await run('update_event', { id: third.id, start: '2026-11-11T10:00:00Z', end: '2026-11-11T10:15:00Z', scope: 'series' }));
    expect(google.calls).toContain(`patch primary ${series} send=all`);
    expect((await list({ from: '2026-11-09', to: '2026-11-20' })).events.map((event) => event.start.slice(11, 16))).toEqual(['10:00', '10:00', '10:00', '10:00', '10:00']);

    // this and following: the series ends before the 12th; a new series with the rest (two of five left) starts there
    const fourth = (await list({ from: '2026-11-12', to: '2026-11-13' })).events[0];
    if (fourth === undefined) { throw new Error('fourth'); }
    const split = done(await run('update_event', { id: fourth.id, title: 'Standup (new)', scope: 'following' }));
    expect(split).toMatchObject({ title: 'Standup (new)', recurrence: 'RRULE:FREQ=DAILY;COUNT=2' });
    expect(google.stored.get('primary')?.find((event) => event.id === series)?.recurrence).toEqual(['RRULE:FREQ=DAILY;UNTIL=20261112T095959Z']);
    expect((await list({ from: '2026-11-09', to: '2026-11-20' })).events.map((event) => event.title)).toEqual(['Standup', 'Standup', 'Standup', 'Standup (new)', 'Standup (new)']);
    // a repeat rule belongs to a series, not one occurrence
    expect(await run('update_event', { id: second.id, recurrence: 'FREQ=WEEKLY' })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'scope' }] } });
  });

  it('deletes this occurrence, this and following, or the whole series, telling the guests or not', async () => {
    const made = done(await run('create_event', { title: 'Sync', start: '2026-11-09T14:00:00Z', end: '2026-11-09T14:30:00Z', recurrence: 'RRULE:FREQ=WEEKLY;COUNT=6', attendees: ['ada@example.com'] }));
    const series = z.object({ id: z.string() }).parse(made).id;
    const weeks = (await list({ from: '2026-11-01', to: '2027-01-31' })).events;
    expect(weeks).toHaveLength(6);
    const [first, second, , fourth] = weeks;
    if (first === undefined || second === undefined || fourth === undefined) { throw new Error('weeks'); }

    expect(done(await run('delete_event', { id: second.id, notify: false }))).toEqual({ deleted: true, title: 'Sync', told: [] });
    expect(google.calls).toContain(`remove primary ${second.id} send=none`);
    expect(done(await run('delete_event', { id: fourth.id, scope: 'following' }))).toEqual({ deleted: true, title: 'Sync', told: ['ada@example.com'] });
    expect((await list({ from: '2026-11-01', to: '2027-01-31' })).events.map((event) => event.start.slice(0, 10))).toEqual(['2026-11-09', '2026-11-23']);
    done(await run('delete_event', { id: first.id, scope: 'series' }));
    expect(google.calls).toContain(`remove primary ${series} send=all`);
    expect((await list({ from: '2026-11-01', to: '2027-01-31' })).events).toEqual([]);
  });

  it('cancels a meeting with a message to its guests, and only the organizer may', async () => {
    const made = z.object({ id: z.string() }).parse(done(await run('create_event', { title: 'Review', start: '2026-11-10T15:00:00Z', attendees: ['ada@example.com', 'sam@example.com'], description: 'Agenda' })));
    expect(done(await run('cancel_event', { id: made.id, message: 'Sorry, I am ill.' }))).toEqual({ cancelled: true, title: 'Review', told: ['ada@example.com', 'sam@example.com'] });
    // the message goes in quietly first, so the cancellation Google sends carries it
    expect(google.calls.slice(-2)).toEqual([`patch primary ${made.id} send=none`, `remove primary ${made.id} send=all`]);
    const theirs = google.add('primary', { summary: 'Their meeting', start: { dateTime: '2026-11-10T15:00:00Z' }, end: { dateTime: '2026-11-10T16:00:00Z' }, organizer: { email: 'sam@example.com' }, attendees: [{ email: FAKE_ACCOUNT.email, self: true }] });
    expect(await run('cancel_event', { id: theirs.id })).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'not-allowed' } });
  });

  it('invites and takes off guests, keeping the others and their answers', async () => {
    const event = google.add('primary', {
      summary: 'Planning', start: { dateTime: '2026-11-10T15:00:00Z' }, end: { dateTime: '2026-11-10T16:00:00Z' }, organizer: { email: FAKE_ACCOUNT.email, self: true },
      attendees: [{ email: 'ada@example.com', responseStatus: 'accepted' }],
    });
    expect(done(await run('add_attendees', { id: event.id, attendees: ['sam@example.com', 'ADA@example.com'], optional: true }))).toMatchObject({
      attendees: [{ email: 'ada@example.com', response: 'accepted' }, { email: 'sam@example.com', response: 'none', optional: true }],
    });
    expect(google.calls).toContain(`patch primary ${event.id} send=all`);
    expect(done(await run('remove_attendees', { id: event.id, attendees: ['ada@example.com'], notify: false }))).toMatchObject({ attendees: [{ email: 'sam@example.com' }] });
    expect(google.calls).toContain(`patch primary ${event.id} send=none`);
    expect(await run('remove_attendees', { id: event.id, attendees: ['zed@example.com'] })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'attendees' }] } });
  });

  it('answers an invitation with a comment, for one occurrence or the series', async () => {
    const theirs = google.add('primary', {
      summary: '1:1', start: { dateTime: '2026-11-10T15:00:00Z' }, end: { dateTime: '2026-11-10T15:30:00Z' }, recurrence: ['RRULE:FREQ=WEEKLY;COUNT=3'],
      organizer: { email: 'sam@example.com' }, attendees: [{ email: 'sam@example.com', organizer: true, responseStatus: 'accepted' }, { email: FAKE_ACCOUNT.email, self: true, responseStatus: 'needsAction' }],
    });
    const [first] = (await list({ from: '2026-11-10', to: '2026-12-31' })).events;
    if (first === undefined) { throw new Error('first'); }
    expect(done(await run('respond_event', { id: first.id, response: 'decline', comment: 'Away' }))).toEqual({ response: 'declined', title: '1:1', told: ['sam@example.com'] });
    expect(done(await run('get_event', { id: first.id }))).toMatchObject({ myResponse: 'declined' });
    expect(done(await run('respond_event', { id: first.id, response: 'maybe', scope: 'series', notify: false }))).toEqual({ response: 'maybe', title: '1:1', told: [] });
    expect(google.calls).toContain(`patch primary ${theirs.id} send=none`);
    const mine = z.object({ id: z.string() }).parse(done(await run('create_event', { title: 'Mine', start: '2026-11-10' })));
    expect(await run('respond_event', { id: mine.id, response: 'accept' })).toMatchObject({ status: 'failed', error: { code: 'not-allowed' } });
  });

  it('finds free time in the working day, leaving out free, cancelled and declined events', async () => {
    google.add('primary', { summary: 'Busy', start: { dateTime: '2026-11-10T10:00:00Z' }, end: { dateTime: '2026-11-10T11:30:00Z' }, organizer: { email: FAKE_ACCOUNT.email, self: true } });
    google.add('primary', { summary: 'Shown free', transparency: 'transparent', start: { dateTime: '2026-11-10T13:00:00Z' }, end: { dateTime: '2026-11-10T14:00:00Z' } });
    google.add('primary', { summary: 'Declined', start: { dateTime: '2026-11-10T14:00:00Z' }, end: { dateTime: '2026-11-10T15:00:00Z' }, organizer: { email: 'sam@example.com' }, attendees: [{ email: FAKE_ACCOUNT.email, self: true, responseStatus: 'declined' }] });
    expect(done(await run('find_free_time', { from: '2026-11-10', to: '2026-11-11', minutes: 60 }))).toEqual({ slots: [
      { start: '2026-11-10T09:00:00Z', end: '2026-11-10T10:00:00Z', minutes: 60 },
      { start: '2026-11-10T11:30:00Z', end: '2026-11-10T17:00:00Z', minutes: 330 },
    ], more: false });
    // the weekend counts only when asked
    expect(done(await run('find_free_time', { from: '2026-11-14', to: '2026-11-16' }))).toEqual({ slots: [], more: false });
    expect(done(await run('find_free_time', { from: '2026-11-14', to: '2026-11-15', weekends: true, dayStart: '08:00', dayEnd: '12:00' }))).toMatchObject({ slots: [{ start: '2026-11-14T08:00:00Z', end: '2026-11-14T12:00:00Z' }] });
  });

  it('gives other people\'s free/busy, and meeting times when everyone is free first', async () => {
    google.people.set('ada@example.com', [{ start: '2026-11-10T09:00:00Z', end: '2026-11-10T10:00:00Z' }]);
    google.add('primary', { summary: 'Mine', start: { dateTime: '2026-11-10T10:00:00Z' }, end: { dateTime: '2026-11-10T11:00:00Z' } });
    expect(done(await run('availability', { people: ['ada@example.com', 'zed@example.com'], from: '2026-11-10', to: '2026-11-11' }))).toEqual({ people: [
      { email: 'ada@example.com', busy: [{ start: '2026-11-10T09:00:00Z', end: '2026-11-10T10:00:00Z' }] },
      { email: 'zed@example.com', busy: [], problem: containing('can\'t see') },
    ] });
    const suggested = done(await run('suggest_meeting_times', { attendees: ['ada@example.com', 'zed@example.com'], minutes: 60, from: '2026-11-10T09:00:00Z', to: '2026-11-10T13:00:00Z', limit: 3 }));
    expect(suggested).toEqual({
      suggestions: [
        { start: '2026-11-10T11:00:00Z', end: '2026-11-10T12:00:00Z', free: ['you', 'ada@example.com'], busy: [] },
        { start: '2026-11-10T11:30:00Z', end: '2026-11-10T12:30:00Z', free: ['you', 'ada@example.com'], busy: [] },
        { start: '2026-11-10T12:00:00Z', end: '2026-11-10T13:00:00Z', free: ['you', 'ada@example.com'], busy: [] },
      ],
      problems: [{ email: 'zed@example.com', problem: containing('can\'t see') }],
    });
    expect(google.calls).toContain('freebusy primary,ada@example.com,zed@example.com');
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

  it('refuses other people\'s free/busy for an account signed in without that scope, saying to sign in again', async () => {
    const account = { id: connection.id, label: 'tess@example.com', isDefault: true, status: 'connected' as const, via: 'connect' as const, scopes: [CALENDAR_SCOPES[0], CALENDAR_SCOPES[1]] };
    connection = { ...connection, account };
    expect(await run('availability', { people: ['ada@example.com'] })).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'needs-permission', message: containing('through fnloom.com') } });
    expect(await run('suggest_meeting_times', { attendees: ['ada@example.com'] })).toMatchObject({ status: 'failed', error: { code: 'needs-permission' } });
    connection = { ...connection, account: { ...account, via: 'own' as const } };
    expect(await run('availability', { people: ['ada@example.com'] })).toMatchObject({ status: 'failed', error: { code: 'needs-permission', message: containing('sign in again on the Calendar page to allow free/busy') } });
    expect(google.calls.some((call) => call.startsWith('freebusy'))).toBe(false);
    // the rest of the calendar works with the base scopes
    expect(await run('list_events', {})).toMatchObject({ status: 'done' });
  });

  it('shows on each change\'s card what it does and who Google will email', async () => {
    const made = z.object({ id: z.string() }).parse(done(await run('create_event', { title: 'Review', start: '2026-11-10T15:00:00Z', end: '2026-11-10T16:00:00Z', attendees: ['ada@example.com', 'sam@example.com'] })));
    expect(cardText(await card('create_event', { title: 'Kickoff', start: '2026-11-12T15:00:00Z', attendees: ['ada@example.com'] }))).toContain('**Who will be told:** ada@example.com (Google sends each an invitation)');

    const deleting = await card('delete_event', { id: made.id });
    expect(Card.parse(deleting).preview).toMatchObject({ title: 'Delete "Review"', irreversible: true });
    expect(cardText(deleting)).toContain('**Who will be told:** ada@example.com, sam@example.com (Google sends each a cancellation)');
    expect(cardText(deleting)).toContain('Tue, 10 Nov 2026, 15:00–16:00');
    expect(cardText(await card('delete_event', { id: made.id, notify: false }))).toContain('**Nobody will be told**: you chose not to tell the guests');
    expect(cardText(await card('cancel_event', { id: made.id, message: 'Ill' }))).toContain('with your message');
    expect(cardText(await card('update_event', { id: made.id, location: 'Room 2' }))).toContain('- Place: Room 2');
    expect(cardText(await card('add_attendees', { id: made.id, attendees: ['zed@example.com'] }))).toContain('ada@example.com, sam@example.com, zed@example.com');
    expect(cardText(await card('remove_attendees', { id: made.id, attendees: ['sam@example.com'] }))).toContain('- Take off: sam@example.com');

    // someone else's meeting: deleting it tells nobody; answering it tells the organizer; cancelling it is refused
    const theirs = google.add('primary', { summary: '1:1', start: { dateTime: '2026-11-10T15:00:00Z' }, end: { dateTime: '2026-11-10T15:30:00Z' }, organizer: { email: 'sam@example.com' }, attendees: [{ email: FAKE_ACCOUNT.email, self: true }, { email: 'sam@example.com', organizer: true }] });
    expect(cardText(await card('delete_event', { id: theirs.id }))).toContain('the organizer isn\'t told');
    expect(cardText(await card('respond_event', { id: theirs.id, response: 'decline', comment: 'Away' }))).toContain('**Who will be told:** sam@example.com (the organizer gets your answer and comment)');
    expect(await card('cancel_event', { id: theirs.id })).toEqual({ refused: containing('Only the organizer') });

    // a repeating event's card says which occurrences
    const series = z.object({ id: z.string() }).parse(done(await run('create_event', { title: 'Standup', start: '2026-11-09T09:00:00Z', recurrence: 'FREQ=DAILY;COUNT=3' })));
    const [occurrence] = (await list({ from: '2026-11-10', to: '2026-11-11' })).events;
    expect(cardText(await card('delete_event', { id: occurrence?.id ?? '', scope: 'following' }))).toContain('this occurrence and every later one');
    expect(cardText(await card('update_event', { id: series.id, title: 'x', scope: 'series' }))).toContain('every occurrence of the series');
    // an event that isn't there can't be shown
    expect(await card('delete_event', { id: 'gone' })).toEqual({ refused: 'Google has no such event or calendar.' });
  });
});

describe('FetchGoogleApi waiting out a busy Google', () => {
  const answers = (...statuses: Array<[number, Record<string, string>?, string?]>) => {
    const seen: string[] = [];
    let at = 0;
    const fetchFn = (input: string | URL | Request): Promise<Response> => {
      seen.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const [status, headers, body] = statuses[Math.min(at, statuses.length - 1)] ?? [200];
      at += 1;
      return Promise.resolve(new Response(body ?? (status === 200 ? '{"items":[]}' : '{"error":{"message":"x"}}'), { status, headers: headers ?? {} }));
    };
    const waits: number[] = [];
    const api = new FetchGoogleApi({ fetch: fetchFn, endpoints: { auth: 'https://g.test/a', token: 'https://g.test/t', revoke: 'https://g.test/r', userinfo: 'https://g.test/u', calendar: 'https://g.test/c' }, timeout: 1_000, retry: { retries: 2, maxWait: 10_000 }, sleep: (ms) => { waits.push(ms); return Promise.resolve(); } });
    return { api, seen, waits };
  };

  it('waits as Retry-After asks, else backs off, on 429, a 5xx and a rate-limit 403', async () => {
    const throttled = answers([429, { 'retry-after': '3' }], [503], [200]);
    expect(await throttled.api.calendars('t')).toEqual([]);
    expect(throttled.waits).toEqual([3_000, 2_000]);
    const limited = answers([403, {}, '{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}'], [200]);
    expect(await limited.api.calendars('t')).toEqual([]);
    expect(limited.waits).toEqual([1_000]);
  });

  it('says it is busy when that keeps happening or the wait is too long, and never retries a plain refusal', async () => {
    await expect(answers([500]).api.calendars('t')).rejects.toMatchObject({ code: 'busy' });
    const long = answers([429, { 'retry-after': '120' }]);
    await expect(long.api.calendars('t')).rejects.toMatchObject({ code: 'busy', message: containing('120 seconds') });
    expect(long.waits).toEqual([]);
    const refused = answers([403, {}, '{"error":{"message":"Forbidden"}}']);
    await expect(refused.api.calendars('t')).rejects.toMatchObject({ code: 'forbidden' });
    expect(refused.seen).toHaveLength(1);
    const scope = answers([403, {}, '{"error":{"status":"PERMISSION_DENIED","details":[{"reason":"ACCESS_TOKEN_SCOPE_INSUFFICIENT"}]}}']);
    await expect(scope.api.freebusy('t', { timeMin: 'a', timeMax: 'b', items: ['x'] })).rejects.toMatchObject({ code: 'scope' });
  });
});
