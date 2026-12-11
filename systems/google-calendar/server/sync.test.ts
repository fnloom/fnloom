/**
 * Google Calendar sync (phase 1) over the SDK's link runtime, the fake hub and the fake Google: the first copy within
 * the window (each occurrence of a series its own record), changes from the sync token (added, changed, deleted),
 * an expired sync token copying everything again (keeping `ext`), pause / resume / off / delete, the background timer
 * on a fake clock, several accounts, and a busy Google.
 */
import { readFileSync } from 'node:fs';
import { Json, QualifiedName, SystemPackageManifest, mintId, type ConnectionId, type DataRecord, type OutcomeWire, type RunConnection } from '@fnloom/core';
import { backgroundName, syncMigrations, type SyncEngine } from '@fnloom/sdk/server/sync';
import { TEST_USER } from '@fnloom/sdk/server/testing';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { googleCalendar } from '../shared/index.ts';
import { calendarEnv } from './env.ts';
import { FakeGoogleApi } from './fake.ts';
import { GoogleProblem } from './google.ts';
import { createCalendarImpl } from './impl.ts';
import type { GoogleSyncClient } from './sync.ts';

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));
const START = Date.parse('2026-12-11T12:00:00Z');
const DAY = 86_400_000;
const TYPE = QualifiedName.parse('google-calendar/CalendarEvent');

const Status = z.object({
  syncs: z.array(z.object({ account: z.string(), scope: z.string(), name: z.string(), state: z.string(), phase: z.string(), items: z.number(), error: z.string().optional(), nextSync: z.string().optional() })),
  note: z.string().optional(),
});

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

/** A record that must be there. */
function need(record: DataRecord | undefined): DataRecord {
  if (record === undefined) { throw new Error('no such record'); }
  return record;
}

const iso = (ms: number): string => new Date(ms).toISOString();

describe('google-calendar sync', () => {
  let kit: TestSystem<'google-calendar', typeof googleCalendar['defs']>;
  let google: FakeGoogleApi;
  let now: number;
  let engine: SyncEngine<GoogleSyncClient>;
  let connection: RunConnection;
  let token = '';

  const connectionFor = (id: ConnectionId, label: string): RunConnection => {
    const account = { id: id, label, isDefault: true, status: 'connected' as const };
    return { id: id, owner: TEST_USER.id, credentials: { token, provider: 'google', expiresAt: START + 365 * DAY }, settings: {}, account, accounts: [account] };
  };
  const run = (fn: string, args: Json, as: RunConnection = connection) => kit.hub.run(QualifiedName.parse(`google-calendar/${fn}`), args, { connection: as });
  const call = async (fn: string, args: Json, as: RunConnection = connection): Promise<Json> => done(await run(fn, args, as));
  const records = (): DataRecord[] => kit.hub.data.of(TYPE);
  const value = (record: DataRecord) => z.object({ providerId: z.string(), title: z.string(), calendar: z.string(), accountId: z.string(), syncing: z.boolean(), description: z.string().optional(), seriesId: z.string().optional(), ext: z.record(z.string(), z.unknown()).optional() }).loose().parse(record.value);
  const byProvider = (id: string) => records().find((record) => value(record).providerId === id);
  const titles = () => records().map((record) => value(record).title).sort();

  beforeEach(async () => {
    now = START;
    google = new FakeGoogleApi();
    token = (await google.exchange({ clientId: 'c', clientSecret: 's' }, 'good-code')).access_token;
    connection = connectionFor(mintId('connection'), 'tess@example.com');
    const impl = createCalendarImpl({ settings: calendarEnv.parse(), api: google, now: () => now, syncTick: 0, onSyncEngine: (made) => { engine = made; } });
    kit = await testHub(googleCalendar, impl, { config: {}, serve: { store: { migrations: syncMigrations }, version: packageManifest.version } });
    kit.hub.onCall = async (fnCall) => {
      if (fnCall.fn === 'google-calendar/sync_now') {
        const outcome = await run('sync_now', fnCall.args);
        return outcome.status === 'done' ? { status: 'done', result: outcome.result } : { status: 'failed', error: { class: 'caller', message: JSON.stringify(outcome) } };
      }
      return kit.hub.fns.settle(fnCall) ?? { status: 'done', result: null };
    };
    google.add('primary', { summary: 'Dentist', description: 'Bring the form.', start: { dateTime: iso(START + 2 * DAY) }, end: { dateTime: iso(START + 2 * DAY + 3_600_000) } });
    google.add('primary', { summary: 'Standup', start: { dateTime: '2026-12-14T09:00:00Z' }, end: { dateTime: '2026-12-14T09:15:00Z' }, recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] });
    google.add('primary', { summary: 'Long ago', start: { dateTime: iso(START - 500 * DAY) }, end: { dateTime: iso(START - 500 * DAY + 3_600_000) } });
    google.add('work', { summary: 'Retro', start: { dateTime: iso(START + DAY) }, end: { dateTime: iso(START + DAY + 3_600_000) } });
  });
  afterEach(async () => {
    await kit.stop();
  });

  it('copies a calendar within the window, each occurrence its own record, keeping the notes', async () => {
    const card = await kit.hub.preview({ run: mintId('run'), fn: 'sync_on', args: { scopes: ['primary'] }, user: TEST_USER, connection });
    expect(JSON.stringify(card)).toContain('Keep a copy of your Google Calendar events from tess@example.com, in: tess@example.com.');
    expect(JSON.stringify(card)).toContain('365 days, and 730 days ahead');
    await call('sync_on', { scopes: ['primary'] });
    const after = Status.parse(await call('sync_now', {}));
    expect(after.syncs).toMatchObject([{ items: 4, phase: 'up to date' }]);
    expect(titles()).toEqual(['Dentist', 'Standup', 'Standup', 'Standup']);
    const dentist = need(records().find((record) => value(record).title === 'Dentist'));
    expect(value(dentist)).toMatchObject({ calendar: 'primary', description: 'Bring the form.', syncing: true, accountId: connection.id });
    expect(records().filter((record) => value(record).seriesId !== undefined)).toHaveLength(3);
    // basic keeps no notes
    await call('sync_on', { scopes: ['primary'], keep: 'basic' });
    await call('sync_now', {});
    expect(value(need(byProvider(value(dentist).providerId))).description).toBeUndefined();
  });

  it('copies everything with "how far back" 0, the oldest events too', async () => {
    await call('sync_on', { scopes: ['primary'], backDays: 0 });
    await call('sync_now', {});
    expect(titles()).toEqual(['Dentist', 'Long ago', 'Standup', 'Standup', 'Standup']);
  });

  it('asks Google for times in the person\'s zone, across a daylight saving change, the instants unchanged', async () => {
    // Berlin goes back an hour on 25 October 2026: before it +02:00, after it +01:00
    google.add('primary', { summary: 'Before', start: { dateTime: '2026-10-24T07:00:00Z' }, end: { dateTime: '2026-10-24T08:00:00Z' } });
    google.add('primary', { summary: 'After', start: { dateTime: '2026-10-26T08:00:00Z' }, end: { dateTime: '2026-10-26T09:00:00Z' } });
    const asBerlin = async (fn: string, args: Json) => done(await kit.hub.run(QualifiedName.parse(`google-calendar/${fn}`), args, {
      connection, run: kit.hub.runInfo(QualifiedName.parse(`google-calendar/${fn}`), { user: { ...TEST_USER, timeZone: 'Europe/Berlin' } }),
    }));
    await asBerlin('sync_on', { scopes: ['primary'] });
    await asBerlin('sync_now', {});
    const Times = z.object({ title: z.string(), start: z.string(), at: z.number() }).loose();
    const times = records().map((record) => Times.parse(record.value)).filter((one) => one.title === 'Before' || one.title === 'After').sort((a, b) => a.at - b.at);
    expect(times.map((one) => [one.title, one.start, one.at])).toEqual([
      ['Before', '2026-10-24T09:00:00+02:00', Date.parse('2026-10-24T07:00:00Z')],
      ['After', '2026-10-26T09:00:00+01:00', Date.parse('2026-10-26T08:00:00Z')],
    ]);
  });

  it('follows changes from the sync token: added, changed, deleted; ext kept', async () => {
    await call('sync_on', { scopes: ['primary'] });
    await call('sync_now', {});
    const dentist = need(records().find((record) => value(record).title === 'Dentist'));
    kit.hub.data.save({ type: TYPE, id: dentist.id, value: Json.parse({ ...value(dentist), ext: { person: { tags: ['health'] } } }) });
    const stored = google.stored.get('primary') ?? [];
    const kept = stored.find((event) => event.summary === 'Dentist');
    if (kept !== undefined) { kept.location = 'Main St'; }
    google.stored.set('primary', stored.filter((event) => event.summary !== 'Standup'));
    google.add('primary', { summary: 'Lunch', start: { dateTime: iso(START + 3 * DAY) }, end: { dateTime: iso(START + 3 * DAY + 3_600_000) } });
    now += 60_000;
    await call('sync_now', {});
    expect(titles()).toEqual(['Dentist', 'Lunch']);
    const after = need(byProvider(value(dentist).providerId));
    expect(after.id).toBe(dentist.id);
    expect(after.value).toMatchObject({ location: 'Main St', ext: { person: { tags: ['health'] } } });
  });

  it('copies everything again when the sync token expired, keeping ext', async () => {
    await call('sync_on', { scopes: ['primary'] });
    await call('sync_now', {});
    const dentist = need(records().find((record) => value(record).title === 'Dentist'));
    kit.hub.data.save({ type: TYPE, id: dentist.id, value: Json.parse({ ...value(dentist), ext: { triage: { prep: true } } }) });
    google.stored.set('primary', (google.stored.get('primary') ?? []).filter((event) => event.summary !== 'Standup'));
    google.expireSyncTokens();
    now += 60_000;
    expect(Status.parse(await call('sync_now', {})).note).toContain('started over');
    expect(titles()).toEqual(['Dentist']);
    expect(value(need(byProvider(value(dentist).providerId))).ext).toEqual({ triage: { prep: true } });
  });

  it('pauses, resumes, turns off into a frozen copy and deletes it', async () => {
    await call('sync_on', { scopes: ['primary', 'work'] });
    await call('sync_now', {});
    expect(records()).toHaveLength(5);
    await call('sync_pause', { scopes: ['work'] });
    google.add('work', { summary: 'Planning', start: { dateTime: iso(START + 4 * DAY) }, end: { dateTime: iso(START + 4 * DAY + 3_600_000) } });
    await call('sync_now', {});
    expect(titles()).not.toContain('Planning');
    await call('sync_resume', { scopes: ['work'] });
    await call('sync_now', {});
    expect(titles()).toContain('Planning');
    await call('sync_off', { scopes: ['work'] });
    const work = records().filter((record) => value(record).calendar === 'work');
    expect(work.map((record) => value(record).syncing)).toEqual([false, false]);
    expect(records().filter((record) => value(record).calendar === 'primary').every((record) => value(record).syncing)).toBe(true);
    await call('sync_delete_records', { scopes: ['work'] });
    expect(records().filter((record) => value(record).calendar === 'work')).toEqual([]);
    expect(Status.parse(await call('sync_status', {})).syncs.map((one) => one.scope)).toEqual(['primary']);
  });

  it('starts the background sync every 5 minutes by default, on a fake clock', async () => {
    await call('sync_on', { scopes: ['primary'] });
    kit.hub.kindFns = [{ fn: QualifiedName.parse(`google-calendar/${backgroundName(TEST_USER.id)}`), kind: QualifiedName.parse('google-calendar/sync'), owner: TEST_USER.id, title: 'Background sync', version: 1, payload: {}, removed: false, updatedAt: now }];
    await engine.tick();
    expect(kit.hub.starts).toHaveLength(1);
    const fn = QualifiedName.parse(`google-calendar/${backgroundName(TEST_USER.id)}`);
    done(await kit.hub.run(fn, {}, { kind: QualifiedName.parse('google-calendar/sync'), payload: {}, run: kit.hub.runInfo(fn) }));
    expect(records()).toHaveLength(4);
    now += 4 * 60_000;
    await engine.tick();
    expect(kit.hub.starts).toHaveLength(1);
    now += 60_000 + 1;
    await engine.tick();
    expect(kit.hub.starts).toHaveLength(2);
    await call('sync_off', {});
    now += 60 * 60_000;
    await engine.tick();
    expect(kit.hub.starts).toHaveLength(2);
  });

  it('keeps several accounts apart', async () => {
    const other = connectionFor(mintId('connection'), 'tess@work.example');
    await call('sync_on', { scopes: ['primary'] });
    await call('sync_on', { scopes: ['work'] }, other);
    await call('sync_now', {});
    await call('sync_now', {}, other);
    const all = Status.parse(await call('sync_status', {}));
    expect(all.syncs.map((one) => `${one.account}:${one.scope}:${String(one.items)}`).sort()).toEqual(['tess@example.com:primary:4', 'tess@work.example:work:1']);
    expect(records().filter((record) => value(record).accountId === other.id).map((record) => value(record).title)).toEqual(['Retro']);
  });

  it('keeps a busy Google\'s problem on the scope and backs off', async () => {
    await call('sync_on', { scopes: ['primary'] });
    const real = google.changes.bind(google);
    google.changes = () => Promise.reject(new GoogleProblem('busy', 'Google is busy (429).'));
    const first = Status.parse(await call('sync_now', {}));
    expect(first.syncs[0]?.error).toBe('Google is busy (429).');
    const wait1 = Date.parse(first.syncs[0]?.nextSync ?? '') - now;
    now += wait1;
    const second = Status.parse(await call('sync_now', {}));
    expect(Date.parse(second.syncs[0]?.nextSync ?? '') - now).toBeGreaterThan(wait1);
    google.changes = real;
    now += 3 * 60 * 60_000;
    const ok = Status.parse(await call('sync_now', {}));
    expect(ok.syncs[0]?.error).toBeUndefined();
    expect(records()).toHaveLength(4);
  });
});
