/**
 * The hub's own fns are found by `hub/fns_search` (2026-12-01: `hub/make_llm` was never found, since the hub imports
 * its contract before the indexer follows the bus, so its fns were never indexed by words): on a fresh hub, and on a
 * hub upgraded from one whose index lacks them, both on a database file with no embedder (words only). A model's
 * `names` in any spelling (`make_llm`, `hub__make_llm`, `hub/make_llm`) find the fn; a name no fn has is said missing.
 * Events and event types in the index never move a fn's rank (2026-12-13: on the upgraded hub the first hub's events,
 * "hub/fns_search done", had made "fn" a common word for BM25, and `hub/make_llm` fell to 4th for "llm fn").
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, FnSearchPage, Json, mintId, QualifiedName, SystemName, type UserView } from '@fnloom/core';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openPersonTurn } from '../api/web/access.ts';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-fns-search-'));
const running: RunningHub[] = [];
const ADA = ActorId.parse(mintId('actor'));

afterAll(async () => {
  for (const hub of running) await hub.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** A hub on the test folder's database file, with no models and no embedder. */
async function start(): Promise<RunningHub> {
  const base = testSettings();
  const hub = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => TEST_KEYS.jwtSecret, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DB_FILE: join(dir, 'hub.sqlite'), FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules({ llm: () => ({ providers: {}, models: [] }) }),
  });
  running.push(hub);
  return hub;
}

/** `hub/fns_search` run as the hub's admin, its page. */
async function search(hub: RunningHub, args: Record<string, unknown>): Promise<FnSearchPage> {
  const { execution, store } = hub.services;
  if (await store.table('actors').get(ADA) === undefined) {
    await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  }
  const who: UserView = { id: ADA, kind: 'user', name: 'Ada', email: 'ada@example.com', role: 'admin', timeZone: 'UTC' };
  const turn = await openPersonTurn(hub.services, who);
  const started = await execution.runs.start({ fn: QualifiedName.parse('hub/fns_search'), args: Json.parse(args), turn: turn.id, key: 'test', actor: who.id, caller: who.id, priority: turn.priority, background: false, handlers: [] });
  const settled = await started.settled;
  await turn.finish(settled.status === 'done');
  const outcome = (await execution.runs.get(started.run))?.outcome;
  if (outcome?.status !== 'done') throw new Error(`hub/fns_search ${outcome?.status ?? 'gone'}: ${JSON.stringify(outcome)}`);
  return FnSearchPage.parse(outcome.result);
}

/** Where `hub/make_llm` ranks for some text (1 = first), or 0 when it isn't on the page. */
async function rank(hub: RunningHub, text: string): Promise<number> {
  return (await search(hub, { text, limit: 20 })).items.findIndex((hit) => hit.name === 'hub/make_llm') + 1;
}

/** What a model asks for when it wants to make an llm fn, in its own words. */
const ASKS = ['create an LLM fn', 'make an llm function', 'llm fn', 'make me an llm fn that summarizes text', 'make_llm'];

/** Every ask finds `hub/make_llm` among the first few hits, and each spelling of its name finds it. */
async function findsMakeLlm(hub: RunningHub): Promise<void> {
  // the indexer catches up in the background once it starts
  await vi.waitFor(async () => { expect(await rank(hub, 'llm fn')).toBeGreaterThan(0); }, { timeout: 15_000, interval: 100 });
  for (const text of ASKS) {
    const at = await rank(hub, text);
    expect({ text, at: at > 0 && at <= 3 }).toEqual({ text, at: true });
  }
  for (const name of ['make_llm', 'hub__make_llm', 'hub/make_llm', '`make_llm`']) {
    const page = await search(hub, { names: [name] });
    expect(page.items.map((hit) => hit.name)).toEqual(['hub/make_llm']);
    expect(page.missing).toBeUndefined();
  }
}

describe('hub/fns_search finds the hub\'s own fns', () => {
  it('on a fresh hub, by words alone', async () => {
    const hub = await start();
    await findsMakeLlm(hub);
    const page = await search(hub, { names: ['make_llm', 'no_such_fn'] });
    expect(page.items.map((hit) => hit.name)).toEqual(['hub/make_llm']);
    expect(page.missing?.names).toEqual(['no_such_fn']);
    expect(page.missing?.note).toContain('no_such_fn');
    await hub.stop();
    running.pop();
  }, 60_000);

  it('on a hub upgraded from one whose index lacks them', async () => {
    // the index an older hub left: none of the hub's fns in it
    const older = await start();
    await vi.waitFor(async () => { expect(await rank(older, 'llm fn')).toBeGreaterThan(0); }, { timeout: 15_000, interval: 100 });
    const hubFns = (await older.services.catalog.fns({ system: SystemName.parse('hub') })).map((fn) => fn.name);
    await older.services.index.indexer.remove('fn', hubFns);
    expect(await rank(older, 'llm fn')).toBe(0);
    await older.stop();
    running.pop();

    const upgraded = await start();
    await findsMakeLlm(upgraded);
  }, 60_000);

  it('ranking them as before however many events are indexed', async () => {
    const hub = await start();
    await findsMakeLlm(hub);
    const ranked = async (): Promise<string[][]> => Promise.all(ASKS.map(async (text) => (await search(hub, { text, limit: 20 })).items.map((hit) => hit.name)));
    const before = await ranked();
    // many events saying the asks' words (as the hub's own run events do), and event types naming fns
    await hub.services.store.text.upsert([
      ...Array.from({ length: 400 }, (_, n) => ({ kind: 'event' as const, key: `event#-#evt_many${String(n)}`, text: `hub/fns_search done\nhub run settled\nfn ${String(n)} saved` })),
      ...Array.from({ length: 100 }, (_, n) => ({ kind: 'eventType' as const, key: `hub/fn.made_${String(n)}`, text: `hub/fn.made_${String(n)} (fn made): A fn was made.\nTitle: {{fn}} made\nFields: fn (The fn's qualified name.)` })),
    ]);
    expect(await ranked()).toEqual(before);
    await findsMakeLlm(hub);
  }, 60_000);
});
