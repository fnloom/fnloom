/**
 * Outlook calendar sync (phase 1) over the SDK's link runtime, the fake hub and the fake Graph: the first copy through
 * `calendarView/delta` within the window, changes from the delta link (added, changed, deleted), an expired delta link
 * copying everything again (keeping `ext`), pause / resume / off / delete, the background timer on a fake clock,
 * several accounts, and a throttled Graph.
 */
import { readFileSync } from 'node:fs';
import { Json, QualifiedName, SystemPackageManifest, mintId, type ConnectionId, type DataRecord, type OutcomeWire, type RunConnection } from '@fnloom/core';
import { backgroundName, syncMigrations, type SyncEngine } from '@fnloom/sdk/server/sync';
import { TEST_USER } from '@fnloom/sdk/server/testing';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { outlookCalendar } from '../shared/index.ts';
import { outlookEnv } from './env.ts';
import { FAKE_CLIENT, FAKE_ENDPOINTS, FakeGraph, MAIN, WORK } from './fake.ts';
import { FetchGraphApi } from './graph.ts';
import { createOutlookImpl } from './impl.ts';
import type { OutlookSyncClient } from './sync.ts';

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));
const START = Date.parse('2026-12-11T12:00:00Z');
const DAY = 86_400_000;
const TYPE = QualifiedName.parse('outlook-calendar/CalendarEvent');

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

/** A wall clock in UTC, as the fake takes event times. */
const utc = (ms: number) => ({ dateTime: new Date(ms).toISOString().slice(0, 19), timeZone: 'UTC' });

describe('outlook-calendar sync', () => {
  let kit: TestSystem<'outlook-calendar', typeof outlookCalendar['defs']>;
  let graph: FakeGraph;
  let waits: number[];
  let now: number;
  let engine: SyncEngine<OutlookSyncClient>;
  let connection: RunConnection;
  let token = '';

  const connectionFor = (id: ConnectionId, label: string): RunConnection => {
    const account = { id: id, label, isDefault: true, status: 'connected' as const };
    return { id: id, owner: TEST_USER.id, credentials: { token, provider: 'microsoft', expiresAt: START + 365 * DAY }, settings: {}, account, accounts: [account] };
  };
  const run = (fn: string, args: Json, as: RunConnection = connection) => kit.hub.run(QualifiedName.parse(`outlook-calendar/${fn}`), args, { connection: as });
  const call = async (fn: string, args: Json, as: RunConnection = connection): Promise<Json> => done(await run(fn, args, as));
  const records = (): DataRecord[] => kit.hub.data.of(TYPE);
  const value = (record: DataRecord) => z.object({ providerId: z.string(), title: z.string(), calendar: z.string(), accountId: z.string(), syncing: z.boolean(), location: z.string().optional(), ext: z.record(z.string(), z.unknown()).optional() }).loose().parse(record.value);
  const titles = () => records().map((record) => value(record).title).sort();
  const titled = (title: string) => need(records().find((record) => value(record).title === title));

  beforeEach(async () => {
    now = START;
    waits = [];
    graph = new FakeGraph();
    const api = new FetchGraphApi({ fetch: graph.fetch, endpoints: FAKE_ENDPOINTS, timeout: 5_000, sleep: (ms) => { waits.push(ms); return Promise.resolve(); } });
    token = (await api.exchange(FAKE_CLIENT, 'good-code', 'https://hub.example/cb')).access_token;
    connection = connectionFor(mintId('connection'), 'tess@example.com');
    const impl = createOutlookImpl({ settings: outlookEnv.parse(), api, now: () => now, syncTick: 0, onSyncEngine: (made) => { engine = made; } });
    kit = await testHub(outlookCalendar, impl, { config: FAKE_CLIENT, serve: { store: { migrations: syncMigrations }, version: packageManifest.version } });
    kit.hub.onCall = async (fnCall) => {
      if (fnCall.fn === 'outlook-calendar/sync_now') {
        const outcome = await run('sync_now', fnCall.args);
        return outcome.status === 'done' ? { status: 'done', result: outcome.result } : { status: 'failed', error: { class: 'caller', message: JSON.stringify(outcome) } };
      }
      return kit.hub.fns.settle(fnCall) ?? { status: 'done', result: null };
    };
    graph.add(MAIN, { subject: 'Dentist', body: 'Bring the form.', start: utc(START + 2 * DAY), end: utc(START + 2 * DAY + 3_600_000) });
    graph.add(MAIN, { subject: 'Standup', start: utc(Date.parse('2026-12-14T09:00:00Z')), end: utc(Date.parse('2026-12-14T09:15:00Z')), recurrence: { pattern: { type: 'daily', interval: 1 }, range: { type: 'numbered', startDate: '2026-12-14', numberOfOccurrences: 3 } } });
    graph.add(MAIN, { subject: 'Long ago', start: utc(START - 500 * DAY), end: utc(START - 500 * DAY + 3_600_000) });
    graph.add(WORK, { subject: 'Retro', start: utc(START + DAY), end: utc(START + DAY + 3_600_000) });
  });
  afterEach(async () => {
    await kit.stop();
  });

  it('copies a calendar through calendarView/delta within the window, page after page', async () => {
    const card = await kit.hub.preview({ run: mintId('run'), fn: 'sync_on', args: { scopes: ['primary'] }, user: TEST_USER, connection });
    expect(JSON.stringify(card)).toContain('Keep a copy of your Outlook calendar events from tess@example.com, in: Calendar.');
    await call('sync_on', { scopes: ['primary'] });
    const after = Status.parse(await call('sync_now', {}));
    expect(after.syncs).toMatchObject([{ name: 'Calendar', items: 4, phase: 'up to date' }]);
    expect(titles()).toEqual(['Dentist', 'Standup', 'Standup', 'Standup']);
    expect(value(titled('Dentist'))).toMatchObject({ calendar: MAIN, syncing: true, accountId: connection.id });
    expect(graph.requests.filter((request) => request.path.endsWith('/calendarView/delta')).length).toBeGreaterThan(1);
  });

  it('follows the delta link: added, changed, deleted; ext kept', async () => {
    await call('sync_on', { scopes: ['primary'] });
    await call('sync_now', {});
    const dentist = titled('Dentist');
    kit.hub.data.save({ type: TYPE, id: dentist.id, value: Json.parse({ ...value(dentist), ext: { person: { tags: ['health'] } } }) });
    const stored = graph.events.find((event) => event.subject === 'Dentist');
    if (stored !== undefined) { stored.location = 'Main St'; }
    graph.events.splice(graph.events.findIndex((event) => event.subject === 'Standup'), 1);
    graph.add(MAIN, { subject: 'Lunch', start: utc(START + 3 * DAY), end: utc(START + 3 * DAY + 3_600_000) });
    now += 60_000;
    await call('sync_now', {});
    expect(titles()).toEqual(['Dentist', 'Lunch']);
    expect(titled('Dentist').id).toBe(dentist.id);
    expect(titled('Dentist').value).toMatchObject({ ext: { person: { tags: ['health'] } } });
    expect(JSON.stringify(titled('Dentist').value)).toContain('Main St');
  });

  it('reads times in the person\'s zone, across a daylight saving change, the instants unchanged', async () => {
    // Los Angeles springs forward on 14 March 2027: an event before it is -08:00, one after -07:00
    graph.add(MAIN, { subject: 'Before', start: utc(Date.parse('2027-03-13T17:00:00Z')), end: utc(Date.parse('2027-03-13T18:00:00Z')) });
    graph.add(MAIN, { subject: 'After', start: utc(Date.parse('2027-03-15T16:00:00Z')), end: utc(Date.parse('2027-03-15T17:00:00Z')) });
    const asLa = (fn: string, args: Json) => kit.hub.run(QualifiedName.parse(`outlook-calendar/${fn}`), args, {
      connection, run: kit.hub.runInfo(QualifiedName.parse(`outlook-calendar/${fn}`), { user: { ...TEST_USER, timeZone: 'America/Los_Angeles' } }),
    });
    done(await asLa('sync_on', { scopes: ['primary'] }));
    done(await asLa('sync_now', {}));
    const Times = z.object({ start: z.string(), at: z.number() }).loose();
    expect(Times.parse(titled('Before').value)).toMatchObject({ start: '2027-03-13T09:00:00-08:00', at: Date.parse('2027-03-13T17:00:00Z') });
    expect(Times.parse(titled('After').value)).toMatchObject({ start: '2027-03-15T09:00:00-07:00', at: Date.parse('2027-03-15T16:00:00Z') });
    expect(graph.requests.filter((request) => request.path.endsWith('/calendarView/delta')).every((request) => (request.prefer ?? '').includes('America/Los_Angeles'))).toBe(true);
  });

  it('copies everything again when the delta link expired, keeping ext', async () => {
    await call('sync_on', { scopes: ['primary'] });
    await call('sync_now', {});
    const dentist = titled('Dentist');
    kit.hub.data.save({ type: TYPE, id: dentist.id, value: Json.parse({ ...value(dentist), ext: { triage: { prep: true } } }) });
    graph.events.splice(graph.events.findIndex((event) => event.subject === 'Standup'), 1);
    graph.expireDeltas();
    now += 60_000;
    expect(Status.parse(await call('sync_now', {})).note).toContain('started over');
    expect(titles()).toEqual(['Dentist']);
    expect(value(titled('Dentist')).ext).toEqual({ triage: { prep: true } });
  });

  it('pauses, resumes, turns off into a frozen copy and deletes it', async () => {
    await call('sync_on', { scopes: ['primary', 'Work'] });
    await call('sync_now', {});
    expect(records()).toHaveLength(5);
    await call('sync_pause', { scopes: ['Work'] });
    graph.add(WORK, { subject: 'Planning', start: utc(START + 4 * DAY), end: utc(START + 4 * DAY + 3_600_000) });
    await call('sync_now', {});
    expect(titles()).not.toContain('Planning');
    await call('sync_resume', { scopes: ['Work'] });
    await call('sync_now', {});
    expect(titles()).toContain('Planning');
    await call('sync_off', { scopes: ['Work'] });
    expect(records().filter((record) => value(record).calendar === WORK).map((record) => value(record).syncing)).toEqual([false, false]);
    await call('sync_delete_records', { scopes: ['Work'] });
    expect(records().filter((record) => value(record).calendar === WORK)).toEqual([]);
    expect(records()).toHaveLength(4);
  });

  it('starts the background sync when due on a fake clock', async () => {
    await call('sync_on', { scopes: ['primary'], everyMinutes: 30 });
    kit.hub.kindFns = [{ fn: QualifiedName.parse(`outlook-calendar/${backgroundName(TEST_USER.id)}`), kind: QualifiedName.parse('outlook-calendar/sync'), owner: TEST_USER.id, title: 'Background sync', version: 1, payload: {}, removed: false, updatedAt: now }];
    await engine.tick();
    expect(kit.hub.starts).toHaveLength(1);
    const fn = QualifiedName.parse(`outlook-calendar/${backgroundName(TEST_USER.id)}`);
    done(await kit.hub.run(fn, {}, { kind: QualifiedName.parse('outlook-calendar/sync'), payload: {}, run: kit.hub.runInfo(fn) }));
    expect(records()).toHaveLength(4);
    now += 29 * 60_000;
    await engine.tick();
    expect(kit.hub.starts).toHaveLength(1);
    now += 60_000 + 1;
    await engine.tick();
    expect(kit.hub.starts).toHaveLength(2);
  });

  it('keeps several accounts apart', async () => {
    const other = connectionFor(mintId('connection'), 'tess@work.example');
    await call('sync_on', { scopes: ['primary'] });
    await call('sync_on', { scopes: ['Work'] }, other);
    await call('sync_now', {});
    await call('sync_now', {}, other);
    const all = Status.parse(await call('sync_status', {}));
    expect(all.syncs.map((one) => `${one.account}:${one.name}:${String(one.items)}`).sort()).toEqual(['tess@example.com:Calendar:4', 'tess@work.example:Work:1']);
    expect(records().filter((record) => value(record).accountId === other.id).map((record) => value(record).title)).toEqual(['Retro']);
  });

  it('waits out a throttled Graph, and keeps the problem when it stays throttled', async () => {
    await call('sync_on', { scopes: ['primary'] });
    graph.throttle(1, 2);
    await call('sync_now', {});
    expect(waits).toContain(2_000);
    expect(records()).toHaveLength(4);
    graph.throttle(100, 1);
    now += 60_000;
    const busy = Status.parse(await call('sync_now', {}));
    expect(busy.syncs[0]?.error).toContain('busy');
    graph.throttle(0, 1);
    now += 60 * 60_000;
    expect(Status.parse(await call('sync_now', {})).syncs[0]?.error).toBeUndefined();
  });
});
