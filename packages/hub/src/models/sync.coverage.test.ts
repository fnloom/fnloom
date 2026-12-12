/**
 * The daily model-list pull, the paths its main test leaves out: lists that aren't JSON, are in another format or miss
 * their date, a kept copy that's gone or unreadable, bodies cancelled when refused, a pull asked twice at once, a
 * rebuild that fails, a setting changed while running, and a daily tick that fails or runs after a stop.
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { ModelInfo } from '@aeye/ai';
import { ActorId, MODELS_FEED_DATA_OPTION, MODELS_FEED_OPTION } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { memoryLog, testStore } from '../testing.ts';
import { checkFeed, HubModelsSync, installedVersion, loadKeptModels, ModelCatalog, parseFeed, readCapped, type SyncTimers } from './sync.ts';

const ADMIN = ActorId.parse('act_admin');
const HUB = ActorId.parse('act_hub');
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PUBLIC = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const model = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  id, provider: 'openai', name: id, capabilities: new Set(['chat']), tier: 'efficient', pricing: { text: { input: 1, output: 2 } }, contextWindow: 1000, ...extra,
});

function served(models: readonly unknown[], generatedAt = '2026-12-06T05:00:00.000Z') {
  const bytes = Buffer.from(JSON.stringify({ format: 1, generatedAt, aeyeVersion: '0.14.0', models }, (_k, v: unknown) => v instanceof Set ? [...v] : v));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const signature = sign(null, Buffer.from(`aeye-models-v1:${sha256}`), privateKey).toString('base64');
  return { bytes, sha256, headers: { 'x-models-sha256': sha256, 'x-models-signature': signature } };
}

const LIST = served([model('gpt-a', { supportedParameters: new Set(['temperature', 'tools']) })]);

/** A response body that notes when it was cancelled. */
function cancellable(text: string, status: number, headers: Record<string, string> = {}) {
  const seen = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(Buffer.from(text)); },
    cancel() { seen.cancelled = true; },
  });
  return { response: new Response(status === 304 ? null : body, { status, headers }), body, seen };
}

function manualTimers() {
  const pending: Array<{ run: () => void; ms: number }> = [];
  const timers: SyncTimers = {
    set: (run, ms) => {
      const timer = { run, ms };
      pending.push(timer);
      return { clear: () => { const i = pending.indexOf(timer); if (i >= 0) pending.splice(i, 1); } };
    },
  };
  return { timers, pending };
}

async function setup(options: { fetch: typeof fetch; url?: string; reload?: () => Promise<void>; store?: Awaited<ReturnType<typeof testStore>> }) {
  const store = options.store ?? await testStore();
  let now = Date.parse('2026-12-06T15:00:00Z');
  const catalog = new ModelCatalog([model('gpt-b')], '0.14.0');
  const { timers, pending } = manualTimers();
  const { log, records } = memoryLog();
  const sync = new HubModelsSync({
    store, clock: () => now, log, catalog, timers, random: () => 0.5, publicKey: PUBLIC, fetch: options.fetch,
    env: { FNLOOM_MODELS_SYNC: 'on', FNLOOM_MODELS_URL: options.url ?? 'https://fnloom.test/api/models/v1' },
    reload: options.reload ?? (() => Promise.resolve()),
  });
  return { store, sync, catalog, pending, records, log, at: (ms: number) => { now = ms; } };
}

describe('reading a list', () => {
  it('restores the supported parameters as a set', () => {
    const checked = checkFeed(LIST.bytes, { sha256: LIST.sha256, signature: LIST.headers['x-models-signature'] }, PUBLIC);
    expect(checked.ok && checked.pulled.models[0]?.supportedParameters).toEqual(new Set(['temperature', 'tools']));
  });

  it('says why a list can\'t be read', () => {
    const why = (text: string) => { const parsed = parseFeed(text, 'x'); return parsed.ok ? '' : parsed.problem; };
    expect(why('{not json')).toBe('the list is not JSON');
    expect(why(JSON.stringify({ format: 2 }))).toMatch(/format this hub doesn't read/);
    expect(why('[1]')).toMatch(/format this hub doesn't read/);
    expect(why(JSON.stringify({ format: 1, generatedAt: '2026-12-06', models: [] }))).toMatch(/missing its date, version or models/);
    expect(why(JSON.stringify({ format: 1, generatedAt: 'someday', aeyeVersion: '1', models: [] }))).toBe('the list\'s date can\'t be read');
  });

  it('refuses a signature checked with a key it can\'t read', () => {
    const checked = checkFeed(LIST.bytes, { sha256: LIST.sha256, signature: LIST.headers['x-models-signature'] }, 'not a key');
    expect(checked.ok ? '' : checked.problem).toMatch(/signature does not verify/);
  });

  it('knows the installed @aeye/models version, and the catalog reports it or an unknown one', () => {
    const version = installedVersion();
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(new ModelCatalog([]).installedVersion).toBe(version);
    expect(new ModelCatalog([], undefined).installedVersion).toBeUndefined();
  });
});

describe('the body of a served list', () => {
  it('is cancelled when its length is over the cap, and empty when there is none', async () => {
    const { response, seen } = cancellable('x'.repeat(50), 200, { 'content-length': '50' });
    await expect(readCapped(response, 10)).rejects.toThrow(/larger than 0 MiB/);
    expect(seen.cancelled).toBe(true);
    expect((await readCapped(new Response(null), 10)).byteLength).toBe(0);
  });

  it('is cancelled when it grows over the cap as it streams', async () => {
    const seen = { cancelled: false };
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { sent += 1; c.enqueue(new Uint8Array(8)); }, cancel() { seen.cancelled = true; } });
    await expect(readCapped(new Response(body), 20)).rejects.toThrow(/larger than/);
    expect(seen.cancelled).toBe(true);
    expect(sent).toBeGreaterThanOrEqual(3);
  });
});

describe('the kept copy', () => {
  it('is missing (no row, or a row for another list) or unreadable: nothing changes, and it says so', async () => {
    const store = await testStore();
    const { log, records } = memoryLog();
    const catalog = new ModelCatalog([], '0.14.0');
    const copy = { sha256: 'abc', generatedAt: '2026-12-06T05:00:00.000Z', aeyeVersion: '0.14.0', models: 1, deprecated: 0 };
    await store.table('hubOptions').put({ key: MODELS_FEED_OPTION, value: { offset: 3, copy }, setBy: HUB, updatedAt: 1 });
    expect(await loadKeptModels(store, catalog, log)).toBe(false);
    expect(records.some((r) => r.msg === 'models.sync.kept-copy-missing')).toBe(true);
    // a copy whose bytes hash right but aren't a list
    const data = '{"format":9}';
    const sha256 = createHash('sha256').update(data).digest('hex');
    await store.table('hubOptions').put({ key: MODELS_FEED_OPTION, value: { offset: 3, copy: { ...copy, sha256 } }, setBy: HUB, updatedAt: 1 });
    await store.table('hubOptions').put({ key: MODELS_FEED_DATA_OPTION, value: { sha256, data }, setBy: HUB, updatedAt: 1 });
    expect(await loadKeptModels(store, catalog, log)).toBe(false);
    const format: unknown = expect.stringMatching(/format/);
    expect(records.find((r) => r.msg === 'models.sync.kept-copy-unreadable')).toMatchObject({ problem: format });
    expect(catalog.pulled).toBeUndefined();
  });
});

describe('a pull', () => {
  it('cancels the body of a refusal, takes a 304 for the kept copy, and names an unparsable source as given', async () => {
    const first = await setup({ fetch: () => Promise.resolve(new Response(LIST.bytes, { status: 200, headers: LIST.headers })) });
    await first.sync.syncNow(ADMIN);
    const second = await setup({ store: first.store, fetch: () => Promise.resolve(new Response(null, { status: 304 })) });
    expect((await second.sync.syncNow(ADMIN))).toMatchObject({ lastSuccessAt: Date.parse('2026-12-06T15:00:00Z') });
    const refusal = cancellable('down', 500);
    const s = await setup({ url: 'not a url', fetch: () => Promise.resolve(refusal.response) });
    const view = await s.sync.syncNow(ADMIN);
    expect(view.lastError).toBe('not a url answered 500');
    expect(refusal.seen.cancelled).toBe(true);
  });

  it('asked twice at once runs once', async () => {
    let asks = 0;
    let answer: (response: Response) => void = () => undefined;
    const s = await setup({ fetch: () => { asks += 1; return new Promise<Response>((resolve) => { answer = resolve; }); } });
    const a = s.sync.syncNow(ADMIN);
    const b = s.sync.syncNow(ADMIN);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await s.sync.view()).syncing).toBe(true);
    answer(new Response(LIST.bytes, { status: 200, headers: LIST.headers }));
    const [va, vb] = await Promise.all([a, b]);
    expect(asks).toBe(1);
    expect(va.using).toBe('pulled');
    expect(vb.syncing).toBe(false);
  });

  it('logs a failed rebuild of the hub AI and keeps the new list', async () => {
    const s = await setup({ fetch: () => Promise.resolve(new Response(LIST.bytes, { status: 200, headers: LIST.headers })), reload: () => Promise.reject(new Error('no providers')) });
    expect((await s.sync.syncNow(ADMIN)).using).toBe('pulled');
    expect(s.records.some((r) => r.msg === 'models.sync.reload-failed')).toBe(true);
  });
});

describe('the daily timer', () => {
  it('is rescheduled when the setting changes while running', async () => {
    const s = await setup({ fetch: () => Promise.resolve(new Response(LIST.bytes, { status: 200, headers: LIST.headers })) });
    await s.sync.start();
    await s.sync.pending;
    expect(s.pending).toHaveLength(1);
    const view = await s.sync.set({ enabled: false }, ADMIN);
    expect(view.enabled).toBe(false);
    expect(view.nextAt).toBeUndefined();
    // still one timer: the old one cleared, a new one set
    expect(s.pending).toHaveLength(1);
    s.sync.stop();
    expect(s.pending).toHaveLength(0);
    // stopped: a setting change sets no timer
    await s.sync.set({ enabled: true }, ADMIN);
    expect(s.pending).toHaveLength(0);
  });

  it('does nothing when it fires after a stop', async () => {
    let asks = 0;
    const s = await setup({ fetch: () => { asks += 1; return Promise.resolve(new Response(LIST.bytes, { status: 200, headers: LIST.headers })); } });
    await s.sync.start();
    await s.sync.pending;
    const timer = s.pending[0];
    s.sync.stop();
    timer?.run();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asks).toBe(1);
  });

  it('logs a tick that fails and schedules the next one at a new offset', async () => {
    const real = await testStore();
    let broken = false;
    // a store whose hub options can't be read once broken
    const store = new Proxy(real, {
      get(target, key, receiver): unknown {
        if (key !== 'table') { const value: unknown = Reflect.get(target, key, receiver); return value; }
        return (name: Parameters<typeof real.table>[0]) => {
          const table = real.table(name);
          if (!broken) return table;
          return new Proxy(table, { get: (t, k, r): unknown => { const value: unknown = k === 'get' ? () => Promise.reject(new Error('disk gone')) : Reflect.get(t, k, r); return value; } });
        };
      },
    });
    const s = await setup({ store, fetch: () => Promise.resolve(new Response(LIST.bytes, { status: 200, headers: LIST.headers })) });
    await s.sync.start();
    await s.sync.pending;
    const timer = s.pending[0];
    broken = true;
    timer?.run();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(s.records.find((r) => r.msg === 'models.sync.tick-failed')).toBeDefined();
    // the next tick is still scheduled
    expect(s.pending).toHaveLength(1);
    s.sync.stop();
  });

  it('loads a list another hub on the same data kept, and rebuilds, as its tick comes', async () => {
    let reloads = 0;
    const other = await setup({ fetch: () => Promise.resolve(new Response(LIST.bytes, { status: 200, headers: LIST.headers })) });
    const s = await setup({ store: other.store, fetch: () => Promise.reject(new Error('offline')), reload: () => { reloads += 1; return Promise.resolve(); } });
    s.at(Date.parse('2026-12-06T15:00:00Z'));
    await s.sync.set({ enabled: true }, ADMIN);
    await s.sync.start();
    await s.sync.pending;
    // the other hub pulls after this one started
    await other.sync.syncNow(ADMIN);
    expect(s.catalog.pulled).toBeUndefined();
    const timer = s.pending[0];
    timer?.run();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await s.sync.pending;
    expect(s.catalog.pulled?.sha256).toBe(LIST.sha256);
    expect(reloads).toBeGreaterThanOrEqual(1);
    s.sync.stop();
  });
});
