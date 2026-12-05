/**
 * Updates on this hub: finding new versions, the compatibility check, installing through an updater, the hub's end of
 * the update control channel, and what Settings › Updates shows.
 *
 * - **Finding** (`check`): the channel index and the manifests on the path, verified and combined (`feed.ts`); admins
 *   (the owner on a personal hub) get one inbox item per new version.
 * - **Checking** (`checkCompatibility`): the target's own checker (`check.mjs`, verified by its hash in the signed
 *   manifest) runs sandboxed on this hub's facts; the hub answers its probes itself.
 * - **Installing** (`install`): the target's updater (verified the same way) is handed to the launcher with a capability
 *   token naming what it may do. From then on everything it does is a command on the control channel, audited
 *   (`updateCommands`), keyed (a command done before answers its stored result) and, in a dry run, only described.
 * - **Holds are leases** (`FNLOOM_UPDATE_HOLD`, 60 s): an installer that stops renewing them (its heartbeat) lets the
 *   hub take work again by itself.
 * - **Questions** (`person.ask`): stored (`updateAsks`), shown in Settings › Updates and the inbox, answered with the
 *   gin type they ask for, checked before the installer sees the answer.
 * - **Nothing left behind**: an update row whose installer the launcher no longer runs (it was killed, the launcher
 *   restarted, the hub was started without one) is marked interrupted at start and before an install, so it never
 *   blocks the next one.
 * - **Going back** (`rollback`) is refused, with the reason, when the update that brought this version changed data
 *   the version before can't read (a data change or a removal); the copy made before it is named.
 */
import { createHash, randomUUID, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  ActorId, artifactFileName, FRONT_DOOR_PROTOCOL, RunId, UpdateActivityItem, CheckReport, compareVersions, CONTROL_PROTOCOL, DATA_CAPABILITIES, DEFAULT_UPDATER_CAPABILITIES, DRAIN_HARD, FINISHED_STATES, Json, ReleaseArtifact, ReleaseManifest, RequiredAction, UpdateAsk, UpdateSettings, commandRule,
  grantCapabilities, isDeniedTable, Probe, type GinTypeDef, type AvailableUpdate, type CheckFacts, type CombinedUpdate, type ControlRequest, type ControlResponse,
  type ProbeAnswer, type UpdateRecord, type UpdateState, type UpdatesView,
} from '@fnloom/core';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import type { NotificationInput } from '../chat/index.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { isTableName } from '../store/schema.ts';
import { backupBeforeMigrate } from './backup.ts';
import type { HubDrain } from './drain.ts';
import { checkFeed, FeedSeen, type Fetcher, type VerifiedManifest } from './feed.ts';
import { signatureProblem, trustedKeys, type TrustedKey } from './keys.ts';
import { runChecker } from './sandbox.ts';
import { downloadVerified, readCurrent, runtimesDir, stageRuntime } from './stage.ts';
import { loadControlKey, mintToken, verifyToken } from './tokens.ts';
import { callControl, controlAddress, serveControl } from './wire.ts';

/** What the update service works with. */
export interface UpdateServiceOptions {
  readonly store: HubStore;
  readonly log: Logger;
  readonly clock: () => number;
  readonly data: string;
  readonly version: string;
  readonly boot: string;
  readonly settings: {
    readonly baseUrl: string; readonly keysFile: string; readonly checkEvery: number; readonly drainSoft: number; readonly holdFor: number;
    readonly controlPath: string; readonly launcher: string;
    /** How long an update watches the new version after the old one stopped (ms). */
    readonly probation?: number;
  };
  /** This hub's intake (holding stops it taking work). */
  readonly intake: { hold(): void; resume(): void; held(): boolean };
  readonly notify: (input: NotificationInput) => Promise<unknown>;
  /** Checks a value against a gin type (problems, none when it fits). */
  readonly checkType: (type: GinTypeDef, value: unknown) => Promise<string[]>;
  readonly cancelRun: (run: RunId, by: ActorId) => Promise<unknown>;
  /** The database copy (`VACUUM INTO`), when the store can make one. */
  readonly backup: ((file: string) => Promise<boolean>) | undefined;
  /** This hub's facts the store and runtime don't know (epoch, steps, extensions, systems). */
  readonly facts: () => Promise<Omit<CheckFacts, 'data' | 'activity' | 'settings'> & { readonly settings?: readonly string[] }>;
  readonly fetch?: Fetcher;
  /** What is on the run and model-call queue (`QueueView`): model calls this hub has leased show on the Update panel. */
  readonly queue?: () => Promise<{ readonly leased: number; readonly byType: Readonly<Record<string, number>> }>;
  /** Tests: the release keys to trust instead of reading `FNLOOM_UPDATES_KEYS`. */
  readonly keys?: readonly TrustedKey[];
  /** The rolling handover: this hub behind the launcher's front door, its drain, and making a standby hub active. */
  readonly handover?: {
    /** Behind the front door (`FNLOOM_PROXY_HEADER`): a new version can start beside this one. */
    readonly frontDoor: boolean;
    readonly drain: HubDrain;
    /** Whether this hub stands by beside another (it takes no work until activated). */
    standby(): boolean;
    activate(): Promise<void>;
    /** The hub's own actor (who stops what can't move when no person asked). */
    readonly hubActor: ActorId;
  };
}

/** An update found, with what installing it needs. */
interface Found {
  readonly view: AvailableUpdate;
  readonly combined: CombinedUpdate;
  readonly target: VerifiedManifest;
}

/** A hold an installer has on this hub. */
interface Hold {
  readonly update: string;
  readonly what: string;
  expires: number;
}

/** What an updater reads with `plan.read` (kept in the update's folder, so a new hub can answer it too). */
const StoredPlan = z.object({
  update: z.string(),
  from: z.string(),
  to: z.string(),
  combined: z.custom<CombinedUpdate>((value) => typeof value === 'object' && value !== null && 'to' in value && 'actions' in value),
  artifacts: z.array(ReleaseArtifact),
  manifestSha256: z.string(),
  dryRun: z.boolean(),
  timeouts: z.object({ drainSoft: z.number(), drainHard: z.number(), start: z.number(), ready: z.number(), probation: z.number().default(300_000) }),
  /** Install beside the running version and move work over (the hub decided, §5.5); false: a short stop. */
  rolling: z.boolean().default(false),
});
type StoredPlan = z.infer<typeof StoredPlan>;

/** The last check, as `_hub` keeps it. */
const LastCheck = z.object({ at: z.number(), ok: z.boolean(), error: z.string().optional() });

/** A value as JSON (what the audit and the channel carry). */
function toJson(value: unknown): Json {
  return Json.parse(JSON.parse(JSON.stringify(value ?? null)));
}

/** The settings key in `_hub`. */
const SETTINGS_KEY = 'updates.settings';
const LAST_CHECK_KEY = 'updates.lastCheck';
/** What earlier checks saw of each channel (sticky revocations, the newest index). */
const FEED_SEEN_KEY = 'updates.feedSeen';
/** The Updates page's state of a step, by the default workflow's step names. */
const STEP_STATES: Readonly<Record<string, UpdateState>> = {
  plan: 'checking', confirm: 'asking', stage: 'downloading', backup: 'backing-up', hold: 'stopping', drain: 'stopping', switch: 'starting', current: 'starting', finish: 'starting', standby: 'starting',
};
const STEP_WORDS: Readonly<Record<string, string>> = {
  plan: 'Checking it works with this hub', confirm: 'Waiting for your go-ahead', stage: 'Downloading and checking the new version', backup: 'Making a copy of your data',
  hold: 'Letting running work finish', drain: 'Letting running work finish', switch: 'Stopping, updating and starting again', standby: 'Starting the new version beside this one', current: 'Starting the new version', finish: 'Finishing',
};

/** A hash of some arguments, for the audit. */
function argsHash(args: unknown): string {
  return createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 16);
}

/** Updates on this hub. */
export class UpdateService {
  readonly #o: UpdateServiceOptions;
  #found: Found | undefined;
  #report: CheckReport | undefined;
  #lastCheck: { at: number; ok: boolean; error?: string | undefined } | undefined;
  #settings = UpdateSettings.parse({});
  readonly #holds = new Map<string, Hold>();
  #drain: { update: string; startedAt: number } | undefined;
  #key: { privateKey: KeyObject; publicKey: KeyObject } | undefined;
  #server: { readonly address: string; close(): Promise<void> } | undefined;
  #watchdog: NodeJS.Timeout | undefined;
  #heldByUs = false;
  /** One install at a time in this hub (the check for one under way and the new row are one step). */
  #installing: Promise<unknown> = Promise.resolve();
  #stopping = false;

  constructor(options: UpdateServiceOptions) {
    this.#o = options;
  }

  /** Where this hub serves the control channel (once started). */
  get address(): string | undefined {
    return this.#server?.address;
  }

  /** Read the settings, serve the control channel and start the watchdog. */
  async start(): Promise<void> {
    const meta = this.#o.store.meta;
    const saved = await meta?.get(SETTINGS_KEY);
    if (saved !== undefined) this.#settings = UpdateSettings.parse(JSON.parse(saved));
    const last = await meta?.get(LAST_CHECK_KEY);
    if (last !== undefined) this.#lastCheck = LastCheck.parse(JSON.parse(last));
    this.#key = loadControlKey(this.#o.data);
    const address = this.#o.settings.controlPath === '' ? controlAddress(this.#o.data, 'hub') : this.#o.settings.controlPath;
    this.#server = await serveControl(address, (request) => this.handle(request));
    this.#watchdog = setInterval(() => { this.lapse(); }, 5_000);
    this.#watchdog.unref();
    this.#o.log.info('updates.control.listening', { address });
    // rows an installer no longer runs (a stop during an update, a launcher that restarted) end as interrupted
    void this.reconcile().catch((error: unknown) => { this.#o.log.warn('updates.reconcile.failed', {}, error); });
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    clearInterval(this.#watchdog);
    await this.#server?.close();
  }

  // ─── Settings and the page ──────────────────────────────────────────────────

  /** The settings. */
  get settings(): UpdateSettings {
    return this.#settings;
  }

  /** Change the settings (admins). */
  async setSettings(change: { readonly [K in keyof UpdateSettings]?: UpdateSettings[K] | undefined }): Promise<void> {
    this.#settings = UpdateSettings.parse({ ...this.#settings, ...Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)) });
    await this.#o.store.meta?.set(SETTINGS_KEY, JSON.stringify(this.#settings));
  }

  /** Settings › Updates. */
  async view(): Promise<UpdatesView> {
    const updates = this.#o.store.table('updates');
    const history = (await updates.find({ limit: 20, order: [['startedAt', 'desc']] })).items;
    const current = history.find((row) => !FINISHED_STATES.includes(row.state));
    const asks = current === undefined ? [] : (await allRows(this.#o.store.table('updateAsks'), { where: { update: current.id } })).filter((ask) => ask.status === 'open');
    const actions = (await allRows(this.#o.store.table('updateActions'), { where: { status: 'open' } }));
    const runtime = readCurrent(this.#o.data);
    return {
      version: this.#o.version, settings: this.#settings,
      ...(this.#lastCheck === undefined ? {} : { lastCheck: { at: this.#lastCheck.at, ok: this.#lastCheck.ok, ...(this.#lastCheck.error === undefined ? {} : { error: this.#lastCheck.error }) } }),
      ...(this.#found === undefined ? {} : { available: this.#found.view }),
      ...(this.#report === undefined ? {} : { report: this.#report }),
      ...(current === undefined ? {} : { current }),
      install: this.#o.settings.launcher === '' ? { ok: false, why: 'Installing needs fnloom start (or the desktop app). This hub can still check for updates.' } : { ok: true },
      asks, actions, history, activity: await this.activity(), ...(runtime === undefined ? {} : { runtime }),
      ...(runtime?.previous === undefined ? {} : { rollback: { version: runtime.previous.version, ...await this.#canGoBack(runtime.previous.version) } }),
    };
  }

  /** What this hub is still running (the Update panel lists it, each run with a stop). */
  async activity(): Promise<UpdateActivityItem[]> {
    const drain = this.#o.handover?.drain;
    if (drain?.draining === true) return (await drain.status()).items;
    // a rolling update: what the old version, draining beside this one, still runs
    const peer = await this.#drainingPeer();
    if (peer !== undefined) {
      const status = await callControl(peer.control, { id: 'activity', token: peer.token, command: 'drain.status', args: {} }, 10_000).catch(() => undefined);
      const items = typeof status === 'object' && status !== null && !Array.isArray(status) ? status['items'] : undefined;
      const parsed = z.array(UpdateActivityItem).safeParse(items);
      if (parsed.success) return parsed.data;
    }
    const running = await allRows(this.#o.store.table('runs'), { where: { status: 'running' } });
    const runs: UpdateActivityItem[] = running.filter((run) => run.host === undefined || run.host === this.#o.boot).slice(0, 50).map((run) => ({
      kind: 'run' as const, id: run.id, label: run.fn, startedAt: run.createdAt, stoppable: true,
    }));
    const queue = await this.#o.queue?.().catch(() => undefined);
    const calls = queue?.byType['llm'] ?? 0;
    return queue === undefined || queue.leased === 0 || calls === 0 ? runs : [...runs, { kind: 'model-call', id: 'model-calls', label: `${String(calls)} model calls`, stoppable: false }];
  }

  /**
   * The old version draining beside this one during a rolling update, by what the launcher says, with a token for this
   * hub's own requests to it (the control key is shared by every hub on the data).
   */
  async #drainingPeer(): Promise<{ readonly control: string; readonly token: string } | undefined> {
    if (this.#o.settings.launcher === '' || this.#o.handover?.frontDoor !== true) return undefined;
    const open = (await allRows(this.#o.store.table('updates'), {})).find((row) => !FINISHED_STATES.includes(row.state) && row.rolling);
    if (open === undefined) return undefined;
    try {
      const listed = await callControl(this.#o.settings.launcher, { id: 'peers', token: this.#hubToken(open.id, ['read']), command: 'launcher.instances', args: {} }, 5_000);
      const draining = z.array(z.object({ role: z.string(), control: z.string() })).parse(listed).find((one) => one.role === 'draining');
      return draining === undefined ? undefined : { control: draining.control, token: this.#hubToken(open.id, ['read', 'intake', 'drain']) };
    } catch {
      return undefined;
    }
  }

  /** Move one agent run to the new version now (Move now): here when this hub drains, else on the old version. */
  async moveWork(run: RunId): Promise<void> {
    const drain = this.#o.handover?.drain;
    if (drain?.draining === true) { if (!await drain.handOver(run)) throw reject(409, 'NOT_MOVABLE', 'That can\'t move now: it finishes where it is.'); return; }
    const peer = await this.#drainingPeer();
    if (peer === undefined) throw reject(409, 'NOT_UPDATING', 'Nothing is moving to a new version now.');
    const moved = await callControl(peer.control, { id: 'move', token: peer.token, command: 'run.handover', args: { run } }, 30_000);
    if (typeof moved !== 'object' || moved === null || Array.isArray(moved) || moved['moved'] !== true) throw reject(409, 'NOT_MOVABLE', 'That can\'t move now: it finishes where it is.');
  }

  /** Stop everything left on the old version and finish now (what can move moves, the rest stops). */
  async finishDrain(by: ActorId): Promise<void> {
    const drain = this.#o.handover?.drain;
    if (drain?.draining === true) { await drain.finish(by); return; }
    const peer = await this.#drainingPeer();
    if (peer === undefined) throw reject(409, 'NOT_UPDATING', 'Nothing is moving to a new version now.');
    await callControl(peer.control, { id: 'finish', token: peer.token, command: 'drain.finish', args: { by } }, 120_000);
  }

  /** Stop one run an update waits for. */
  async stopWork(run: RunId, by: ActorId): Promise<void> {
    await this.#o.cancelRun(run, by);
  }

  // ─── Finding updates ────────────────────────────────────────────────────────

  #keys(): readonly TrustedKey[] {
    return this.#o.keys ?? trustedKeys(this.#o.settings.keysFile);
  }

  /** Check the channel for a newer version; `force` checks even when the setting is off (Check now). */
  async check(force = false): Promise<void> {
    if (!force && !this.#settings.check) return;
    const now = this.#o.clock();
    try {
      const channel = this.#settings.channel;
      const seen = await this.#feedSeen();
      const result = await checkFeed({
        baseUrl: this.#o.settings.baseUrl, keys: this.#keys(), version: this.#o.version, channel, now,
        ...(this.#o.fetch === undefined ? {} : { fetch: this.#o.fetch }),
        ...(seen[channel] === undefined ? {} : { seen: seen[channel] }),
      });
      await this.#o.store.meta?.set(FEED_SEEN_KEY, JSON.stringify({ ...seen, [channel]: result.seen }));
      this.#lastCheck = { at: now, ok: true };
      if (result.found === undefined) {
        this.#found = undefined;
      } else {
        const { combined, manifests } = result.found;
        const target = manifests.find((m) => m.manifest.version === combined.to);
        if (target === undefined) throw new Error(`no release notes for ${combined.to}`);
        const before = this.#found?.view.version;
        this.#saveManifests(manifests);
        this.#found = { combined, target, view: this.#available(combined, now) };
        if (this.#report?.to !== combined.to) this.#report = undefined;
        if (before !== combined.to) await this.#tellAdmins(combined);
      }
    } catch (error) {
      this.#lastCheck = { at: now, ok: false, error: error instanceof Error ? error.message : String(error) };
      this.#o.log.warn('updates.check.failed', { error: this.#lastCheck.error });
    }
    await this.#o.store.meta?.set(LAST_CHECK_KEY, JSON.stringify(this.#lastCheck));
  }

  /** What earlier checks saw, by channel. */
  async #feedSeen(): Promise<Record<string, FeedSeen>> {
    const saved = await this.#o.store.meta?.get(FEED_SEEN_KEY);
    if (saved === undefined) return {};
    const parsed = z.record(z.string(), FeedSeen).safeParse(JSON.parse(saved));
    return parsed.success ? parsed.data : {};
  }

  /** Every key a channel index has revoked, ever. */
  async #revoked(): Promise<string[]> {
    return [...new Set(Object.values(await this.#feedSeen()).flatMap((seen) => seen.revokedKeys))];
  }

  #available(combined: CombinedUpdate, now: number): AvailableUpdate {
    return {
      version: combined.to, versions: [...combined.versions], steppingStones: [...combined.steppingStones], rolling: combined.rolling, rollingWhy: [...combined.rollingWhy],
      frontendRefresh: combined.frontendRefresh, destructive: [...combined.destructive], actions: [...combined.actions], notes: [...combined.notes], warnings: [...combined.warnings],
      extraCapabilities: combined.updater.capabilities.filter((c) => !DEFAULT_UPDATER_CAPABILITIES.some((d) => d === c)),
      customUpdater: combined.updater.kind === 'custom', ...(combined.updater.why === null || combined.updater.why === '' ? {} : { updaterWhy: combined.updater.why }), foundAt: now,
    };
  }

  #saveManifests(manifests: readonly VerifiedManifest[]): void {
    const dir = join(this.#o.data, 'updates', 'manifests');
    mkdirSync(dir, { recursive: true });
    for (const m of manifests) {
      writeFileSync(join(dir, `${m.manifest.version}.json`), m.bytes);
      writeFileSync(join(dir, `${m.manifest.version}.json.sig`), m.signature);
    }
  }

  async #admins(): Promise<ActorId[]> {
    const actors = await allRows(this.#o.store.table('actors'), { where: { kind: 'user' } });
    return actors.filter((actor) => actor.kind === 'user' && actor.role === 'admin' && !actor.disabled).map((actor) => actor.id);
  }

  async #tellAdmins(combined: CombinedUpdate): Promise<void> {
    const title = combined.notes[0]?.notes.title ?? '';
    for (const user of await this.#admins()) {
      await this.#o.notify({
        user, reason: 'update', title: `fnloom ${combined.to} is ready`, body: title === '' ? 'See what changed and install it from Settings › Updates.' : title,
        link: { updates: 'settings' }, key: 'update:available',
      }).catch((error: unknown) => { this.#o.log.warn('updates.notify.failed', {}, error); });
    }
  }

  // ─── The compatibility check ────────────────────────────────────────────────

  /** This hub's facts for a check. */
  async facts(): Promise<CheckFacts> {
    const base = await this.#o.facts();
    let freeBytes: number | undefined;
    try { const fs = statfsSync(this.#o.data); freeBytes = fs.bavail * fs.bsize; } catch { freeBytes = undefined; }
    const db = join(this.#o.data, 'hub.sqlite');
    const running = (await this.activity()).length;
    return {
      ...base, hub: { ...base.hub, launcher: this.#o.settings.launcher !== '', ...(this.#o.handover?.frontDoor === true ? { frontDoorProtocol: FRONT_DOOR_PROTOCOL } : {}) },
      data: { tables: [], ...(existsSync(db) ? { dbBytes: statSync(db).size } : {}), ...(freeBytes === undefined ? {} : { freeBytes }) },
      settings: [...(base.settings ?? Object.keys(process.env).filter((name) => name.startsWith('FNLOOM_')))],
      activity: { runs: running, systems: base.systems.filter((s) => s.connected).length },
    };
  }

  /** Answer a probe: read-only, through the store, never a denied table. */
  async probe(probe: Probe): Promise<ProbeAnswer> {
    try {
      if (probe.op === 'meta') return { id: probe.id, ok: true, value: (await this.#o.store.meta?.list('schema'))?.length ?? 0 };
      if (probe.op === 'size') return { id: probe.id, ok: true, value: existsSync(join(this.#o.data, 'hub.sqlite')) ? statSync(join(this.#o.data, 'hub.sqlite')).size : 0 };
      const table = probe.table ?? '';
      if (isDeniedTable(table)) return { id: probe.id, ok: false, error: `${table} can't be read by an update` };
      // a table this version doesn't have holds nothing
      if (!isTableName(table)) return { id: probe.id, ok: true, value: probe.op === 'count' ? 0 : false };
      const count = await Promise.race([
        // a whole table's rows (a probe's `where` is read by a later protocol)
        this.#o.store.table(table).count(),
        new Promise<never>((_, fail) => { setTimeout(() => { fail(new Error('the question took too long')); }, probe.timeoutMs).unref(); }),
      ]);
      return { id: probe.id, ok: true, value: probe.op === 'count' ? count : count > 0 };
    } catch (error) {
      return { id: probe.id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** An artifact of the target, downloaded and verified into the update folder. */
  async #artifact(id: string, dir: string, found: Found): Promise<string> {
    const artifact = found.target.manifest.artifacts.find((a) => a.id === id);
    if (artifact === undefined) throw reject(409, 'NO_ARTIFACT', `fnloom ${found.combined.to} has no ${id}`);
    const file = join(dir, id === 'checker' ? 'check.mjs' : id === 'updater' ? 'updater.mjs' : artifactFileName(artifact));
    await downloadVerified(artifact, file, { version: this.#o.version, ...(this.#o.fetch === undefined ? {} : { fetch: this.#o.fetch }) });
    return file;
  }

  /** Run the target's checker on this hub. */
  async checkCompatibility(): Promise<CheckReport> {
    const found = this.#found;
    if (found === undefined) throw reject(409, 'NOTHING_FOUND', 'There is no update to check.');
    const dir = join(this.#o.data, 'updates', 'checkers', found.combined.to);
    const file = await this.#artifact('checker', dir, found);
    const target = { combined: found.combined, artifacts: found.target.manifest.artifacts, checker: found.combined.to };
    this.#report = await runChecker(file, { facts: await this.facts(), target, answer: (probes) => Promise.all(probes.map((p) => this.probe(p))) });
    return this.#report;
  }

  // ─── Installing ─────────────────────────────────────────────────────────────

  /**
   * Rows an installer no longer runs end as interrupted: without a launcher every open row is left over; with one, each
   * open row whose installer (or going back) the launcher says it doesn't run. A launcher that can't be asked leaves
   * them as they are.
   */
  async reconcile(): Promise<void> {
    const open = (await allRows(this.#o.store.table('updates'), {})).filter((row) => !FINISHED_STATES.includes(row.state));
    for (const row of open) {
      let running: boolean;
      if (this.#o.settings.launcher === '') {
        running = false;
      } else {
        try {
          const answer = await callControl(this.#o.settings.launcher, { id: 'status', token: this.#hubToken(row.id, ['read']), command: 'updater.status', args: {} }, 10_000);
          running = typeof answer === 'object' && answer !== null && !Array.isArray(answer) && answer['running'] === true;
        } catch {
          continue;
        }
      }
      if (!running) await this.#finish(row.id, 'interrupted', `This update stopped at "${row.step ?? row.state}" and nothing is running it any more. fnloom carries on as it is.`);
    }
  }

  /** Start installing the update found: verify its updater and hand it to the launcher with a token. */
  install(input: { readonly version: string; readonly allowData: boolean; readonly dryRun: boolean }, by: string): Promise<UpdateRecord> {
    // the check for an update under way and the new row are one step: two clicks never start two
    const next = this.#installing.then(() => this.#install(input, by), () => this.#install(input, by));
    this.#installing = next.catch(() => undefined);
    return next;
  }

  async #install(input: { readonly version: string; readonly allowData: boolean; readonly dryRun: boolean }, by: string): Promise<UpdateRecord> {
    const found = this.#found;
    if (found?.combined.to !== input.version) throw reject(409, 'NOT_FOUND', `fnloom ${input.version} isn't the update found here; check again.`);
    if (this.#o.settings.launcher === '') throw reject(409, 'NO_LAUNCHER', 'Installing needs fnloom start (or the desktop app).');
    await this.reconcile();
    const open = (await allRows(this.#o.store.table('updates'), {})).find((row) => !FINISHED_STATES.includes(row.state));
    if (open !== undefined) throw reject(409, 'IN_PROGRESS', `An update to ${open.to} is already under way.`);
    if (found.combined.updater.controlProtocol.min > CONTROL_PROTOCOL) throw reject(409, 'TOO_OLD', `fnloom ${input.version} needs a newer installer channel: update to ${found.combined.steppingStones[0] ?? 'an earlier version'} first.`);
    // the default updater runs the standard workflow, so it gets the standard set; a release asks for anything beyond it
    const { updater } = found.combined;
    const asked = updater.kind === 'default' ? [...new Set([...DEFAULT_UPDATER_CAPABILITIES, ...updater.capabilities])] : updater.capabilities;
    // reading or changing data directly needs the release's own reason, and a person's yes (allowData)
    const data = asked.filter((c) => DATA_CAPABILITIES.some((d) => d === c));
    if (data.length > 0 && (updater.why === null || updater.why.trim() === '')) throw reject(409, 'CAPABILITIES', `This update's installer asks to work on your data directly (${data.join(', ')}) without saying why, so it isn't installed.`);
    const { granted, refused } = grantCapabilities(asked, { allowData: input.allowData });
    if (refused.length > 0) throw reject(409, 'CAPABILITIES', `This update's installer asks for more than it may have: ${refused.join(', ')}.`);
    const now = this.#o.clock();
    const id = `upd_${randomUUID()}`;
    const dir = join(this.#o.data, 'updates', id);
    mkdirSync(dir, { recursive: true });
    const row: UpdateRecord = {
      id, from: this.#o.version, to: input.version, path: [...found.combined.versions], state: 'approved', step: 'Getting the installer',
      rolling: found.combined.rolling && this.#o.handover?.frontDoor === true && this.#o.settings.launcher !== '', by, startedAt: now,
      dryRun: input.dryRun, log: [{ at: now, text: input.dryRun ? 'A dry run was started.' : 'Install was started.' }],
      ...(this.#report?.to === input.version ? { report: this.#report } : {}),
    };
    await this.#o.store.table('updates').insert(row);
    // the old version finishes its work for up to an hour (or what the release or this hub's setting says), never past
    // the fixed hard limit
    const drainHard = DRAIN_HARD;
    const drainSoft = Math.min(updater.drainSoft ?? this.#o.settings.drainSoft, drainHard);
    // beside the running version only when every version on the path allows it and a front door can switch (§5.5)
    const rolling = found.combined.rolling && this.#o.handover?.frontDoor === true && this.#o.settings.launcher !== '';
    const plan: StoredPlan = {
      update: id, from: this.#o.version, to: input.version, combined: found.combined, artifacts: found.target.manifest.artifacts, manifestSha256: found.target.sha256, dryRun: input.dryRun,
      timeouts: { drainSoft, drainHard, start: 600_000, ready: 120_000, probation: this.#o.settings.probation ?? 300_000 }, rolling,
    };
    writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan));
    try {
      await this.#artifact('updater', dir, found);
      const token = this.mint(id, granted, now + drainHard + 2 * 3_600_000);
      // the launcher finds the installer and its hash in the update's folder; the request only says which update
      await callControl(this.#o.settings.launcher, { id: 'run', token: this.#hubToken(id, ['read', 'instances']), command: 'updater.run', args: { update: id, token } });
    } catch (error) {
      await this.#finish(id, 'failed', `The installer couldn't be started: ${error instanceof Error ? error.message : String(error)}. Nothing was changed.`);
      throw error;
    }
    return row;
  }

  /** Mint a capability token for an update. */
  mint(update: string, caps: Parameters<typeof mintToken>[1]['caps'], exp: number): string {
    if (this.#key === undefined) throw new Error('the update service is not started');
    return mintToken(this.#key.privateKey, { update, caps, iat: this.#o.clock(), exp });
  }

  /** A short token for this hub's own request to the launcher (never given to an installer). */
  #hubToken(update: string, caps: Parameters<typeof mintToken>[1]['caps']): string {
    if (this.#key === undefined) throw new Error('the update service is not started');
    const now = this.#o.clock();
    return mintToken(this.#key.privateKey, { update, caps, iat: now, exp: now + 3_600_000, hub: true });
  }

  /** Whether this hub can stop and start itself (a launcher runs it). */
  canRestart(): boolean {
    return this.#o.settings.launcher !== '';
  }

  /**
   * Start this same version again (a short stop, done by the launcher, as an update's): what an installed extension
   * needs to load. It asks a moment after it answers, since the stop ends this process; the launcher keeps the new start
   * only once it is ready, or starts this one again.
   */
  restart(reason: string): void {
    if (this.#o.settings.launcher === '') throw reject(409, 'NO_LAUNCHER', 'This hub can’t start itself again: stop it and start it again (fnloom start, or the desktop app, do it for you).');
    const current = readCurrent(this.#o.data);
    // this version's own runtime: the one current.json names, else the one staged for it (never another version's)
    const staged = join(runtimesDir(this.#o.data), this.#o.version);
    const runtime = current !== undefined && current.version === this.#o.version ? current.path : existsSync(join(staged, '.verified')) ? staged : '';
    const token = this.mint(`restart_${randomUUID()}`, ['read', 'instances'], this.#o.clock() + 3_600_000);
    this.#o.log.info('hub.restart', { reason });
    const timer = setTimeout(() => {
      void callControl(this.#o.settings.launcher, { id: 'restart', token, command: 'instance.start', args: { runtime, version: this.#o.version } }, 900_000)
        .catch((error: unknown) => { this.#o.log.warn('hub.restart.failed', { reason }, error); });
    }, 500);
    timer.unref();
  }

  /**
   * Whether this hub may go back to an older version: not when the update that brought it here changed data that
   * version can't read (a data change or a removal: the copy made before it would have to be put back, which isn't
   * offered yet). Going to a newer version, or back over updates that only added, is fine.
   */
  async #canGoBack(version: string): Promise<{ ok: boolean; why?: string }> {
    if (compareVersions(version, this.#o.version) >= 0) return { ok: true };
    const rows = (await allRows(this.#o.store.table('updates'), { where: { to: this.#o.version } }))
      .filter((row) => (row.state === 'done' || row.state === 'done-with-problems') && !row.dryRun && compareVersions(row.from, this.#o.version) < 0)
      .sort((a, b) => b.startedAt - a.startedAt);
    for (const row of rows) {
      let plan: StoredPlan | undefined;
      try { plan = this.#plan(row.id); } catch { plan = undefined; }
      const changes = plan === undefined ? [] : [
        ...plan.combined.destructive.map((change) => change.what),
        ...plan.combined.migrations.filter((m) => m.kind === 'data' || m.kind === 'contract').map((m) => `data step ${m.id}`),
      ];
      if (changes.length === 0) continue;
      const copy = row.backup === undefined ? '' : ` The copy of your data made before it is kept at ${row.backup}.`;
      return { ok: false, why: `Going back to ${version} isn't possible here: updating to ${this.#o.version} changed your data in a way ${version} can't read (${changes.join('; ')}).${copy}` };
    }
    return { ok: true };
  }

  /** Go back to the runtime before (a short stop, done by the launcher). */
  async rollback(by: string): Promise<void> {
    if (this.#o.settings.launcher === '') throw reject(409, 'NO_LAUNCHER', 'Going back needs fnloom start (or the desktop app).');
    const current = readCurrent(this.#o.data);
    if (current?.previous === undefined) throw reject(409, 'NO_PREVIOUS', 'There is no earlier version kept on this computer to go back to.');
    const allowed = await this.#canGoBack(current.previous.version);
    if (!allowed.ok) throw reject(409, 'DATA_CHANGED', allowed.why ?? "Going back isn't possible here.");
    await this.reconcile();
    const open = (await allRows(this.#o.store.table('updates'), {})).find((row) => !FINISHED_STATES.includes(row.state));
    if (open !== undefined) throw reject(409, 'IN_PROGRESS', `An update to ${open.to} is already under way.`);
    const now = this.#o.clock();
    const id = `upd_${randomUUID()}`;
    await this.#o.store.table('updates').insert({
      id, from: this.#o.version, to: current.previous.version, path: [current.previous.version], state: 'starting', step: 'Going back', rolling: false, by, startedAt: now, dryRun: false,
      log: [{ at: now, text: `Going back to ${current.previous.version}.` }],
    });
    try {
      // the launcher answers once it has taken it on, then stops this hub; the hub it starts records how it ended
      await callControl(this.#o.settings.launcher, { id: 'rollback', token: this.#hubToken(id, ['read', 'instances', 'progress']), command: 'runtime.rollback', args: { update: id } });
    } catch (error) {
      if (this.#stopping) return;
      const message = error instanceof Error ? error.message : String(error);
      await this.#finish(id, 'failed', `Couldn't go back to ${current.previous.version}: ${message}. Nothing was changed.`);
      throw reject(409, 'ROLLBACK_FAILED', `Couldn't go back to ${current.previous.version}: ${message}`);
    }
  }

  // ─── Asks and actions ───────────────────────────────────────────────────────

  /** Answer an installer's question (checked against its type). */
  async answer(askId: string, answer: Json, by: ActorId): Promise<void> {
    const table = this.#o.store.table('updateAsks');
    const ask = await table.get(askId);
    if (ask?.status !== 'open') throw reject(404, 'NO_QUESTION', 'That question is not waiting for an answer.');
    const problems = await this.#o.checkType(ask.type, answer);
    if (problems.length > 0) throw reject(422, 'ANSWER_INVALID', problems.join('; '));
    await table.update(askId, { status: 'answered', answer, answeredBy: by, answeredAt: this.#o.clock() });
    await this.#log(ask.update, `Answered: ${ask.title}`);
  }

  /** Mark a required action done, or skip one that doesn't block. */
  async actionDone(id: string, skip: boolean, by: ActorId): Promise<void> {
    const table = this.#o.store.table('updateActions');
    const action = await table.get(id);
    if (action === undefined) throw reject(404, 'NO_ACTION', 'No such action.');
    if (skip && action.action.blocking) throw reject(409, 'BLOCKING', 'This one needs doing before the update can go on.');
    await table.update(id, { status: skip ? 'skipped' : 'done', doneBy: by, doneAt: this.#o.clock() });
  }

  // ─── The control channel ────────────────────────────────────────────────────

  /** Answer one control request: the token, the capability, the key, the audit, then the command. */
  async handle(request: ControlRequest): Promise<ControlResponse> {
    const fail = (code: string, message: string): ControlResponse => ({ id: request.id, ok: false, error: { code, message } });
    const rule = commandRule(request.command);
    if (rule?.endpoint !== 'hub') return fail('UNKNOWN_COMMAND', `this hub has no command ${request.command}`);
    if (this.#key === undefined) return fail('NOT_READY', 'not started');
    const verified = verifyToken(this.#key.publicKey, request.token, this.#o.clock());
    if (!verified.ok) return fail('FORBIDDEN', verified.why);
    const { claims } = verified;
    if (!claims.caps.includes(rule.capability)) return this.#audit(request, claims.update, rule.capability, fail('FORBIDDEN', `this installer may not ${request.command} (it needs ${rule.capability})`));
    const row = await this.#o.store.table('updates').get(claims.update);
    if (row === undefined) return fail('NO_UPDATE', 'no such update');
    if (FINISHED_STATES.includes(row.state) && rule.capability !== 'read') return fail('FINISHED', `this update is ${row.state}`);
    if (request.key !== undefined && rule.mutates) {
      const done = (await this.#o.store.table('updateCommands').find({ where: { key: request.key }, limit: 5 })).items.find((c) => c.ok && c.update === claims.update);
      if (done !== undefined) return { id: request.id, ok: true, result: done.result ?? null };
    }
    // a command from the installer shows it is alive: its holds last another while
    this.#renew(claims.update);
    const dryRun = request.dryRun || row.dryRun;
    let response: ControlResponse;
    try {
      const result = rule.mutates && dryRun && !['progress.report', 'update.finish', 'person.notify'].includes(request.command)
        ? { dryRun: true, would: request.command, args: request.args }
        : await this.#run(request.command, request.args, row);
      response = { id: request.id, ok: true, result: toJson(result) };
    } catch (error) {
      response = fail(typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'FAILED', error instanceof Error ? error.message : String(error));
    }
    return rule.mutates || !response.ok ? this.#audit(request, claims.update, rule.capability, response) : response;
  }

  async #audit(request: ControlRequest, update: string, capability: string, response: ControlResponse): Promise<ControlResponse> {
    await this.#o.store.table('updateCommands').insert({
      id: `cmd_${randomUUID()}`, update, command: request.command, capability, ...(request.key === undefined ? {} : { key: request.key }), argsHash: argsHash(request.args),
      dryRun: request.dryRun, ok: response.ok, ...(response.ok ? { result: response.result } : { error: response.error.message }), by: 'updater', at: this.#o.clock(), took: 0,
    }).catch((error: unknown) => { this.#o.log.warn('updates.audit.failed', { command: request.command }, error); });
    return response;
  }

  #plan(update: string): StoredPlan {
    return StoredPlan.parse(JSON.parse(readFileSync(join(this.#o.data, 'updates', update, 'plan.json'), 'utf8')));
  }

  async #run(command: string, args: Readonly<Record<string, Json>>, row: UpdateRecord): Promise<unknown> {
    const now = this.#o.clock();
    switch (command) {
      case 'plan.read': return this.#plan(row.id);
      case 'instances.list': return [{ id: this.#o.boot, version: this.#o.version, pid: process.pid, role: 'active' }];
      case 'instance.activity': return this.activity();
      case 'instance.health': {
        const handover = this.#o.handover;
        const role = handover?.drain.draining === true ? 'draining' : handover?.standby() === true ? 'standby' : 'active';
        return { ok: true, version: this.#o.version, boot: this.#o.boot, role, draining: role === 'draining' };
      }
      case 'hub.activate': {
        const handover = this.#o.handover;
        if (handover === undefined) throw Object.assign(new Error('this hub has no handover'), { code: 'UNSUPPORTED' });
        if (handover.drain.draining) throw Object.assign(new Error('a draining hub is not made active again this way: resume it'), { code: 'DRAINING' });
        await handover.activate();
        await this.#log(row.id, `fnloom ${this.#o.version} took over new work.`);
        return { active: true };
      }
      case 'run.handover': {
        const drain = this.#o.handover?.drain;
        const run = typeof args['run'] === 'string' ? args['run'] : '';
        if (drain === undefined || run === '') throw Object.assign(new Error('no run to move'), { code: 'NO_RUN' });
        const to = typeof args['to'] === 'string' ? args['to'] : undefined;
        return { moved: await drain.handOver(RunId.parse(run), to) };
      }
      case 'drain.finish': {
        const handover = this.#o.handover;
        if (handover?.drain.draining !== true) return { moved: 0, stopped: 0 };
        const by = typeof args['by'] === 'string' && args['by'] !== '' ? ActorId.parse(args['by']) : row.by === 'automatically' ? handover.hubActor : ActorId.parse(row.by);
        const done = await handover.drain.finish(by);
        await this.#log(row.id, `Stopped everything left on the old version: ${String(done.moved)} moved, ${String(done.stopped)} stopped.`);
        return done;
      }
      case 'facts.read': return this.facts();
      case 'db.probe': return this.probe(Probe.parse(args));
      case 'policy.read': return { capabilities: [...DEFAULT_UPDATER_CAPABILITIES], drainSoft: this.#o.settings.drainSoft };
      case 'update.heartbeat': return { ok: true };
      case 'intake.hold': {
        const what = typeof args['what'] === 'string' ? args['what'] : 'work';
        this.#holds.set(`${row.id}:${what}`, { update: row.id, what, expires: now + this.#o.settings.holdFor });
        if (!this.#o.intake.held()) { this.#o.intake.hold(); this.#heldByUs = true; }
        await this.#log(row.id, 'This hub stopped taking new work.');
        return { held: true };
      }
      case 'intake.resume': {
        for (const key of [...this.#holds.keys()]) if (key.startsWith(`${row.id}:`)) this.#holds.delete(key);
        // the update came back to this hub: its drain ends, and it is ready and takes work again
        const drain = this.#o.handover?.drain;
        if (drain?.draining === true && drain.update === row.id) { drain.cancel(); await this.#log(row.id, 'This version took its work back.'); }
        this.#release();
        return { held: this.#o.intake.held() };
      }
      case 'drain.start': {
        this.#drain = { update: row.id, startedAt: now };
        const drain = this.#o.handover?.drain;
        if (args['mode'] === 'handover') {
          if (drain === undefined) throw Object.assign(new Error('this hub can\'t hand its work over'), { code: 'UNSUPPORTED' });
          const plan = this.#plan(row.id);
          const to = typeof args['to'] === 'string' && args['to'] !== '' ? args['to'] : undefined;
          drain.start({ update: row.id, version: plan.to, refresh: plan.combined.frontendRefresh, ...(to === undefined ? {} : { to }) });
          await this.#log(row.id, `fnloom ${this.#o.version} is handing its work to ${plan.to}.`);
        }
        return { started: true };
      }
      case 'drain.status': {
        const drain = this.#o.handover?.drain;
        if (drain?.draining === true) {
          const status = await drain.status();
          return { settled: status.settled, left: status.left, since: status.since, items: status.items, moved: status.moved };
        }
        const left = (await this.activity()).length;
        return { settled: left === 0, left, since: this.#drain?.startedAt ?? now };
      }
      case 'backup.make': {
        if (this.#o.backup === undefined) return { made: false, why: 'This database is backed up by its deployment.' };
        const file = await backupBeforeMigrate({
          backup: this.#o.backup, dir: join(this.#o.data, 'backups'), from: row.from, to: row.to, keep: 3, days: 14, clock: this.#o.clock, log: this.#o.log,
        });
        if (file !== undefined) await this.#o.store.table('updates').update(row.id, { backup: file });
        return { made: file !== undefined, file: file ?? null };
      }
      case 'backup.list': {
        const dir = join(this.#o.data, 'backups');
        return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.sqlite')) : [];
      }
      case 'runtime.stage': {
        const plan = this.#plan(row.id);
        const version = typeof args['version'] === 'string' ? args['version'] : plan.to;
        if (version !== plan.to) throw Object.assign(new Error(`only ${plan.to} is in this update's verified release notes`), { code: 'NOT_IN_MANIFEST' });
        // the manifest is read again from disk and checked again: the runtime is staged only from verified notes
        const manifest = await this.#manifestFromDisk(version);
        const platform = `runtime-${process.platform}-${process.arch}`;
        const artifact = manifest.manifest.artifacts.find((a) => a.id === platform);
        if (artifact === undefined) throw Object.assign(new Error(`fnloom ${version} has no ready-made version for this computer`), { code: 'NO_RUNTIME' });
        const path = await stageRuntime({ data: this.#o.data, version, artifact, manifestSha256: manifest.sha256, hubVersion: this.#o.version, ...(this.#o.fetch === undefined ? {} : { fetch: this.#o.fetch }) });
        await this.#log(row.id, `The new version was downloaded and checked (${artifact.name}).`);
        return { path, version };
      }
      case 'person.ask': {
        const ask = UpdateAsk.parse({ ...args, id: `ask_${randomUUID()}`, update: row.id, status: 'open', createdAt: now });
        await this.#o.store.table('updateAsks').insert(ask);
        const to = ask.to === 'admins' || (ask.to === 'installer' && row.by === 'automatically') ? await this.#admins() : [ActorId.parse(ask.to === 'installer' ? row.by : ask.to)];
        for (const user of to) {
          await this.#o.notify({ user, reason: 'update', title: ask.title, body: ask.why === '' ? 'The update to fnloom is waiting for your answer.' : ask.why, link: { updates: 'settings' }, key: `update-ask:${ask.id}` }).catch(() => undefined);
        }
        await this.#setState(row.id, 'asking', ask.title);
        return { id: ask.id };
      }
      case 'person.answer': {
        const ask = await this.#o.store.table('updateAsks').get(typeof args['ask'] === 'string' ? args['ask'] : '');
        if (ask?.update !== row.id) throw Object.assign(new Error('no such question'), { code: 'NO_QUESTION' });
        return { status: ask.status, ...(ask.answer === undefined ? {} : { answer: ask.answer }) };
      }
      case 'person.notify': {
        const users = row.by === 'automatically' ? await this.#admins() : [ActorId.parse(row.by)];
        const title = typeof args['title'] === 'string' ? args['title'] : 'Update';
        const body = typeof args['text'] === 'string' ? args['text'] : '';
        for (const user of users) await this.#o.notify({ user, reason: 'update', title, body, link: { updates: 'settings' } }).catch(() => undefined);
        return { sent: users.length };
      }
      case 'progress.report': {
        const step = typeof args['step'] === 'string' ? args['step'] : '';
        const report = args['report'];
        if (report !== undefined && report !== null) {
          const checked = CheckReport.parse(report);
          await this.#o.store.table('updates').update(row.id, { report: checked });
          this.#report = checked;
        }
        await this.#setState(row.id, STEP_STATES[step] ?? row.state, typeof args['message'] === 'string' ? args['message'] : STEP_WORDS[step] ?? step);
        return { ok: true };
      }
      case 'update.finish': {
        const named = typeof args['state'] === 'string' ? args['state'] : '';
        const state: UpdateState = named === 'done' || named === 'cancelled' || named === 'interrupted' || named === 'done-with-problems' || named === 'rolled-back' ? named : 'failed';
        await this.#finish(row.id, state, typeof args['outcome'] === 'string' ? args['outcome'] : '');
        return { ok: true };
      }
      default: throw Object.assign(new Error(`${command} isn't served here yet`), { code: 'UNSUPPORTED' });
    }
  }

  async #manifestFromDisk(version: string): Promise<VerifiedManifest> {
    const dir = join(this.#o.data, 'updates', 'manifests');
    const bytes = readFileSync(join(dir, `${version}.json`));
    const signature = readFileSync(join(dir, `${version}.json.sig`), 'utf8');
    const manifest = ReleaseManifest.parse(JSON.parse(bytes.toString('utf8')));
    const keys = this.#keys();
    // verified again: the file on disk is only a cache
    const problem = signatureProblem(bytes, signature, manifest.keyId, keys, { now: this.#o.clock(), revoked: await this.#revoked() });
    if (problem !== undefined) throw new Error(`the release notes for ${version} can't be trusted: ${problem}`);
    return { manifest, bytes, signature, sha256: createHash('sha256').update(bytes).digest('hex') };
  }

  async #setState(update: string, state: UpdateState, step: string): Promise<void> {
    await this.#o.store.table('updates').update(update, { state, step });
  }

  async #log(update: string, text: string): Promise<void> {
    const row = await this.#o.store.table('updates').get(update);
    if (row === undefined) return;
    await this.#o.store.table('updates').update(update, { log: [...row.log, { at: this.#o.clock(), text }].slice(-200) });
  }

  /** Record how an update ended, release its holds, and tell the person who started it. */
  async #finish(update: string, state: UpdateState, outcome: string): Promise<void> {
    const row = await this.#o.store.table('updates').get(update);
    if (row === undefined || FINISHED_STATES.includes(row.state)) return;
    const now = this.#o.clock();
    await this.#o.store.table('updates').update(update, { state, outcome, endedAt: now, step: outcome, log: [...row.log, { at: now, text: outcome }].slice(-200) });
    for (const key of [...this.#holds.keys()]) if (key.startsWith(`${update}:`)) this.#holds.delete(key);
    this.#release();
    for (const ask of await allRows(this.#o.store.table('updateAsks'), { where: { update } })) {
      if (ask.status === 'open') await this.#o.store.table('updateAsks').update(ask.id, { status: 'cancelled' });
    }
    if (state === 'done' && !row.dryRun) await this.#afterActions(row);
    const users = row.by === 'automatically' ? await this.#admins() : [ActorId.parse(row.by)];
    for (const user of users) {
      await this.#o.notify({
        user, reason: 'update', title: state === 'done' ? (row.dryRun ? 'The dry run finished' : `Updated to fnloom ${row.to}`) : `fnloom ${row.to} wasn't installed`,
        body: outcome === '' ? 'See Settings › Updates.' : outcome, link: { updates: 'settings' }, key: 'update:available', tone: state === 'done' ? 'ok' : 'failed',
      }).catch(() => undefined);
    }
  }

  /** A release's actions for after the update: one row each, and an inbox item for the people they are for. */
  async #afterActions(row: UpdateRecord): Promise<void> {
    const plan = existsSync(join(this.#o.data, 'updates', row.id, 'plan.json')) ? this.#plan(row.id) : undefined;
    for (const raw of plan?.combined.actions ?? []) {
      const action = RequiredAction.parse(raw);
      if (action.when !== 'after') continue;
      const id = `${row.to}:${action.id}`;
      if (await this.#o.store.table('updateActions').get(id) !== undefined) continue;
      await this.#o.store.table('updateActions').insert({ id, version: row.to, action, status: 'open' });
      for (const user of await this.#admins()) {
        await this.#o.notify({ user, reason: 'update', title: 'Something to do after the update', body: action.text, link: { updates: 'settings' }, key: `update-action:${id}` }).catch(() => undefined);
      }
    }
  }

  #renew(update: string): void {
    const until = this.#o.clock() + this.#o.settings.holdFor;
    for (const hold of this.#holds.values()) if (hold.update === update) hold.expires = until;
  }

  #release(): void {
    // a draining hub never takes work again by itself: it carries on draining until it stops or is resumed
    if (this.#holds.size === 0 && this.#heldByUs && this.#o.handover?.drain.draining !== true) {
      this.#o.intake.resume();
      this.#heldByUs = false;
    }
  }

  /** The watchdog: holds whose installer stopped renewing them lapse, and the hub takes work again. */
  lapse(): void {
    const now = this.#o.clock();
    for (const [key, hold] of this.#holds) {
      if (hold.expires > now) continue;
      this.#holds.delete(key);
      this.#o.log.warn('updates.hold.lapsed', { update: hold.update, what: hold.what });
      void this.#log(hold.update, 'The installer stopped answering, so fnloom carried on with its work.');
    }
    this.#release();
  }
}

/** The hub system's name, for checking an answer's gin type in the catalog. */
export const UPDATE_TYPES_SYSTEM = HUB_SYSTEM;
