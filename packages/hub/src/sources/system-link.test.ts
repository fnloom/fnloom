/**
 * The system side of source kinds (`system-link.ts`): `sourceChanged` and `sourceToken` answer only for a source the
 * asking system watches (a missing sign-in becomes `CONNECTION_NEEDED`), and the live watches follow the sources set
 * to sync live: started for each live, unpaused source a system's kind can watch, started again when its location or
 * sign-in changes or a system comes or goes, stopped when it no longer should run, and a burst of changes syncs once.
 */
import { ApiError } from '@ayepi/core';
import { ActorId, ConnectionNeeded, InstanceName, ContextGroupId, DEFAULT_SOURCE_RULES, mintId, SourceDecide, SystemName, type ContextSourceRecord, type LinkSession, type ProviderToken, type SourceSyncStarted } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventBus } from '../bus.ts';
import { memoryLog, testStore } from '../testing.ts';
import type { SourceKinds } from './kinds.ts';
import type { SystemSourceKinds } from './system-kinds.ts';
import { sourcesLinkPlugin, watchLiveSources } from './system-link.ts';

const DRIVE = SystemName.parse('drive-files');
const ADA = ActorId.parse('act_ada');
const LINK: LinkSession = { system: DRIVE, instance: InstanceName.parse('main'), boot: 'b1' };
const TOKEN: ProviderToken = { token: 'at-1', provider: 'google', account: 'ada@example.com' };

/** A stand-in holding only the members the code under test uses. */
function standIn<T>(value: unknown): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a fake with only the members the watches read and call
  return value as T;
}

function source(over: Partial<ContextSourceRecord> = {}): ContextSourceRecord {
  return {
    id: mintId('contextSource'), name: 'Docs', group: ContextGroupId.parse('docs'), owner: ADA, kind: 'google-drive', location: { folder: 'f1' }, connection: 'con_1',
    schedule: { mode: 'live', fallbackMinutes: 60 }, rules: DEFAULT_SOURCE_RULES, decide: SourceDecide.parse({}), personalData: 'hold', state: 'idle', version: 0,
    createdBy: ADA, createdAt: 0, updatedAt: 0, ...over,
  };
}

/** A link plugin's handlers by endpoint, as the hub's link server mounts them (the plugin's own implementation). */
function handlersOf(linkPlugin: unknown): Record<string, (payload: unknown) => Promise<unknown>> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin's runtime, as `@ayepi/plugin`'s host reads it
  const runtime = linkPlugin as { __implement(ctx: unknown): { __bag: { handlers: Map<string, (payload: unknown) => Promise<unknown>> } } };
  return Object.fromEntries(runtime.__implement({}).__bag.handlers);
}

describe('the sources link endpoints', () => {
  async function rig(watchToken: (system: SystemName, record: ContextSourceRecord) => Promise<ProviderToken>) {
    const store = await testStore();
    const watched = source();
    await store.table('contextSources').put(watched);
    const kinds = { changed: (system: SystemName, id: string) => system === DRIVE && id === watched.id, watchToken };
    const h = handlersOf(sourcesLinkPlugin({ kinds: standIn<SystemSourceKinds>(kinds), store }));
    const call = async (endpoint: string, data: unknown): Promise<unknown> => h[endpoint]?.({ data, link: LINK });
    return { watched, call };
  }

  it('take a change only for a watched source', async () => {
    const { watched, call } = await rig(() => Promise.resolve(TOKEN));
    await expect(call('sourceChanged', { source: watched.id })).resolves.toBeUndefined();
    await expect(call('sourceChanged', { source: 'src_other' })).rejects.toSatisfy((e) => e instanceof ApiError && e.status === 404);
  });

  it('give a watching system a fresh token, and say when the source needs signing in', async () => {
    const tokens = await rig((system, record) => Promise.resolve({ ...TOKEN, account: `${system}:${record.name}` }));
    await expect(tokens.call('sourceToken', { source: tokens.watched.id })).resolves.toMatchObject({ token: 'at-1', account: 'drive-files:Docs' });
    await expect(tokens.call('sourceToken', { source: mintId('contextSource') })).rejects.toSatisfy((e) => e instanceof ApiError && e.status === 404);
    const signIn = await rig(() => Promise.reject(new ConnectionNeeded('Connect Drive again.')));
    await expect(signIn.call('sourceToken', { source: signIn.watched.id })).rejects.toSatisfy((e) => e instanceof ApiError && e.status === 401 && e.message.includes('Connect Drive again.'));
    const broken = await rig(() => Promise.reject(new Error('the system is down')));
    await expect(broken.call('sourceToken', { source: broken.watched.id })).rejects.toThrow('the system is down');
  });
});

describe('live watches', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); });
  afterEach(() => { vi.useRealTimers(); });

  async function rig(options: { refresh?: () => Promise<void> } = {}) {
    const store = await testStore();
    const { log, records } = memoryLog();
    const started: string[] = [];
    const stopped: string[] = [];
    const notify = new Map<string, () => void>();
    const refresh = vi.fn(options.refresh ?? (() => Promise.resolve()));
    const kinds = standIn<SystemSourceKinds>({ refresh });
    const sourceKinds = standIn<SourceKinds>({
      get: (kind: string) => (kind === 'google-drive'
        ? { system: DRIVE, watch: (record: ContextSourceRecord, changed: () => void) => { started.push(record.id); notify.set(record.id, changed); return () => { stopped.push(record.id); }; } }
        : kind === 'zip' ? { system: undefined } : undefined),
    });
    const syncs: string[] = [];
    let failSync = false;
    const sources = {
      sync: (args: { source: string }, who: { actor: ActorId }, how: { scheduled: boolean }) => {
        expect(who.actor).toBe(ADA);
        expect(how.scheduled).toBe(true);
        syncs.push(args.source);
        return failSync ? Promise.reject(new Error('busy')) : Promise.resolve(standIn<SourceSyncStarted>({}));
      },
    };
    const subscribers = new Map<string, () => void>();
    const bus = { subscribe: (event: string, fn: () => void) => { subscribers.set(event, fn); return () => { subscribers.delete(event); }; } };
    const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0); };
    return {
      store, records, started, stopped, notify, refresh, syncs, subscribers, settle, setFail: (on: boolean) => { failSync = on; },
      start: () => watchLiveSources({ kinds, sourceKinds, sources, store, bus: standIn<Pick<EventBus, 'subscribe'>>(bus), log }),
    };
  }

  it('watch each live source a system’s kind can watch, and sync once after a burst of changes settles', async () => {
    const r = await rig();
    const live = source();
    await r.store.table('contextSources').putAll([
      live, source({ schedule: { mode: 'manual' } }), source({ paused: { why: 'budget', by: ADA, at: 1 } }), source({ kind: 'zip' }), source({ kind: 'dropbox' }),
    ]);
    const stop = r.start();
    await r.settle();
    expect(r.refresh).toHaveBeenCalledTimes(1);
    expect(r.started).toEqual([live.id]);
    // three changes in a burst: one sync, after it settles
    r.notify.get(live.id)?.();
    r.notify.get(live.id)?.();
    await vi.advanceTimersByTimeAsync(10_000);
    r.notify.get(live.id)?.();
    expect(r.syncs).toEqual([]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(r.syncs).toEqual([live.id]);
    // a sync that can't run is left for the next change, and said so
    r.setFail(true);
    r.notify.get(live.id)?.();
    await vi.advanceTimersByTimeAsync(30_000);
    await r.settle();
    expect(r.syncs).toEqual([live.id, live.id]);
    expect(r.records.some((one) => one.msg === 'sources.live.sync-skipped')).toBe(true);
    // a change pending at stop never syncs; every watch stops
    r.notify.get(live.id)?.();
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.syncs).toHaveLength(2);
    expect(r.stopped).toEqual([live.id]);
    expect(r.subscribers.size).toBe(0);
  });

  it('start a watch again when its location changes, stop it when its source is paused, and start every watch again when a system comes or goes', async () => {
    const r = await rig();
    const live = source();
    await r.store.table('contextSources').put(live);
    const stop = r.start();
    await r.settle();
    expect(r.started).toEqual([live.id]);
    // the periodic check: nothing changed, nothing restarts
    await vi.advanceTimersByTimeAsync(60_000);
    await r.settle();
    expect(r.started).toEqual([live.id]);
    // a new folder: watched again from the new one
    await r.store.table('contextSources').put({ ...live, location: { folder: 'f2' } });
    await vi.advanceTimersByTimeAsync(60_000);
    await r.settle();
    expect(r.stopped).toEqual([live.id]);
    expect(r.started).toEqual([live.id, live.id]);
    // a system came or went: every watch starts again, the kinds read first
    r.subscribers.get('system.status')?.();
    await r.settle();
    expect(r.started).toHaveLength(3);
    expect(r.refresh).toHaveBeenCalledTimes(2);
    r.subscribers.get('catalog.changed')?.();
    r.subscribers.get('capabilities.changed')?.();
    await r.settle();
    expect(r.refresh).toHaveBeenCalledTimes(4);
    expect(r.started).toHaveLength(3);
    // paused: its watch stops
    await r.store.table('contextSources').put({ ...live, location: { folder: 'f2' }, paused: { why: 'budget', by: ADA, at: 1 } });
    await vi.advanceTimersByTimeAsync(60_000);
    await r.settle();
    expect(r.stopped).toHaveLength(3);
    stop();
    // after the stop, nothing is checked again
    r.refresh.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(r.refresh).not.toHaveBeenCalled();
  });

  it('say so when a check fails, and go on checking', async () => {
    let fail = true;
    const r = await rig({ refresh: () => (fail ? Promise.reject(new Error('no systems')) : Promise.resolve()) });
    await r.store.table('contextSources').put(source());
    const stop = r.start();
    await r.settle();
    expect(r.records.some((one) => one.msg === 'sources.live.check-failed')).toBe(true);
    expect(r.started).toEqual([]);
    fail = false;
    r.subscribers.get('catalog.changed')?.();
    await r.settle();
    expect(r.started).toHaveLength(1);
    stop();
  });
});
