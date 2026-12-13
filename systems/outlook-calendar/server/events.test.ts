/**
 * The calendar kit's events from Outlook (`@fnloom/calendar-kit/events`), over the fake hub and the fake Graph: the
 * same shapes as Google Calendar's (one family each), each fn's change told once (`via: hub`), sync telling nothing of
 * a first copy and then what changed since (an invitation, a change, an event gone), and "starting soon".
 */
import { readFileSync } from 'node:fs';
import { QualifiedName, SystemPackageManifest, mintId, type Json, type OutcomeWire, type RunConnection } from '@fnloom/core';
import { syncMigrations } from '@fnloom/sdk/server/sync';
import { TEST_USER } from '@fnloom/sdk/server/testing';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { calendarEvents } from '@fnloom/calendar-kit/events';
import { syncEvents } from '@fnloom/sdk/sync';
import { outlookCalendar } from '../shared/index.ts';
import { outlookEnv } from './env.ts';
import { FAKE_CLIENT, FAKE_ENDPOINTS, FakeGraph, MAIN } from './fake.ts';
import { FetchGraphApi } from './graph.ts';
import { createOutlookImpl } from './impl.ts';

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));
const START = Date.parse('2026-12-11T12:00:00Z');
const DAY = 86_400_000;
const MINUTE = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
/** A wall clock in UTC, as the fake takes event times. */
const utc = (ms: number) => ({ dateTime: new Date(ms).toISOString().slice(0, 19), timeZone: 'UTC' });
const Made = z.object({ id: z.string() }).loose();

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

describe('the calendar kit\'s events from Outlook', () => {
  let kit: TestSystem<'outlook-calendar', typeof outlookCalendar['defs']>;
  let graph: FakeGraph;
  let now: number;
  let connection: RunConnection;
  let scan: { tick(): Promise<number> } = { tick: () => Promise.resolve(0) };

  const run = (fn: string, args: Json) => kit.hub.run(QualifiedName.parse(`outlook-calendar/${fn}`), args, { connection });
  const call = async (fn: string, args: Json): Promise<Json> => done(await run(fn, args));
  const told = (name: string): unknown[] => kit.hub.emitted(`outlook-calendar/${name}`).map((emit) => emit.payload);

  beforeEach(async () => {
    now = START;
    graph = new FakeGraph();
    const api = new FetchGraphApi({ fetch: graph.fetch, endpoints: FAKE_ENDPOINTS, timeout: 5_000, sleep: () => Promise.resolve() });
    const token = (await api.exchange(FAKE_CLIENT, 'good-code', 'https://hub.example/cb')).access_token;
    const account = { id: mintId('connection'), label: 'tess@example.com', isDefault: true, status: 'connected' as const };
    connection = { id: account.id, owner: TEST_USER.id, credentials: { token, provider: 'microsoft', expiresAt: START + 365 * DAY }, settings: {}, account, accounts: [account] };
    const impl = createOutlookImpl({ settings: outlookEnv.parse(), api, now: () => now, syncTick: 0, startingTick: 0, onStartingScan: (made) => { scan = made; } });
    kit = await testHub(outlookCalendar, impl, { config: FAKE_CLIENT, serve: { store: { migrations: syncMigrations }, version: packageManifest.version } });
    kit.hub.onCall = (fnCall) => Promise.resolve(kit.hub.fns.settle(fnCall) ?? { status: 'done', result: null });
  });
  afterEach(async () => {
    await kit.stop();
  });

  it('declares the calendar kit\'s families (the same as Google Calendar\'s) and the sync engine\'s', () => {
    const emits = kit.hub.manifests.at(-1)?.emits ?? [];
    expect(emits.map((decl) => decl.name).sort()).toEqual([...Object.keys(calendarEvents), ...Object.keys(syncEvents)].sort());
    for (const decl of emits) { expect(decl.family, decl.name).toBe(decl.name); }
  });

  it('tells each fn\'s change once, via the hub', async () => {
    const made = Made.parse(await call('create_event', { title: 'Planning', start: iso(START + DAY), end: iso(START + DAY + 30 * MINUTE), attendees: ['sam@example.com'] }));
    expect(told('event.created')).toEqual([expect.objectContaining({ person: TEST_USER.id, account: 'tess@example.com', event: made.id, title: 'Planning', attendees: 1, via: 'hub' })]);
    await call('update_event', { id: made.id, title: 'Planning (moved)' });
    expect(told('event.changed')).toEqual([expect.objectContaining({ event: made.id, changed: ['title'], before: { title: 'Planning' }, via: 'hub' })]);
    await call('add_attendees', { id: made.id, attendees: ['lee@example.com'] });
    expect(told('attendees.changed')).toEqual([expect.objectContaining({ event: made.id, added: ['lee@example.com'], removed: [] })]);
    await call('cancel_event', { id: made.id });
    expect(told('event.cancelled')).toEqual([expect.objectContaining({ event: made.id, via: 'hub' })]);
    const invite = graph.add(MAIN, { subject: 'Board review', start: utc(START + 3 * DAY), end: utc(START + 3 * DAY + 60 * MINUTE), organizer: { name: 'Sam', address: 'sam@example.com' }, attendees: ['tess@example.com'] });
    await call('respond_event', { id: invite, response: 'maybe' });
    expect(told('invitation.answered')).toEqual([expect.objectContaining({ event: invite, response: 'maybe', via: 'hub' })]);
    expect(kit.hub.emits.filter((emit) => !emit.stored)).toEqual([]);
  });

  it('tells nothing of a first copy; then an invitation, a change and an event gone as sync sees them; and "starting soon"', async () => {
    graph.add(MAIN, { subject: 'Dentist', start: utc(START + 2 * DAY), end: utc(START + 2 * DAY + 60 * MINUTE) });
    graph.add(MAIN, { subject: 'Standup', start: utc(START + 8 * MINUTE), end: utc(START + 20 * MINUTE) });
    await call('sync_on', { scopes: ['Calendar'] });
    await call('sync_now', {});
    expect(told('event.created')).toEqual([]);
    await scan.tick();
    expect(told('event.starting')).toEqual([expect.objectContaining({ title: 'Standup', minutes: 8, person: TEST_USER.id })]);

    const invite = graph.add(MAIN, { subject: 'Board review', start: utc(START + 3 * DAY), end: utc(START + 3 * DAY + 60 * MINUTE), organizer: { name: 'Sam', address: 'sam@example.com' }, attendees: ['tess@example.com'] });
    const dentist = graph.events.find((event) => event.subject === 'Dentist');
    if (dentist !== undefined) { dentist.location = 'Main St'; }
    now += MINUTE;
    await call('sync_now', {});
    expect(told('event.created')).toEqual([expect.objectContaining({ event: invite, title: 'Board review', via: 'sync' })]);
    expect(told('invitation.received')).toEqual([expect.objectContaining({ event: invite })]);
    expect(told('event.changed')).toEqual([expect.objectContaining({ title: 'Dentist', changed: ['location'], via: 'sync' })]);

    graph.events.splice(graph.events.findIndex((event) => event.subject === 'Dentist'), 1);
    now += MINUTE;
    await call('sync_now', {});
    expect(told('event.deleted')).toEqual([expect.objectContaining({ title: 'Dentist', via: 'sync' })]);
    expect(kit.hub.emits.filter((emit) => !emit.stored)).toEqual([]);
  });
});
