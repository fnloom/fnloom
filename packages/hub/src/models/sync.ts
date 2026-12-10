/**
 * The daily model list (`models-sync.ts` in core): the model data the hub picks and prices models with, kept fresh
 * from fnloom.com.
 *
 * - `ModelCatalog`: the list the hub AI is built with. It starts as the data the hub was installed with
 *   (`@aeye/models`) and takes a pulled list over it model by model (by provider and id): a model the pulled list
 *   has replaces the installed one, a model only one of them has is kept. The newer list wins: a pulled list made in
 *   an older `@aeye/models` version than the installed one is set aside until a newer one arrives, and a pulled list
 *   made before the one in use (its `generatedAt`) is refused. Only this data changes; what an admin set (limits,
 *   roles, categories) and the models providers list themselves are untouched.
 * - `HubModelsSync`: pulls `/api/models/v1` once a day at a time between 4 and 7am Eastern picked once per hub (spread
 *   so hubs don't all ask at once), and on start when the last pull worked over a day ago, unless an admin turned it
 *   off (the `modelsSync` option) or `FNLOOM_MODELS_SYNC=off` (which refuses Sync now too). A timer that fires outside
 *   the window (the machine slept through it) waits for the next window, unless the last pull worked over a day ago
 *   (the same catch-up as on start). Each file is checked before it is used: its size (`MAX_FEED_BYTES` at most), its
 *   SHA-256 and its Ed25519 signature by aeye's daily scrape (the public key below), its format and its models. A good
 *   one is kept in the store: the file in a row of its own (the `modelsFeedData` option, hashed again whenever it is
 *   loaded) and the pull state beside it (`modelsFeed`). A failed pull keeps the last good list, rewrites only the
 *   state, and says why, which Admin › Models shows as a warning. Hubs sharing one store share the copy: each loads a
 *   newer stored copy before it asks fnloom.com. The execution loads the kept copy before the hub AI's first build
 *   (`loadKeptModels`), so starting never waits on a second build.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import type { ModelInfo } from '@aeye/ai';
import { models as installedModels } from '@aeye/models';
import { reject } from '@ayepi/core';
import {
  ActorId, MODELS_FEED_DATA_OPTION, MODELS_FEED_OPTION, MODELS_LIST_STALE_MS, MODELS_SYNC_FRESH_MS, MODELS_SYNC_OPTION, ModelsFeedData, ModelsFeedState,
  ModelsSyncSetting, type ModelsFeedCopy, type ModelsSyncView,
} from '@fnloom/core';
import type { Logger } from '@ayepi/log';
import type { HubStore } from '../store/index.ts';

/** The Ed25519 public key aeye's daily scrape signs the model list with (`packages/models/scripts/daily/feed.ts`). */
export const MODELS_FEED_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA2y10qPjHbOIZ5vd3n+UeRc5UKkll49wnXpIootUH/RE=
-----END PUBLIC KEY-----
`;

/** The key's id, as the served list names it (`X-Models-Key-Id`). */
export const MODELS_FEED_KEY_ID = 'aeye-models-2026-12';

/** The list's format version; any other is refused. */
const FEED_FORMAT = 1;

/** The time zone the daily pull's window is in. */
const ZONE = 'America/New_York';

/** The window opens at 4am and is 3 hours wide. */
const WINDOW_START_MINUTES = 4 * 60;
const WINDOW_MINUTES = 180;

/** A pull that takes longer is given up. */
const PULL_TIMEOUT_MS = 60_000;

/** The largest list the hub reads (the whole catalog is a few MiB). */
export const MAX_FEED_BYTES = 32 * 1024 * 1024;

/**
 * A pull made this recently counts as this one: hubs sharing a store share the window's offset, so the first to wake
 * pulls and the others load what it kept.
 */
const SHARED_FRESH_MS = 3 * 60 * 60 * 1000;

const HUB_ACTOR = ActorId.parse('act_hub');

/** A checked model list. */
export interface PulledModels {
  readonly sha256: string;
  readonly generatedAt: string;
  readonly aeyeVersion: string;
  readonly models: readonly ModelInfo[];
}

/** The `@aeye/models` version the hub was installed with, or undefined when it can't be read. */
export function installedVersion(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    let dir = dirname(require.resolve('@aeye/models'));
    for (let i = 0; i < 4; i++) {
      try {
        const pkg: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (record(pkg) && pkg['name'] === '@aeye/models' && typeof pkg['version'] === 'string') return pkg['version'];
      } catch { /* not here: one folder up */ }
      dir = dirname(dir);
    }
  } catch { /* not resolvable (a bundle) */ }
  return undefined;
}

/** Compare two `x.y.z` versions: negative when `a` is older. A pre-release or odd part counts as 0. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.-]/).slice(0, 3).map((p) => Number.parseInt(p, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Whether aeye's data marks a model deprecated (its provider no longer lists it, or says so). */
export function isDeprecated(model: Pick<ModelInfo, 'metadata'>): boolean {
  return model.metadata?.['lifecycle'] === 'deprecated';
}

/** The day a deprecated model was first missing, when aeye's data says. */
export function deprecatedSince(model: Pick<ModelInfo, 'metadata'>): string | undefined {
  const since = model.metadata?.['missingSince'];
  return typeof since === 'string' ? since : undefined;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const sha256Of = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

/** Whether a model from the list has what aeye's `ModelInfo` needs (its sets restored first). */
function isModel(model: Record<string, unknown>): model is Record<string, unknown> & ModelInfo {
  const { id, provider, name, capabilities, tier, pricing, contextWindow } = model;
  return typeof id === 'string' && typeof provider === 'string' && typeof name === 'string' && capabilities instanceof Set && typeof tier === 'string' && record(pricing) && typeof contextWindow === 'number';
}

/** One model of the list as aeye's `ModelInfo` (sets restored), or undefined when it lacks what a model needs. */
function modelOf(raw: unknown): ModelInfo | undefined {
  if (!record(raw) || !Array.isArray(raw['capabilities'])) return undefined;
  const params = raw['supportedParameters'];
  const model: Record<string, unknown> = {
    ...raw, capabilities: new Set(raw['capabilities'].filter((c) => typeof c === 'string')),
    ...(Array.isArray(params) ? { supportedParameters: new Set(params.filter((p) => typeof p === 'string')) } : {}),
  };
  return isModel(model) ? model : undefined;
}

/** What the served list says of itself (its response headers). */
export interface FeedHeaders {
  readonly sha256?: string | null | undefined;
  readonly signature?: string | null | undefined;
  readonly keyId?: string | null | undefined;
}

/** A checked list, with how many of its rows weren't models (skipped), or why it was refused. */
export type FeedCheck = { ok: true; pulled: PulledModels; malformed: number } | { ok: false; problem: string };

/**
 * The model list in some bytes, checked: the SHA-256 the server sent matches them, aeye's signature of it verifies,
 * the format is known and it has models. A problem in words otherwise.
 */
export function checkFeed(bytes: Uint8Array, headers: FeedHeaders, publicKey = MODELS_FEED_PUBLIC_KEY): FeedCheck {
  const sha256 = sha256Of(bytes);
  if (headers.sha256 === undefined || headers.sha256 === null || headers.signature === undefined || headers.signature === null) return { ok: false, problem: 'the list came without its signature' };
  if (headers.keyId !== undefined && headers.keyId !== null && headers.keyId !== MODELS_FEED_KEY_ID) return { ok: false, problem: `the list is signed with a key this hub doesn't know (${headers.keyId})` };
  if (headers.sha256 !== sha256) return { ok: false, problem: 'the list arrived damaged (its checksum does not match)' };
  const signature = headers.signature;
  const good = ((): boolean => {
    try {
      return verify(null, Buffer.from(`aeye-models-v1:${sha256}`, 'utf8'), createPublicKey(publicKey), Buffer.from(signature, 'base64'));
    } catch {
      return false;
    }
  })();
  if (!good) return { ok: false, problem: 'the list\'s signature does not verify' };
  return parseFeed(Buffer.from(bytes).toString('utf8'), sha256);
}

/** A stored or served list's JSON as models; rows that aren't models are skipped and counted. */
export function parseFeed(text: string, sha256: string): FeedCheck {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, problem: 'the list is not JSON' };
  }
  if (!record(json) || json['format'] !== FEED_FORMAT) return { ok: false, problem: 'the list is in a format this hub doesn\'t read; an update of fnloom reads it' };
  const { generatedAt, aeyeVersion, models } = json;
  if (typeof generatedAt !== 'string' || typeof aeyeVersion !== 'string' || !Array.isArray(models)) return { ok: false, problem: 'the list is missing its date, version or models' };
  if (Number.isNaN(Date.parse(generatedAt))) return { ok: false, problem: 'the list\'s date can\'t be read' };
  const parsed = models.map(modelOf).filter((m): m is ModelInfo => m !== undefined);
  if (parsed.length === 0) return { ok: false, problem: 'the list has no models' };
  return { ok: true, pulled: { sha256, generatedAt, aeyeVersion, models: parsed }, malformed: models.length - parsed.length };
}

/** The installed models with the pulled ones over them, by provider and id. */
export function mergeModels(installed: readonly ModelInfo[], pulled: readonly ModelInfo[]): ModelInfo[] {
  const byKey = new Map(installed.map((m) => [`${m.provider}/${m.id}`, m]));
  for (const model of pulled) byKey.set(`${model.provider}/${model.id}`, model);
  return [...byKey.values()];
}

/** The model data the hub AI is built with: the installed list, with the newest pulled one over it. */
export class ModelCatalog {
  readonly #installed: readonly ModelInfo[];
  readonly #version: string | undefined;
  #pulled: PulledModels | undefined;
  #list: ModelInfo[];

  /** `version` left out is the installed `@aeye/models` version; given as `undefined`, the version is unknown. */
  constructor(installed: readonly ModelInfo[] = installedModels, ...version: [version?: string | undefined]) {
    this.#installed = installed;
    this.#version = version.length > 0 ? version[0] : installedVersion();
    this.#list = [...installed];
  }

  /** Every model, as the hub AI takes them. */
  list(): ModelInfo[] {
    return this.#list;
  }

  /** The `@aeye/models` version the hub was installed with. */
  get installedVersion(): string | undefined {
    return this.#version;
  }

  /** The pulled list in use, if one is. */
  get pulled(): PulledModels | undefined {
    return this.#pulled;
  }

  /** Why a pulled list can't replace the one in use (it was made before it), or undefined when it can. */
  older(pulled: PulledModels): string | undefined {
    const inUse = this.#pulled;
    if (inUse === undefined || inUse.sha256 === pulled.sha256) return undefined;
    return Date.parse(pulled.generatedAt) < Date.parse(inUse.generatedAt) ? `it was made ${pulled.generatedAt}, before the list in use (${inUse.generatedAt})` : undefined;
  }

  /**
   * Take a pulled list over the installed one, unless it was made before the pulled list in use (that one is kept), or
   * in an older `@aeye/models` than the hub has (the installed one is newer then). Whether the list in use changed.
   */
  use(pulled: PulledModels): boolean {
    if (this.#pulled?.sha256 === pulled.sha256) return false;
    if (this.older(pulled) !== undefined) return false;
    if (this.#version !== undefined && compareVersions(pulled.aeyeVersion, this.#version) < 0) {
      const changed = this.#pulled !== undefined;
      this.#pulled = undefined;
      this.#list = [...this.#installed];
      return changed;
    }
    this.#pulled = pulled;
    this.#list = mergeModels(this.#installed, pulled.models);
    return true;
  }
}

/**
 * Put the copy the store keeps in the catalog when it isn't there yet (hashed again first); whether the list in use
 * changed. The execution calls it before the hub AI's first build; the daily pull before each pull.
 */
export async function loadKeptModels(store: HubStore, catalog: ModelCatalog, log: Logger): Promise<boolean> {
  const state = await store.table('hubOptions').get(MODELS_FEED_OPTION);
  const copy = state?.key === MODELS_FEED_OPTION ? state.value.copy : undefined;
  if (copy === undefined || catalog.pulled?.sha256 === copy.sha256) return false;
  const row = await store.table('hubOptions').get(MODELS_FEED_DATA_OPTION);
  const kept = row?.key === MODELS_FEED_DATA_OPTION ? row.value : undefined;
  if (kept === undefined || kept.sha256 !== copy.sha256) {
    log.warn('models.sync.kept-copy-missing', { sha256: copy.sha256 });
    return false;
  }
  if (sha256Of(kept.data) !== kept.sha256) {
    log.warn('models.sync.kept-copy-damaged', { sha256: kept.sha256 });
    return false;
  }
  const parsed = parseFeed(kept.data, kept.sha256);
  if (!parsed.ok) {
    log.warn('models.sync.kept-copy-unreadable', { problem: parsed.problem });
    return false;
  }
  return catalog.use(parsed.pulled);
}

/** The local date and time parts of a moment in a time zone. */
function zoned(at: number, zone: string): { y: number; m: number; d: number; offset: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const local = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return { y: get('year'), m: get('month'), d: get('day'), offset: local - Math.floor(at / 1000) * 1000 };
}

/** The moment a local wall-clock time in a zone falls on (the later one across a daylight-saving change). */
function atLocal(y: number, m: number, d: number, minutes: number, zone: string): number {
  const wall = Date.UTC(y, m - 1, d, 0, minutes);
  const first = wall - zoned(wall, zone).offset;
  return wall - zoned(first, zone).offset;
}

/**
 * When the next daily pull runs after `now`: 4am Eastern plus the hub's offset (0–179 minutes), today if that is
 * still ahead, else tomorrow. Daylight saving is followed, so it stays in the 4–7am window all year.
 */
export function nextPullAt(now: number, offset: number, zone = ZONE): number {
  const { y, m, d } = zoned(now, zone);
  for (let add = 0; add < 3; add++) {
    const at = atLocal(y, m, d + add, WINDOW_START_MINUTES + offset, zone);
    if (at > now) return at;
  }
  return now + 24 * 60 * 60 * 1000;
}

/** Whether `now` is inside the daily pull's window (4 to 7am in the zone). */
export function inWindow(now: number, zone = ZONE): boolean {
  const { y, m, d } = zoned(now, zone);
  return now >= atLocal(y, m, d, WINDOW_START_MINUTES, zone) && now < atLocal(y, m, d, WINDOW_START_MINUTES + WINDOW_MINUTES, zone);
}

/** A hub's offset into the window, picked once at random. */
export function pickOffset(random: () => number = Math.random): number {
  return Math.min(WINDOW_MINUTES - 1, Math.floor(random() * WINDOW_MINUTES));
}

/** A served list's body, read up to `cap` bytes; over it (by its content-length, or as it streams) it throws. */
export async function readCapped(response: Response, cap: number): Promise<Uint8Array> {
  const tooLarge = () => new Error(`the list is larger than ${Math.round(cap / (1024 * 1024))} MiB`);
  const length = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(length) && length > cap) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Timers, swappable in tests: `set` answers how to clear what it set. */
export interface SyncTimers {
  set(run: () => void, ms: number): { clear(): void };
}

const REAL_TIMERS: SyncTimers = {
  set: (run, ms) => {
    const handle = setTimeout(run, Math.min(ms, 2 ** 31 - 1));
    // a pending pull never keeps the process alive
    handle.unref();
    return { clear: () => { clearTimeout(handle); } };
  },
};

/** What the daily pull uses. */
export interface ModelsSyncDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  readonly catalog: ModelCatalog;
  /** Rebuild the hub AI with the catalog's list as it is now. */
  readonly reload: () => Promise<void>;
  readonly env: { readonly FNLOOM_MODELS_SYNC: 'on' | 'off'; readonly FNLOOM_MODELS_URL: string };
  readonly fetch?: typeof fetch;
  readonly random?: () => number;
  readonly timers?: SyncTimers;
  readonly publicKey?: string;
  /** The largest list read (`MAX_FEED_BYTES` when absent). */
  readonly maxBytes?: number;
}

type PullReason = 'start' | 'daily' | 'late' | 'admin';

/** The hub's daily pull of the model list. */
export class HubModelsSync {
  readonly #deps: ModelsSyncDeps;
  readonly #timers: SyncTimers;
  #timer: { clear(): void } | undefined;
  #nextAt: number | undefined;
  #running: Promise<void> | undefined;
  #rebuilding: Promise<void> | undefined;
  #stopped = true;

  constructor(deps: ModelsSyncDeps) {
    this.#deps = deps;
    this.#timers = deps.timers ?? REAL_TIMERS;
  }

  /** The pull started as the hub started, if one was (tests wait on it). */
  get pending(): Promise<void> | undefined {
    return this.#running;
  }

  /** A rebuild of the hub AI started in the background, if one was (tests wait on it). */
  get rebuilding(): Promise<void> | undefined {
    return this.#rebuilding;
  }

  /**
   * Load the kept list when the execution hasn't (the hub AI is rebuilt with it in the background), schedule the daily
   * pull, and pull now when it is on and the last pull worked over a day ago (in the background too: starting never
   * waits on fnloom.com or on a rebuild).
   */
  async start(): Promise<void> {
    this.#stopped = false;
    const state = await this.#state();
    if (await this.#load()) {
      const rebuilding = this.#reload().finally(() => { this.#rebuilding = undefined; });
      this.#rebuilding = rebuilding;
    }
    this.#schedule(state.offset);
    if (await this.#enabled() && !this.#fresh(state, MODELS_SYNC_FRESH_MS)) {
      void this.#pull('start');
    }
  }

  stop(): void {
    this.#stopped = true;
    this.#timer?.clear();
    this.#timer = undefined;
    this.#nextAt = undefined;
  }

  /** What Admin › Models shows. */
  async view(): Promise<ModelsSyncView> {
    const state = await this.#state();
    const enabled = await this.#enabled();
    const { catalog, env, clock } = this.#deps;
    const pulled = catalog.pulled;
    const list = catalog.list();
    // the list's own age when a pulled one is in use; while the installed one is, how long since a pull worked
    const stale = pulled === undefined ? !this.#fresh(state, MODELS_SYNC_FRESH_MS) : clock() - Date.parse(pulled.generatedAt) > MODELS_LIST_STALE_MS;
    return {
      enabled, envOff: env.FNLOOM_MODELS_SYNC === 'off', source: env.FNLOOM_MODELS_URL,
      ...(state.lastAttemptAt === undefined ? {} : { lastAttemptAt: state.lastAttemptAt }),
      ...(state.lastSuccessAt === undefined ? {} : { lastSuccessAt: state.lastSuccessAt }),
      ...(state.lastError === undefined ? {} : { lastError: state.lastError }),
      ...(pulled === undefined ? {} : { generatedAt: pulled.generatedAt }),
      using: pulled === undefined ? 'installed' : 'pulled',
      models: list.length, deprecated: list.filter(isDeprecated).length,
      stale,
      ...(enabled && this.#nextAt !== undefined ? { nextAt: this.#nextAt } : {}),
      syncing: this.#running !== undefined,
    };
  }

  /** Turn the daily pull on or off. */
  async set(setting: ModelsSyncSetting, by: ActorId): Promise<ModelsSyncView> {
    const value = ModelsSyncSetting.parse(setting);
    await this.#deps.store.table('hubOptions').put({ key: MODELS_SYNC_OPTION, value, setBy: by, updatedAt: this.#deps.clock() });
    this.#deps.log.info('models.sync.setting', { enabled: value.enabled, by });
    if (!this.#stopped) this.#schedule((await this.#state()).offset);
    return this.view();
  }

  /**
   * Pull now (an admin's "Sync now", whether or not the daily pull is on), and say how it went. Refused while
   * `FNLOOM_MODELS_SYNC=off`: the hub's operator turned every pull off.
   */
  async syncNow(by: ActorId): Promise<ModelsSyncView> {
    if (this.#deps.env.FNLOOM_MODELS_SYNC === 'off') {
      this.#deps.log.info('models.sync.now-refused', { by });
      throw reject(409, 'MODELS_SYNC_OFF', 'Model list updates are turned off for this hub (FNLOOM_MODELS_SYNC=off), so it can\'t sync. Whoever runs the hub can turn them back on.');
    }
    this.#deps.log.info('models.sync.now', { by });
    await this.#pull('admin');
    return this.view();
  }

  async #enabled(): Promise<boolean> {
    if (this.#deps.env.FNLOOM_MODELS_SYNC === 'off') return false;
    const row = await this.#deps.store.table('hubOptions').get(MODELS_SYNC_OPTION);
    return row?.key === MODELS_SYNC_OPTION ? row.value.enabled : true;
  }

  /** The stored pull state (without the copy's file), made (with this hub's offset into the window) the first time. */
  async #state(): Promise<ModelsFeedState> {
    const row = await this.#deps.store.table('hubOptions').get(MODELS_FEED_OPTION);
    if (row?.key === MODELS_FEED_OPTION) return row.value;
    const state: ModelsFeedState = { offset: pickOffset(this.#deps.random) };
    await this.#save(state);
    return state;
  }

  async #save(state: ModelsFeedState): Promise<void> {
    await this.#deps.store.table('hubOptions').put({ key: MODELS_FEED_OPTION, value: ModelsFeedState.parse(state), setBy: HUB_ACTOR, updatedAt: this.#deps.clock() });
  }

  #fresh(state: ModelsFeedState, within: number): boolean {
    return state.lastSuccessAt !== undefined && this.#deps.clock() - state.lastSuccessAt <= within;
  }

  /** Put the stored copy in the catalog when it isn't there yet; whether the list in use changed. */
  #load(): Promise<boolean> {
    return loadKeptModels(this.#deps.store, this.#deps.catalog, this.#deps.log);
  }

  async #reload(): Promise<void> {
    await this.#deps.reload().catch((error: unknown) => { this.#deps.log.error('models.sync.reload-failed', { error: error instanceof Error ? error.message : String(error) }); });
  }

  #schedule(offset: number): void {
    this.#timer?.clear();
    const now = this.#deps.clock();
    this.#nextAt = nextPullAt(now, offset);
    this.#timer = this.#timers.set(() => { void this.#tick(); }, this.#nextAt - now);
  }

  /** Whether the hub hasn't stopped the pull (read afresh after each wait). */
  #live(): boolean {
    return !this.#stopped;
  }

  /**
   * The daily pull's time came: pull when it is on (another hub sharing the store may have pulled already). A timer
   * that fires outside the window (the machine slept through it) only reschedules, unless the last pull worked over a
   * day ago: then it catches up as a start would.
   */
  async #tick(): Promise<void> {
    if (this.#stopped) return;
    try {
      const state = await this.#state();
      if (await this.#enabled()) {
        if (await this.#load()) await this.#reload();
        const now = this.#deps.clock();
        if (inWindow(now)) {
          if (!this.#fresh(state, SHARED_FRESH_MS)) await this.#pull('daily');
        } else if (!this.#fresh(state, MODELS_SYNC_FRESH_MS)) {
          await this.#pull('late');
        } else {
          this.#deps.log.info('models.sync.woke-outside-window', { at: now });
        }
      }
      if (this.#live()) this.#schedule((await this.#state()).offset);
    } catch (error) {
      this.#deps.log.error('models.sync.tick-failed', { error: error instanceof Error ? error.message : String(error) });
      if (this.#live()) this.#schedule(pickOffset(this.#deps.random));
    }
  }

  /** One pull at a time: a second ask waits on the one running. */
  #pull(why: PullReason): Promise<void> {
    if (this.#running !== undefined) return this.#running;
    const running = this.#pullOnce(why).finally(() => { this.#running = undefined; });
    this.#running = running;
    return running;
  }

  async #pullOnce(why: PullReason): Promise<void> {
    const { log, clock, env, store } = this.#deps;
    const fetcher = this.#deps.fetch ?? fetch;
    const host = hostOf(env.FNLOOM_MODELS_URL);
    const state = await this.#state();
    const now = clock();
    // only the state is rewritten: a new copy's file is written (before it) only after a pull that worked
    const done = async (next: Partial<ModelsFeedState>, problem?: string): Promise<void> => {
      const { lastError: _dropped, ...kept } = state;
      await this.#save({ ...kept, ...next, lastAttemptAt: now, ...(problem === undefined ? {} : { lastError: problem }) });
      if (problem === undefined) log.info('models.sync.pulled', { why, ...(next.copy === undefined ? { unchanged: true } : { models: next.copy.models, generatedAt: next.copy.generatedAt }) });
      else log.warn('models.sync.failed', { why, problem });
    };
    let response: Response;
    try {
      response = await fetcher(env.FNLOOM_MODELS_URL, {
        headers: { accept: 'application/json', ...(state.copy === undefined ? {} : { 'if-none-match': `"${state.copy.sha256}"` }) },
        signal: AbortSignal.timeout(PULL_TIMEOUT_MS),
      });
    } catch (error) {
      await done({}, `Couldn't reach ${host}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (response.status === 304 && state.copy !== undefined) {
      await response.body?.cancel().catch(() => undefined);
      await done({ lastSuccessAt: now });
      return;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      await done({}, `${host} answered ${response.status}${response.status === 503 ? ' (no list yet)' : ''}`);
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = await readCapped(response, this.#deps.maxBytes ?? MAX_FEED_BYTES);
    } catch (error) {
      await done({}, `The list from ${host} stopped arriving: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const checked = checkFeed(bytes, {
      sha256: response.headers.get('x-models-sha256'), signature: response.headers.get('x-models-signature'), keyId: response.headers.get('x-models-key-id'),
    }, this.#deps.publicKey);
    if (!checked.ok) {
      await done({}, `The list from ${host} was refused: ${checked.problem}`);
      return;
    }
    const { pulled, malformed } = checked;
    if (malformed > 0) log.warn('models.sync.malformed-rows', { why, malformed, models: pulled.models.length });
    const older = this.#deps.catalog.older(pulled);
    if (older !== undefined) {
      await done({}, `The list from ${host} was refused: ${older}`);
      return;
    }
    const copy: ModelsFeedCopy = {
      sha256: pulled.sha256, generatedAt: pulled.generatedAt, aeyeVersion: pulled.aeyeVersion,
      models: pulled.models.length, deprecated: pulled.models.filter(isDeprecated).length,
    };
    const data = ModelsFeedData.parse({ sha256: pulled.sha256, data: Buffer.from(bytes).toString('utf8') });
    await store.table('hubOptions').put({ key: MODELS_FEED_DATA_OPTION, value: data, setBy: HUB_ACTOR, updatedAt: now });
    await done({ lastSuccessAt: now, copy });
    if (this.#deps.catalog.use(pulled)) await this.#reload();
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
