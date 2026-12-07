import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { ModelInfo } from '@aeye/ai';
import { ActorId, MODELS_FEED_DATA_OPTION, MODELS_FEED_OPTION } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { deprecationOf } from '../execution/ai.ts';
import { memoryLog, testStore } from '../testing.ts';
import { checkFeed, compareVersions, HubModelsSync, inWindow, loadKeptModels, mergeModels, ModelCatalog, nextPullAt, parseFeed, pickOffset, readCapped, type SyncTimers } from './sync.ts';

const ADMIN = ActorId.parse('act_admin');
const URL = 'https://fnloom.test/api/models/v1';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PUBLIC = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const model = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  id, provider: 'openai', name: id, capabilities: new Set(['chat']), tier: 'efficient', pricing: { text: { input: 1, output: 2 } }, contextWindow: 1000, ...extra,
});

/** A served list: its bytes and the headers fnloom.com sends with it. */
function served(models: readonly ModelInfo[], aeyeVersion = '0.14.0', generatedAt = '2026-12-06T05:00:00.000Z') {
  const bytes = Buffer.from(JSON.stringify({ format: 1, generatedAt, aeyeVersion, commit: 'abc', counts: {}, models }, (_k, v: unknown) => v instanceof Set ? [...v] : v));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const signature = sign(null, Buffer.from(`aeye-models-v1:${sha256}`), privateKey).toString('base64');
  return { bytes, sha256, headers: { 'x-models-sha256': sha256, 'x-models-signature': signature, 'x-models-key-id': 'aeye-models-2026-12', etag: `"${sha256}"` } };
}

const INSTALLED = [model('gpt-a', { name: 'A (installed)' }), model('gpt-b')];
const A_PULLED = model('gpt-a', { name: 'A (pulled)', pricing: { text: { input: 0.5, output: 1 } } });
const GONE = model('gpt-gone', { metadata: { lifecycle: 'deprecated', missingSince: '2026-12-01' } });
const PULLED = [A_PULLED, model('gpt-new'), GONE];

/** A check's problem, or '' when it passed. */
const problem = (checked: ReturnType<typeof checkFeed>): string => (checked.ok ? '' : checked.problem);

/** A fetch that answers from the request's headers. */
const answering = (answer: (headers: Headers) => Promise<Response>): typeof fetch => (_input, init) => answer(new Headers(init?.headers));

describe('the model catalog', () => {
  it('takes a pulled list over the installed one, model by model', () => {
    const merged = mergeModels(INSTALLED, PULLED);
    expect(merged.map((m) => `${m.id}:${m.name}`).sort()).toEqual(['gpt-a:A (pulled)', 'gpt-b:gpt-b', 'gpt-gone:gpt-gone', 'gpt-new:gpt-new']);
  });

  it('uses the newer list: a pulled list from an older @aeye/models is set aside', () => {
    const catalog = new ModelCatalog(INSTALLED, '0.15.0');
    const older = served(PULLED, '0.14.0');
    const old = checkFeed(older.bytes, headersOf(older), PUBLIC);
    if (!old.ok) throw new Error(old.problem);
    expect(catalog.use(old.pulled)).toBe(false);
    expect(catalog.pulled).toBeUndefined();
    expect(catalog.list().map((m) => m.name)).toContain('A (installed)');
    const same = checkFeed(served(PULLED, '0.15.0').bytes, headersOf(served(PULLED, '0.15.0')), PUBLIC);
    if (!same.ok) throw new Error(same.problem);
    expect(catalog.use(same.pulled)).toBe(true);
    expect(catalog.list().find((m) => m.id === 'gpt-a')?.name).toBe('A (pulled)');
    // the same list again changes nothing
    expect(catalog.use(same.pulled)).toBe(false);
  });

  it('compares versions', () => {
    expect(compareVersions('0.14.0', '0.15.0')).toBeLessThan(0);
    expect(compareVersions('1.2.10', '1.2.9')).toBeGreaterThan(0);
    expect(compareVersions('0.14.0', '0.14.0')).toBe(0);
  });

  it('marks deprecated models for the pickers', () => {
    expect(deprecationOf(GONE)).toEqual({ deprecated: true, deprecatedSince: '2026-12-01' });
    expect(deprecationOf(model('x', { metadata: { lifecycle: 'deprecated' } }))).toEqual({ deprecated: true });
    expect(deprecationOf(A_PULLED)).toEqual({});
  });
});

function headersOf(s: ReturnType<typeof served>) {
  return { sha256: s.headers['x-models-sha256'], signature: s.headers['x-models-signature'], keyId: s.headers['x-models-key-id'] };
}

describe('checking a served list', () => {
  const good = served(PULLED);

  it('takes a list whose checksum and signature match, with sets restored', () => {
    const checked = checkFeed(good.bytes, headersOf(good), PUBLIC);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.pulled.models).toHaveLength(3);
      expect(checked.pulled.models[0]?.capabilities).toBeInstanceOf(Set);
      expect(checked.pulled.aeyeVersion).toBe('0.14.0');
    }
  });

  it('refuses a damaged, unsigned, forged or unknown-key list', () => {
    const damaged = Buffer.from(good.bytes.toString().replace('gpt-new', 'gpt-bad'));
    expect(problem(checkFeed(damaged, headersOf(good), PUBLIC))).toMatch(/damaged/);
    expect(problem(checkFeed(good.bytes, { sha256: good.sha256 }, PUBLIC))).toMatch(/without its signature/);
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(problem(checkFeed(good.bytes, headersOf(good), other))).toMatch(/signature does not verify/);
    expect(problem(checkFeed(good.bytes, { ...headersOf(good), keyId: 'someone-else' }, PUBLIC))).toMatch(/key this hub doesn't know/);
    expect(problem(checkFeed(served([]).bytes, headersOf(served([])), PUBLIC))).toMatch(/no models/);
  });
});

describe('the daily pull\'s schedule', () => {
  const newYork = (at: number) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(at));

  it('runs between 4 and 7am Eastern, at the hub\'s offset, in winter and summer', () => {
    const winter = Date.parse('2026-12-06T12:00:00Z'); // 7am EST
    expect(newYork(nextPullAt(winter, 0))).toBe('12/07/2026, 04:00');
    expect(newYork(nextPullAt(winter, 179))).toBe('12/07/2026, 06:59');
    const summer = Date.parse('2026-07-01T06:00:00Z'); // 2am EDT: today's window is still ahead
    expect(newYork(nextPullAt(summer, 90))).toBe('07/01/2026, 05:30');
  });

  it('follows the daylight saving changes', () => {
    expect(newYork(nextPullAt(Date.parse('2026-03-08T05:00:00Z'), 30))).toBe('03/08/2026, 04:30'); // spring forward night
    expect(newYork(nextPullAt(Date.parse('2026-11-01T04:30:00Z'), 30))).toBe('11/01/2026, 04:30'); // fall back night
  });

  it('spreads hubs over the window', () => {
    expect(pickOffset(() => 0)).toBe(0);
    expect(pickOffset(() => 0.9999)).toBe(179);
    expect(pickOffset(() => 0.5)).toBe(90);
  });
});

/** Timers that only run when a test says so. */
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

async function setup(options: { fetch: typeof fetch; now?: number; env?: 'on' | 'off'; store?: Awaited<ReturnType<typeof testStore>>; reload?: () => Promise<void>; maxBytes?: number }) {
  const store = options.store ?? await testStore();
  let now = options.now ?? Date.parse('2026-12-06T15:00:00Z');
  let reloads = 0;
  const catalog = new ModelCatalog(INSTALLED, '0.14.0');
  const { timers, pending } = manualTimers();
  const { log, records } = memoryLog();
  const sync = new HubModelsSync({
    store, clock: () => now, log, catalog, timers, random: () => 0.5, publicKey: PUBLIC, fetch: options.fetch,
    env: { FNLOOM_MODELS_SYNC: options.env ?? 'on', FNLOOM_MODELS_URL: URL },
    reload: () => { reloads += 1; return options.reload?.() ?? Promise.resolve(); },
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  });
  return { store, sync, catalog, pending, records, log, reloads: () => reloads, advance: (ms: number) => { now += ms; }, at: (ms: number) => { now = ms; } };
}

/** A fetch that answers with the list, a 304 for its own ETag, and counts the asks. */
function serving(list = served(PULLED)) {
  const asks: Array<Record<string, string>> = [];
  const fetcher = answering((headers) => {
    asks.push(Object.fromEntries(headers.entries()));
    if (headers.get('if-none-match') === `"${list.sha256}"`) return Promise.resolve(new Response(null, { status: 304 }));
    return Promise.resolve(new Response(list.bytes, { status: 200, headers: list.headers }));
  });
  return { fetcher, asks };
}

describe('the daily pull', () => {
  it('pulls on first start, keeps the list, rebuilds the hub AI and shows when it was updated', async () => {
    const { fetcher, asks } = serving();
    const { sync, catalog, reloads, pending } = await setup({ fetch: fetcher });
    await sync.start();
    await sync.pending;
    expect(asks).toHaveLength(1);
    expect(reloads()).toBe(1);
    expect(catalog.list().find((m) => m.id === 'gpt-a')?.name).toBe('A (pulled)');
    const view = await sync.view();
    expect(view).toMatchObject({ enabled: true, using: 'pulled', stale: false, models: 4, deprecated: 1, generatedAt: '2026-12-06T05:00:00.000Z', syncing: false });
    expect(view.lastError).toBeUndefined();
    // the next pull is in tomorrow's window, at this hub's offset (90 minutes: 5:30am)
    expect(view.nextAt).toBe(Date.parse('2026-12-07T10:30:00.000Z'));
    expect(pending).toHaveLength(1);
    sync.stop();
  });

  it('loads the kept list on restart without asking fnloom.com within a day, and asks again after one', async () => {
    const first = serving();
    const a = await setup({ fetch: first.fetcher });
    await a.sync.start();
    await a.sync.pending;
    a.sync.stop();

    const again = serving();
    const b = await setup({ fetch: again.fetcher, store: a.store, now: Date.parse('2026-12-06T20:00:00Z') });
    await b.sync.start();
    await b.sync.pending;
    await b.sync.rebuilding;
    expect(again.asks).toHaveLength(0);
    expect(b.catalog.pulled?.sha256).toBe(served(PULLED).sha256);
    expect(b.reloads()).toBe(1);
    b.sync.stop();

    const later = serving();
    const c = await setup({ fetch: later.fetcher, store: a.store, now: Date.parse('2026-12-08T20:00:00Z') });
    await c.sync.start();
    await c.sync.pending;
    // asked with the kept list's ETag: nothing new, and the pull counts as worked, but the list itself is two days old
    expect(later.asks).toHaveLength(1);
    expect(later.asks[0]?.['if-none-match']).toBe(`"${served(PULLED).sha256}"`);
    const view = await c.sync.view();
    expect(view).toMatchObject({ stale: true, using: 'pulled', lastSuccessAt: Date.parse('2026-12-08T20:00:00Z') });
    expect(view.lastError).toBeUndefined();
    c.sync.stop();
  });

  it('keeps the last good list and warns when fnloom.com can\'t be reached or sends a bad list', async () => {
    const good = serving();
    const a = await setup({ fetch: good.fetcher });
    await a.sync.start();
    await a.sync.pending;
    a.sync.stop();

    const down = answering(() => Promise.reject(new Error('getaddrinfo ENOTFOUND')));
    const b = await setup({ fetch: down, store: a.store, now: Date.parse('2026-12-08T20:00:00Z') });
    await b.sync.start();
    await b.sync.pending;
    const view = await b.sync.view();
    expect(view).toMatchObject({ stale: true, using: 'pulled' });
    expect(view.lastError).toMatch(/Couldn't reach fnloom\.test: getaddrinfo ENOTFOUND/);
    expect(b.catalog.list().find((m) => m.id === 'gpt-a')?.name).toBe('A (pulled)');

    // a list that doesn't verify is refused the same way
    const bad = served(PULLED);
    const forged = answering(() => Promise.resolve(new Response(bad.bytes, { status: 200, headers: { ...bad.headers, 'x-models-signature': Buffer.alloc(64).toString('base64') } })));
    const c = await setup({ fetch: forged, store: a.store, now: Date.parse('2026-12-08T21:00:00Z') });
    expect((await c.sync.syncNow(ADMIN)).lastError).toMatch(/refused: the list's signature does not verify/);

    // and a server with no list yet
    const empty = answering(() => Promise.resolve(new Response('{}', { status: 503 })));
    const d = await setup({ fetch: empty });
    const noList = await d.sync.syncNow(ADMIN);
    expect(noList).toMatchObject({ using: 'installed', stale: true });
    expect(noList.lastError).toMatch(/answered 503 \(no list yet\)/);
    // a pull that works clears the warning
    d.sync.stop();
    const e = await setup({ fetch: good.fetcher, store: d.store });
    expect((await e.sync.syncNow(ADMIN)).lastError).toBeUndefined();
  });

  it('does nothing on start when an admin turned it off, still syncs on request, and env off wins', async () => {
    const { fetcher, asks } = serving();
    const a = await setup({ fetch: fetcher });
    await a.sync.set({ enabled: false }, ADMIN);
    await a.sync.start();
    await a.sync.pending;
    expect(asks).toHaveLength(0);
    const off = await a.sync.view();
    expect(off).toMatchObject({ enabled: false, envOff: false, using: 'installed' });
    expect(off.nextAt).toBeUndefined();
    expect(await a.sync.syncNow(ADMIN)).toMatchObject({ using: 'pulled' });
    expect(asks).toHaveLength(1);
    a.sync.stop();

    const b = await setup({ fetch: fetcher, env: 'off' });
    await b.sync.start();
    expect(await b.sync.view()).toMatchObject({ enabled: false, envOff: true });
    // Sync now is refused too: the operator turned every pull off
    await expect(b.sync.syncNow(ADMIN)).rejects.toMatchObject({ status: 409 });
    expect(asks).toHaveLength(1);
    b.sync.stop();
  });

  it('pulls when the daily time comes, unless another hub on the same data just did', async () => {
    const { fetcher, asks } = serving();
    const a = await setup({ fetch: fetcher });
    await a.sync.start();
    await a.sync.pending;
    expect(asks).toHaveLength(1);
    // the timer fires next morning: the last pull was hours ago, so it asks (with the ETag)
    const timer = () => { const next = a.pending[0]; if (next === undefined) throw new Error('nothing scheduled'); return next; };
    const fire = async (ms: number) => {
      a.advance(ms);
      timer().run();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await a.sync.pending;
    };
    await fire(timer().ms);
    expect(asks).toHaveLength(2);
    expect(asks[1]?.['if-none-match']).toBe(`"${served(PULLED).sha256}"`);
    expect(a.pending).toHaveLength(1);
    // fired again right after (another hub on the same data, or this one, pulled a moment ago): it doesn't ask
    await fire(0);
    expect(asks).toHaveLength(2);
    a.sync.stop();
  });
});

describe('the review fixes', () => {
  const pulledOf = (s: ReturnType<typeof served>) => {
    const checked = checkFeed(s.bytes, headersOf(s), PUBLIC);
    if (!checked.ok) throw new Error(checked.problem);
    return checked.pulled;
  };

  it('refuses a list made before the one in use, even when the installed version is unknown', () => {
    const catalog = new ModelCatalog(INSTALLED, undefined);
    const newer = pulledOf(served(PULLED, '0.14.0', '2026-12-06T05:00:00.000Z'));
    const older = pulledOf(served([A_PULLED], '0.14.0', '2026-12-05T05:00:00.000Z'));
    expect(catalog.use(newer)).toBe(true);
    expect(catalog.older(older)).toMatch(/before the list in use/);
    expect(catalog.use(older)).toBe(false);
    expect(catalog.pulled?.sha256).toBe(newer.sha256);
  });

  it('refuses an older list from fnloom.com and keeps the copy it has', async () => {
    const a = await setup({ fetch: serving().fetcher });
    await a.sync.syncNow(ADMIN);
    const older = served([A_PULLED], '0.14.0', '2026-12-01T05:00:00.000Z');
    const b = await setup({ fetch: answering(() => Promise.resolve(new Response(older.bytes, { status: 200, headers: older.headers }))), store: a.store });
    await b.sync.start();
    await b.sync.rebuilding;
    const view = await b.sync.syncNow(ADMIN);
    expect(view.lastError).toMatch(/refused: it was made 2026-12-01/);
    expect(view.generatedAt).toBe('2026-12-06T05:00:00.000Z');
    const data = await a.store.table('hubOptions').get(MODELS_FEED_DATA_OPTION);
    expect(data?.key === MODELS_FEED_DATA_OPTION ? data.value.sha256 : '').toBe(served(PULLED).sha256);
    b.sync.stop();
  });

  it('judges staleness by the list\'s own date', async () => {
    const old = served(PULLED, '0.14.0', '2026-12-04T05:00:00.000Z');
    const s = await setup({ fetch: answering(() => Promise.resolve(new Response(old.bytes, { status: 200, headers: old.headers }))) });
    const view = await s.sync.syncNow(ADMIN);
    // pulled just now, but the list itself is two days old
    expect(view).toMatchObject({ using: 'pulled', stale: true, generatedAt: '2026-12-04T05:00:00.000Z', lastSuccessAt: Date.parse('2026-12-06T15:00:00Z') });
  });

  it('caps the body: by its content-length, and as it streams', async () => {
    const big = new Response('x'.repeat(100), { headers: { 'content-length': '100' } });
    await expect(readCapped(big, 10)).rejects.toThrow(/larger than/);
    const stream = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(8)); c.close(); } });
    await expect(readCapped(new Response(stream), 20)).rejects.toThrow(/larger than/);
    expect((await readCapped(new Response('abc'), 10)).byteLength).toBe(3);
    const s = await setup({ fetch: serving().fetcher, maxBytes: 64 });
    expect((await s.sync.syncNow(ADMIN)).lastError).toMatch(/stopped arriving: the list is larger than/);
  });

  it('never waits on the hub AI\'s rebuild as it starts, and the execution loads the kept copy first', async () => {
    const a = await setup({ fetch: serving().fetcher });
    await a.sync.syncNow(ADMIN);
    // a rebuild that never finishes: start still returns
    const b = await setup({ fetch: serving().fetcher, store: a.store, reload: () => new Promise<void>(() => undefined) });
    await b.sync.start();
    expect(b.catalog.pulled?.sha256).toBe(served(PULLED).sha256);
    b.sync.stop();
    // loaded before the first build: start then has nothing to rebuild
    const c = await setup({ fetch: serving().fetcher, store: a.store });
    expect(await loadKeptModels(a.store, c.catalog, c.log)).toBe(true);
    await c.sync.start();
    expect(c.sync.rebuilding).toBeUndefined();
    expect(c.reloads()).toBe(0);
    c.sync.stop();
  });

  it('hashes the kept copy again when it loads it', async () => {
    const a = await setup({ fetch: serving().fetcher });
    await a.sync.syncNow(ADMIN);
    const row = await a.store.table('hubOptions').get(MODELS_FEED_DATA_OPTION);
    if (row?.key !== MODELS_FEED_DATA_OPTION) throw new Error('no copy');
    await a.store.table('hubOptions').put({ ...row, value: { ...row.value, data: row.value.data.replace('gpt-new', 'gpt-bad') } });
    const b = await setup({ fetch: serving().fetcher, store: a.store });
    expect(await loadKeptModels(a.store, b.catalog, b.log)).toBe(false);
    expect(b.catalog.pulled).toBeUndefined();
    expect(b.records.some((r) => r.msg === 'models.sync.kept-copy-damaged')).toBe(true);
  });

  it('keeps the copy in its own row, and a failed pull rewrites only the state', async () => {
    const a = await setup({ fetch: serving().fetcher });
    await a.sync.syncNow(ADMIN);
    const state = await a.store.table('hubOptions').get(MODELS_FEED_OPTION);
    expect(state?.key === MODELS_FEED_OPTION ? Object.keys(state.value.copy ?? {}) : []).not.toContain('data');
    const before = await a.store.table('hubOptions').get(MODELS_FEED_DATA_OPTION);
    const down = await setup({ fetch: answering(() => Promise.reject(new Error('offline'))), store: a.store });
    down.advance(60_000);
    expect((await down.sync.syncNow(ADMIN)).lastError).toMatch(/offline/);
    expect(await a.store.table('hubOptions').get(MODELS_FEED_DATA_OPTION)).toEqual(before);
  });

  it('counts and logs rows that aren\'t models', async () => {
    const bytes = JSON.stringify({ format: 1, generatedAt: '2026-12-06T05:00:00.000Z', aeyeVersion: '0.14.0', models: [{ ...A_PULLED, capabilities: ['chat'] }, { id: 'broken' }, 7] });
    const parsed = parseFeed(bytes, 'x');
    expect(parsed.ok && parsed.malformed).toBe(2);
    const list = served([A_PULLED]);
    const json = z.object({ models: z.array(z.unknown()) }).parse(JSON.parse(list.bytes.toString()));
    json.models.push({ id: 'broken' });
    const bad = served([]);
    const raw = Buffer.from(JSON.stringify({ ...JSON.parse(bad.bytes.toString()), models: json.models }));
    const sha = createHash('sha256').update(raw).digest('hex');
    const headers = { 'x-models-sha256': sha, 'x-models-signature': sign(null, Buffer.from(`aeye-models-v1:${sha}`), privateKey).toString('base64') };
    const s = await setup({ fetch: answering(() => Promise.resolve(new Response(raw, { status: 200, headers }))) });
    await s.sync.syncNow(ADMIN);
    expect(s.records.find((r) => r.msg === 'models.sync.malformed-rows')).toMatchObject({ malformed: 1 });
  });

  it('knows the window, and a timer that fires after a sleep waits for the next one unless a day has passed', async () => {
    expect(inWindow(Date.parse('2026-12-06T09:30:00Z'))).toBe(true); // 4:30am EST
    expect(inWindow(Date.parse('2026-12-06T12:00:00Z'))).toBe(false); // 7am EST
    expect(inWindow(Date.parse('2026-07-01T08:00:00Z'))).toBe(true); // 4am EDT
    const { fetcher, asks } = serving();
    const a = await setup({ fetch: fetcher });
    await a.sync.start();
    await a.sync.pending;
    expect(asks).toHaveLength(1);
    const fire = async () => {
      const next = a.pending[0];
      if (next === undefined) throw new Error('nothing scheduled');
      next.run();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await a.sync.pending;
    };
    // woke at 2pm the next day (slept through the window), the pull 23h old: no ask, the next window is scheduled
    a.at(Date.parse('2026-12-07T14:00:00Z'));
    await fire();
    expect(asks).toHaveLength(1);
    expect((await a.sync.view()).nextAt).toBe(Date.parse('2026-12-08T10:30:00.000Z'));
    // woke outside the window with the pull over a day old: it catches up, as a start would
    a.at(Date.parse('2026-12-08T16:00:00Z'));
    await fire();
    expect(asks).toHaveLength(2);
    a.sync.stop();
  });
});
