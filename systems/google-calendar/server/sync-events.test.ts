/**
 * The SDK sync engine's events (`syncEvents`, `@fnloom/sdk/sync`), driven through a real sync system (Google Calendar
 * over its fake API and the fake hub), whose contract spreads the shared set into its events: a
 * pass emits `sync.pass_completed` only when it changed something, an expired cursor `sync.restarted`, a failing
 * service `sync.failed`, a full person's copy `sync.storage_full`, and turning syncs on and pausing them their own.
 * The system declares them beside the calendar kit's own (`events.test.ts`).
 */
import { readFileSync } from 'node:fs';
import { QualifiedName, SystemPackageManifest, mintId, type ConnectionId, type Json, type OutcomeWire, type RunConnection } from '@fnloom/core';
import { syncMigrations } from '@fnloom/sdk/server/sync';
import { TEST_USER } from '@fnloom/sdk/server/testing';
import { syncEvents } from '@fnloom/sdk/sync';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { googleCalendar } from '../shared/index.ts';
import { calendarEnv } from './env.ts';
import { FakeGoogleApi } from './fake.ts';
import { GoogleProblem } from './google.ts';
import { createCalendarImpl } from './impl.ts';

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));
const START = Date.parse('2026-12-11T12:00:00Z');
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

/** The calendar contract, which spreads the sync engine's events into its own. */
const withSyncEvents = googleCalendar;

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

describe('the sync engine\'s events', () => {
  let kit: TestSystem<'google-calendar', typeof withSyncEvents['defs']>;
  let google: FakeGoogleApi;
  let now: number;
  let connection: RunConnection;

  const run = (fn: string, args: Json) => kit.hub.run(QualifiedName.parse(`google-calendar/${fn}`), args, { connection });
  const call = async (fn: string, args: Json): Promise<Json> => done(await run(fn, args));
  const emitted = (name: string) => kit.hub.emitted(`google-calendar/${name}`).map((emit) => emit.payload);

  async function start(config: Json = {}): Promise<void> {
    const impl = createCalendarImpl({ settings: calendarEnv.parse(), api: google, now: () => now, syncTick: 0 });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the same implementation: the contract only adds events, which need none
    kit = await testHub(withSyncEvents, impl as never, { config, serve: { store: { migrations: syncMigrations }, version: packageManifest.version } });
    kit.hub.onCall = async (fnCall) => {
      if (fnCall.fn === 'google-calendar/sync_now') {
        const outcome = await run('sync_now', fnCall.args);
        return outcome.status === 'done' ? { status: 'done', result: outcome.result } : { status: 'failed', error: { class: 'caller', message: JSON.stringify(outcome) } };
      }
      return kit.hub.fns.settle(fnCall) ?? { status: 'done', result: null };
    };
  }

  beforeEach(async () => {
    now = START;
    google = new FakeGoogleApi();
    const token = (await google.exchange({ clientId: 'c', clientSecret: 's' }, 'good-code')).access_token;
    const id: ConnectionId = mintId('connection');
    const account = { id, label: 'tess@example.com', isDefault: true, status: 'connected' as const };
    connection = { id, owner: TEST_USER.id, credentials: { token, provider: 'google', expiresAt: START + 365 * DAY }, settings: {}, account, accounts: [account] };
    google.add('primary', { summary: 'Dentist', start: { dateTime: iso(START + 2 * DAY) }, end: { dateTime: iso(START + 2 * DAY + 3_600_000) } });
    google.add('primary', { summary: 'Retro', start: { dateTime: iso(START + DAY) }, end: { dateTime: iso(START + DAY + 3_600_000) } });
  });
  afterEach(async () => { await kit.stop(); });

  it('emits a pass only when it changed something, with its counts, for the scope\'s owner', async () => {
    await start();
    await call('sync_on', { scopes: ['primary'] });
    expect(emitted('sync.turned_on')).toEqual([{ person: TEST_USER.id, account: 'tess@example.com', scope: 'tess@example.com', by: TEST_USER.id }]);
    await call('sync_now', {});
    expect(emitted('sync.pass_completed')).toEqual([expect.objectContaining({ person: TEST_USER.id, phase: 'full', added: 2, changed: 0, removed: 0, items: 2 })]);
    now += 60_000;
    await call('sync_now', {});
    // nothing changed at the service: no event
    expect(emitted('sync.pass_completed')).toHaveLength(1);
    const kept = google.stored.get('primary') ?? [];
    const dentist = kept.find((one) => one.summary === 'Dentist');
    if (dentist !== undefined) { dentist.location = 'Main St'; }
    now += 60_000;
    await call('sync_now', {});
    expect(emitted('sync.pass_completed').at(-1)).toMatchObject({ phase: 'delta', added: 0, changed: 1, removed: 0 });
    await call('sync_pause', {});
    expect(emitted('sync.paused')).toHaveLength(1);
  });

  it('emits a restart when the cursor expired, and a failure when the service fails', async () => {
    await start();
    await call('sync_on', { scopes: ['primary'] });
    await call('sync_now', {});
    google.expireSyncTokens();
    now += 60_000;
    await call('sync_now', {});
    expect(emitted('sync.restarted')).toHaveLength(1);
    expect(emitted('sync.restarted')[0]).toMatchObject({ why: 'the service no longer knew its cursor (it had expired)' });
    google.changes = () => Promise.reject(new GoogleProblem('busy', 'Google is busy (429).'));
    now += 60 * 60_000;
    await call('sync_now', {});
    expect(emitted('sync.failed')).toHaveLength(1);
    expect(emitted('sync.failed')[0]).toMatchObject({ error: 'Google is busy (429).' });
    expect(typeof emitted('sync.failed')[0]?.['retryIn']).toBe('number');
  });

  it('emits when a person\'s copy reaches the storage limit, keyed so the hub keeps one per copy', async () => {
    await start({ syncMaxMegabytes: 1 });
    for (let n = 0; n < 80; n += 1) {
      google.add('primary', { summary: `Long ${String(n)}`, description: 'x'.repeat(30_000), start: { dateTime: iso(START + (n + 3) * DAY) }, end: { dateTime: iso(START + (n + 3) * DAY + 3_600_000) } });
    }
    google.add('work', { summary: 'Standup', start: { dateTime: iso(START + DAY) }, end: { dateTime: iso(START + DAY + 3_600_000) } });
    await call('sync_on', { scopes: ['primary'], keep: 'notes' });
    await call('sync_now', {});
    // the person's copy is past 1 MB (while it copies, and for a second calendar): it copies nothing more
    await call('sync_on', { scopes: ['work'], keep: 'notes' });
    await call('sync_now', {});
    const full = kit.hub.emitted('google-calendar/sync.storage_full');
    expect(full.map((emit) => emit.payload['scope'])).toContain('Work');
    expect(full.every((emit) => emit.payload['limit'] === 1_048_576 && emit.dedupe?.includes(':full:') === true)).toBe(true);
    // each scope's full copy has one key: the hub keeps one event of the passes that hit the limit
    const keys = new Map(full.map((emit) => [emit.payload['scope'], emit.dedupe]));
    expect(full.every((emit) => keys.get(emit.payload['scope']) === emit.dedupe)).toBe(true);
  });

  it('emits nothing of the sync events an admin turned off', async () => {
    const impl = createCalendarImpl({ settings: calendarEnv.parse(), api: google, now: () => now, syncTick: 0 });
    const plainKit = await testHub(googleCalendar, impl, { config: {}, serve: { store: { migrations: syncMigrations }, version: packageManifest.version } });
    try {
      plainKit.hub.onCall = (fnCall) => Promise.resolve(plainKit.hub.fns.settle(fnCall) ?? { status: 'done', result: null });
      await plainKit.hub.setEventsOn(Object.fromEntries(Object.keys(syncEvents).map((name) => [name, false])));
      done(await plainKit.hub.run(QualifiedName.parse('google-calendar/sync_on'), { scopes: ['primary'] }, { connection }));
      done(await plainKit.hub.run(QualifiedName.parse('google-calendar/sync_now'), {}, { connection }));
      expect(plainKit.hub.emits).toEqual([]);
    } finally {
      await plainKit.stop();
    }
    await start();
  });
});
