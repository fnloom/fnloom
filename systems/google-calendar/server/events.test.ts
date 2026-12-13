/**
 * The calendar kit's events from Google Calendar (`@fnloom/calendar-kit/events`), over the fake hub and the fake
 * Google: each fn's change told once (`via: hub`) with a payload that fits; sync telling nothing of a calendar's first
 * copy, then what changed since (added, changed, gone, an invitation, an answer); the "starting soon" scan once per
 * event; the free-time look only when an admin turns it on; and nothing of an event that is off.
 */
import { readFileSync } from 'node:fs';
import { QualifiedName, SystemPackageManifest, mintId, type Json, type OutcomeWire, type RunConnection } from '@fnloom/core';
import { syncMigrations } from '@fnloom/sdk/server/sync';
import { TEST_USER } from '@fnloom/sdk/server/testing';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { googleCalendar } from '../shared/index.ts';
import { calendarEnv } from './env.ts';
import { FakeGoogleApi } from './fake.ts';
import { createCalendarImpl } from './impl.ts';

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));
const START = Date.parse('2026-12-11T12:00:00Z');
const DAY = 86_400_000;
const MINUTE = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const Made = z.object({ id: z.string() }).loose();

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

describe('the calendar kit\'s events from Google Calendar', () => {
  let kit: TestSystem<'google-calendar', typeof googleCalendar['defs']>;
  let google: FakeGoogleApi;
  let now: number;
  let connection: RunConnection;
  let scan: { tick(): Promise<number> } = { tick: () => Promise.resolve(0) };

  const run = (fn: string, args: Json) => kit.hub.run(QualifiedName.parse(`google-calendar/${fn}`), args, { connection });
  const call = async (fn: string, args: Json): Promise<Json> => done(await run(fn, args));
  /** The payloads of one of the system's events the fake hub stored. */
  const told = (name: string): unknown[] => kit.hub.emitted(`google-calendar/${name}`).map((emit) => emit.payload);

  beforeEach(async () => {
    now = START;
    google = new FakeGoogleApi();
    const token = (await google.exchange({ clientId: 'c', clientSecret: 's' }, 'good-code')).access_token;
    const account = { id: mintId('connection'), label: 'tess@example.com', isDefault: true, status: 'connected' as const };
    connection = { id: account.id, owner: TEST_USER.id, credentials: { token, provider: 'google', expiresAt: START + 365 * DAY }, settings: {}, account, accounts: [account] };
    const impl = createCalendarImpl({ settings: calendarEnv.parse(), api: google, now: () => now, syncTick: 0, startingTick: 0, onStartingScan: (made) => { scan = made; } });
    kit = await testHub(googleCalendar, impl, { config: {}, serve: { store: { migrations: syncMigrations }, version: packageManifest.version } });
    kit.hub.onCall = (fnCall) => Promise.resolve(kit.hub.fns.settle(fnCall) ?? { status: 'done', result: null });
  });
  afterEach(async () => {
    await kit.stop();
  });

  it('declares the kit\'s events and the sync engine\'s, a family each', () => {
    const emits = kit.hub.manifests.at(-1)?.emits ?? [];
    const families = Object.fromEntries(emits.map((decl) => [decl.name, decl.family]));
    expect(families).toMatchObject({ 'event.created': 'event.created', 'event.starting': 'event.starting', 'invitation.received': 'invitation.received', 'sync.pass_completed': 'sync.pass_completed' });
    expect(emits.find((decl) => decl.name === 'event.created')).toMatchObject({ sensitivity: 'personal', audience: { person: 'person' }, untrusted: ['title', 'location', 'organizer'] });
    expect(emits.find((decl) => decl.name === 'availability.asked')?.default).toBe('off');
    expect(emits.find((decl) => decl.name === 'client.check')?.audience).toBe('admins');
  });

  it('tells each fn\'s change once, as the person, via the hub', async () => {
    const made = Made.parse(await call('create_event', { title: 'Planning', start: iso(START + DAY), end: iso(START + DAY + 30 * MINUTE), location: 'Room 4', attendees: ['sam@example.com'] }));
    expect(told('event.created')).toEqual([expect.objectContaining({ person: TEST_USER.id, account: 'tess@example.com', calendar: 'primary', event: made.id, title: 'Planning', location: 'Room 4', attendees: 1, via: 'hub', allDay: false })]);
    expect(kit.hub.emitted('google-calendar/event.created')[0]?.dedupe).toBe(`tess@example.com:${made.id}:created`);

    await call('update_event', { id: made.id, title: 'Planning (moved)', start: iso(START + DAY + 60 * MINUTE), end: iso(START + DAY + 90 * MINUTE) });
    expect(told('event.changed')).toEqual([expect.objectContaining({ event: made.id, title: 'Planning (moved)', changed: ['title', 'start', 'end'], via: 'hub' })]);
    expect(told('event.changed')[0]).toMatchObject({ before: { title: 'Planning', start: iso(START + DAY), end: iso(START + DAY + 30 * MINUTE) } });

    await call('add_attendees', { id: made.id, attendees: ['lee@example.com'] });
    expect(told('attendees.changed')).toEqual([expect.objectContaining({ event: made.id, added: ['lee@example.com'], removed: [], told: true })]);
    expect(told('event.changed').at(-1)).toMatchObject({ changed: ['attendees'], before: { attendees: 1 }, attendees: 2 });
    await call('remove_attendees', { id: made.id, attendees: ['sam@example.com'], notify: false });
    expect(told('attendees.changed').at(-1)).toMatchObject({ added: [], removed: ['sam@example.com'], told: false });

    await call('cancel_event', { id: made.id, message: 'Not needed after all.' });
    expect(told('event.cancelled')).toEqual([expect.objectContaining({ event: made.id, title: 'Planning (moved)', via: 'hub' })]);

    const other = Made.parse(await call('create_event', { title: 'Lunch', start: iso(START + 2 * DAY), end: iso(START + 2 * DAY + 60 * MINUTE) }));
    await call('delete_event', { id: other.id });
    expect(told('event.deleted')).toEqual([expect.objectContaining({ event: other.id, title: 'Lunch', via: 'hub' })]);

    const invite = google.add('primary', {
      summary: 'Board review', start: { dateTime: iso(START + 3 * DAY) }, end: { dateTime: iso(START + 3 * DAY + 60 * MINUTE) },
      organizer: { email: 'sam@example.com' }, attendees: [{ email: 'tess@example.com', self: true, responseStatus: 'needsAction' }, { email: 'sam@example.com', responseStatus: 'accepted' }],
    });
    await call('respond_event', { id: invite.id, response: 'accept' });
    expect(told('invitation.answered')).toEqual([expect.objectContaining({ event: invite.id, response: 'accepted', via: 'hub' })]);
    expect(kit.hub.emits.filter((emit) => !emit.stored)).toEqual([]);
  });

  it('tells nothing of a calendar\'s first copy, then what sync sees change: added, an invitation, changed, an answer, gone', async () => {
    google.add('primary', { summary: 'Dentist', start: { dateTime: iso(START + 2 * DAY) }, end: { dateTime: iso(START + 2 * DAY + 60 * MINUTE) } });
    await call('sync_on', { scopes: ['primary'] });
    await call('sync_now', {});
    expect(told('event.created')).toEqual([]);
    expect(told('sync.pass_completed')).toHaveLength(1);

    const invite = google.add('primary', {
      summary: 'Board review', start: { dateTime: iso(START + 3 * DAY) }, end: { dateTime: iso(START + 3 * DAY + 60 * MINUTE) },
      organizer: { email: 'sam@example.com' }, attendees: [{ email: 'tess@example.com', self: true, responseStatus: 'needsAction' }, { email: 'sam@example.com', responseStatus: 'accepted' }],
    });
    now += MINUTE;
    await call('sync_now', {});
    expect(told('event.created')).toEqual([expect.objectContaining({ event: invite.id, title: 'Board review', via: 'sync', organizer: 'sam@example.com' })]);
    expect(z.object({ record: z.string() }).loose().parse(told('event.created')[0]).record).toMatch(/^rec_/);
    expect(told('invitation.received')).toEqual([expect.objectContaining({ event: invite.id, organizer: 'sam@example.com' })]);

    const stored = google.stored.get('primary') ?? [];
    const dentist = stored.find((event) => event.summary === 'Dentist');
    if (dentist !== undefined) { dentist.location = 'Main St'; }
    const board = stored.find((event) => event.id === invite.id);
    if (board !== undefined) { board.attendees = [{ email: 'tess@example.com', self: true, responseStatus: 'declined' }, { email: 'sam@example.com', responseStatus: 'accepted' }]; }
    now += MINUTE;
    await call('sync_now', {});
    expect(told('event.changed')).toEqual([expect.objectContaining({ title: 'Dentist', changed: ['location'], location: 'Main St', before: {}, via: 'sync' })]);
    expect(told('invitation.answered')).toEqual([expect.objectContaining({ event: invite.id, response: 'declined', via: 'sync' })]);

    google.stored.set('primary', stored.filter((event) => event.summary !== 'Dentist'));
    now += MINUTE;
    await call('sync_now', {});
    expect(told('event.deleted')).toEqual([expect.objectContaining({ title: 'Dentist', via: 'sync' })]);
    expect(kit.hub.emits.filter((emit) => !emit.stored)).toEqual([]);
  });

  it('tells "starting soon" once per event, at its shortest reminder or 10 minutes before; never a declined one', async () => {
    google.add('primary', { summary: 'Standup', start: { dateTime: iso(START + 30 * MINUTE) }, end: { dateTime: iso(START + 45 * MINUTE) }, conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://meet.example.com/abc' }] } });
    google.add('primary', { summary: 'Early reminder', start: { dateTime: iso(START + 40 * MINUTE) }, end: { dateTime: iso(START + 50 * MINUTE) }, reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 45 }] } });
    google.add('primary', {
      summary: 'Declined', start: { dateTime: iso(START + 5 * MINUTE) }, end: { dateTime: iso(START + 15 * MINUTE) },
      organizer: { email: 'sam@example.com' }, attendees: [{ email: 'tess@example.com', self: true, responseStatus: 'declined' }],
    });
    await call('sync_on', { scopes: ['primary'] });
    await call('sync_now', {});
    await scan.tick();
    expect(told('event.starting')).toEqual([expect.objectContaining({ title: 'Early reminder', minutes: 40 })]);
    now += 21 * MINUTE;
    await scan.tick();
    await scan.tick();
    expect(told('event.starting').map((payload) => z.object({ title: z.string() }).loose().parse(payload).title)).toEqual(['Early reminder', 'Standup']);
    expect(told('event.starting')[1]).toMatchObject({ person: TEST_USER.id, account: 'tess@example.com', minutes: 9 });
  });

  it('tells of a look for free time only once an admin turns it on, and nothing of an event that is off', async () => {
    // off by default (its declaration says so; the fake hub starts every event on)
    await kit.hub.setEventsOn({ 'availability.asked': false });
    await call('find_free_time', { from: iso(START + DAY), to: iso(START + 2 * DAY) });
    expect(told('availability.asked')).toEqual([]);
    await kit.hub.setEventsOn({ 'availability.asked': true, 'event.created': false });
    await call('find_free_time', { from: iso(START + DAY), to: iso(START + 2 * DAY) });
    expect(told('availability.asked')).toEqual([expect.objectContaining({ person: TEST_USER.id, fn: 'find_free_time' })]);
    await call('create_event', { title: 'Quiet', start: iso(START + DAY), end: iso(START + DAY + 30 * MINUTE) });
    expect(told('event.created')).toEqual([]);
  });
});
