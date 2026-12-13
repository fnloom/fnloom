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
import { execFile } from 'node:child_process';
import { createHash, randomUUID, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  ActorId, artifactFileName, FRONT_DOOR_PROTOCOL, HUB_ONLY_COMMANDS, CheckReport, compareVersions, CONTROL_PROTOCOL, DATA_CAPABILITIES, DEFAULT_UPDATER_CAPABILITIES, DRAIN_HARD, FINISHED_STATES, Json, ReleaseArtifact, ReleaseManifest, RequiredAction, UpdateAsk, UpdateSettings, commandRule,
  grantCapabilities, isDeniedTable, LastUpdateCheck, LockedUpdateSettings, Probe, UpdateCapability, compareVersions as compare, type GinTypeDef, type AvailableUpdate, type CheckFacts, type CombinedUpdate, type ControlRequest, type ControlResponse,
  type ProbeAnswer, RunId, type UpdateActionRecord, type UpdateNotesQuery, type UpdateNotesView, type UpdateStatus, UpdateActivityItem, type UpdateRecord, type UpdateState, type UpdatesView,
} from '@fnloom/core';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import type { NotificationInput } from '../chat/index.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { isTableName } from '../store/schema.ts';
import { autoDecision, personWait, type AutoDecision } from './auto.ts';
import { defaultPlace, knownZone } from '../execution/time.ts';
import { backupBeforeMigrate } from './backup.ts';
import type { HubDrain } from './drain.ts';
import { platformAnswer } from './platform.ts';
import type { EventBus } from '../bus.ts';
import { askPolicy, effectiveSettings, type UpdateApprovalDecision, type UpdateEvent, type UpdatePolicy } from './policy.ts';
import { lostSince, readRestoredNote, removeRestoredNote } from './restore.ts';
import { sqlProblem } from '../store/update-sql.ts';
import type { DataStep } from '../store/hub-meta.ts';
import { checkFeed, checkProblem, FeedSeen, type Fetcher, type VerifiedManifest } from './feed.ts';
import { signatureProblem, trustedKeys, type TrustedKey } from './keys.ts';
import { runChecker } from './sandbox.ts';
import { downloadVerified, readCurrent, runtimesDir, stageRuntime } from './stage.ts';
import { loadControlKey, mintToken, verifyToken } from './tokens.ts';
import { callControl, controlAddress, serveControl, serveControlTls, type ControlTls } from './wire.ts';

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
    /** `kubernetes`: no launcher; the platform (Helm, GitOps) starts and stops hubs (`platform.ts`). */
    readonly platform?: 'kubernetes' | undefined;
    /** A cluster's control port with mutual TLS (0 or no certificates: off). */
    readonly controlPort?: {
      readonly port: number; readonly host: string; readonly tls: ControlTls;
      /** Who may connect, by their client certificate's common name (default: the chart's update Jobs, `CLUSTER_CLIENTS`). */
      readonly clients?: Readonly<Record<string, ClusterClient>>;
    } | undefined;
  };
  /** This hub's intake (holding stops it taking work). */
  readonly intake: { hold(): void; resume(): void; held(): boolean };
  readonly notify: (input: NotificationInput) => Promise<unknown>;
  /** Where the hub's events about updates and their backups are told (`hub/update.*`, `hub/backup.*`); absent: nowhere. */
  readonly bus?: Pick<EventBus, 'publish'>;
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
  /**
   * Data steps the running version ships that an installer may run by id (`hub.run_step`), and how they run (recorded
   * in `_hub`, skipped once done). Absent: none.
   */
  readonly steps?: { list(): readonly DataStep[]; run(steps: readonly DataStep[]): Promise<Record<string, number>> };
  /** The hubs running on this data now, with their versions (for contract steps). */
  readonly instances?: () => Promise<ReadonlyArray<{ readonly boot: string; readonly version: string }>>;
  /** This hub's systems, for an installer with `systems` (moving one between hubs is the handover's). */
  readonly systems?: {
    list(): Promise<ReadonlyArray<{ readonly name: string; readonly version?: string | undefined; readonly status?: string | undefined }>>;
    stop(name: string): Promise<void>;
    update(name: string, version?: string): Promise<{ from: string; to: string }>;
    move?(name: string): Promise<unknown>;
  };
  /** The organization's update policy, when one is on (asked each time: a capability can turn off). */
  readonly policy?: () => UpdatePolicy | undefined;
  /** Whether a person is using fnloom: `active` now, `idle` (nobody for 10 minutes, no person's run just started). */
  readonly usage?: () => Promise<{ readonly idle: boolean; readonly active: boolean }>;
}

/** What starting an install takes. */
export interface InstallInput {
  readonly version: string;
  /** A person said yes to the installer reading or changing data directly. */
  readonly allowData: boolean;
  readonly dryRun: boolean;
  /** Already agreed to (an automatic install the settings allow): nobody is asked to go ahead. */
  readonly confirmed?: boolean;
  /** The organization's approvers approved it (after its dry run). */
  readonly approved?: boolean;
  /** Started by a cluster's update Job, which runs the installer itself (no launcher): its token is handed back. */
  readonly platform?: boolean;
}

/** An install waiting for the organization's approval (`_hub` `updates.approvals`). */
const Approval = z.object({
  /** The dry run's update id. */
  id: z.string(),
  version: z.string(),
  by: z.string(),
  allowData: z.boolean(),
  status: z.enum(['dry-run', 'pending', 'approved', 'refused', 'installed']),
  decidedBy: z.string().optional(),
  why: z.string().optional(),
  at: z.number(),
});
type Approval = z.infer<typeof Approval>;
const APPROVALS_KEY = 'updates.approvals';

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
  /** Agreed to before the installer started (an automatic install the settings allow, or an approved one): nobody is asked to go ahead. */
  confirmed: z.boolean().default(false),
  /** The organization's policy treats a check's warnings like its blocks. */
  blockOnWarn: z.boolean().default(false),
});
type StoredPlan = z.infer<typeof StoredPlan>;

/** The last check, as `_hub` keeps it. */
const LastCheck = LastUpdateCheck;

/** A value as JSON (what the audit and the channel carry). */
function toJson(value: unknown): Json {
  return Json.parse(JSON.parse(JSON.stringify(value ?? null)));
}

/** The settings key in `_hub`. */
const SETTINGS_KEY = 'updates.settings';
const LAST_CHECK_KEY = 'updates.lastCheck';
/** The token an update Job sends on the control port for the commands it sends without one of the hub's tokens. */
export const CLUSTER_TOKEN = 'mtls';

/** What a client of the cluster control port is: the precheck Job (reads), or the installer Jobs (reads, start the install, then the token's commands). */
export type ClusterClient = 'precheck' | 'installer';

/**
 * The control port's clients, by the common name of the client certificate the chart gives each update Job (a hub
 * pod's own server certificate, signed by the same authority, is none of them, so it is refused).
 */
export const CLUSTER_CLIENTS: Readonly<Record<string, ClusterClient>> = { 'fnloom-update-precheck': 'precheck', 'fnloom-update-installer': 'installer' };

/** What the precheck Job may read without a token. */
const CLUSTER_READS: readonly string[] = ['facts.read', 'db.probe', 'instance.health', 'instances.list'];
/** fnloom's own update site (anything else is a mirror). */
const DEFAULT_UPDATES_URL = 'https://fnloom.com/updates/v1';
/** Steps an update scheduled for later (`later.schedule`). */
const LATER_KEY = 'updates.later';
/** How long after an update its new version is on probation: no clean-up runs before, and an older version that ran within it still counts. */
const PROBATION = 300_000;
/** What earlier checks saw of each channel (sticky revocations, the newest index). */
const FEED_SEEN_KEY = 'updates.feedSeen';
/** The Updates page's state of a step, by the default workflow's step names. */
const STEP_STATES: Readonly<Record<string, UpdateState>> = {
  plan: 'checking', confirm: 'asking', stage: 'downloading', backup: 'backing-up', hold: 'stopping', drain: 'stopping', switch: 'starting', current: 'starting', finish: 'starting', standby: 'starting',
};
const STEP_WORDS: Readonly<Record<string, string>> = {
  plan: 'Checking it works with this hub', confirm: 'Waiting for your go-ahead', stage: 'Downloading and checking the new version', backup: 'Making a copy of your data',
  hold: 'Letting running work finish', drain: 'Letting running work finish', switch: 'Stopping, updating and starting again', standby: 'Starting the new version beside this one', current: 'Starting the new version', finish: 'Finishing',
  later: 'Setting clean-ups to run later',
};

/** A hash of some arguments, for the audit. */
function argsHash(args: unknown): string {
  return createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 16);
}

/** Updates on this hub. */
export class UpdateService {
  readonly #o: UpdateServiceOptions;
  #found: Found | undefined;
  /** What the next automatic install waits for. */
  #auto: { why?: string; at?: number } | undefined;
  /** What admins were last told an automatic install waits for (they are told once). */
  #toldWaiting = '';
  #report: CheckReport | undefined;
  #lastCheck: LastUpdateCheck | undefined;
  #settings = UpdateSettings.parse({});
  readonly #holds = new Map<string, Hold>();
  #drain: { update: string; startedAt: number } | undefined;
  #key: { privateKey: KeyObject; publicKey: KeyObject } | undefined;
  #server: { readonly address: string; close(): Promise<void> } | undefined;
  #tlsServer: { readonly address: string; close(): Promise<void> } | undefined;
  /** Tokens of installs a cluster's update Job started, handed to it once. */
  readonly #platformTokens = new Map<string, string>();
  #watchdog: NodeJS.Timeout | undefined;
  #heldByUs = false;
  /** One install at a time in this hub (the check for one under way and the new row are one step). */
  #installing: Promise<unknown> = Promise.resolve();
  #stopping = false;

  constructor(options: UpdateServiceOptions) {
    this.#o = options;
  }

  /** Where this hub serves its cluster control port (`host:port`), when it does. */
  get controlPortAddress(): string | undefined {
    return this.#tlsServer?.address;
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
    const port = this.#o.settings.controlPort;
    if (port !== undefined) {
      const clients = port.clients ?? CLUSTER_CLIENTS;
      this.#tlsServer = await serveControlTls(port, (request, peer) => {
        const client = Object.hasOwn(clients, peer?.name ?? '') ? clients[peer?.name ?? ''] : undefined;
        const refuse = (message: string): Promise<ControlResponse> => Promise.resolve({ id: request.id, ok: false, error: { code: 'FORBIDDEN', message } });
        if (client === undefined) return refuse(`the control port answers only the update Jobs, not ${peer?.name === undefined || peer.name === '' ? 'this certificate' : peer.name}`);
        if (request.token === CLUSTER_TOKEN) return this.#handleCluster(request, client);
        // a capability token's commands come only from the installer Jobs
        return client === 'installer' ? this.handle(request) : refuse('the precheck Job only reads');
      });
      this.#o.log.info('updates.control.port', { address: this.#tlsServer.address });
    }
    this.#watchdog = setInterval(() => { this.lapse(); }, 5_000);
    this.#watchdog.unref();
    this.#o.log.info('updates.control.listening', { address });
    // where a deployment's one-shot commands find this hub (`drain --wait`)
    try {
      mkdirSync(join(this.#o.data, 'run'), { recursive: true });
      writeFileSync(join(this.#o.data, 'run', 'hub.json'), `${JSON.stringify({ address: this.#server.address, pid: process.pid, boot: this.#o.boot, version: this.#o.version })}\n`);
    } catch (error) {
      this.#o.log.warn('updates.control.note.failed', {}, error);
    }
    // rows an installer no longer runs (a stop during an update, a launcher that restarted) end as interrupted
    void this.reconcile().catch((error: unknown) => { this.#o.log.warn('updates.reconcile.failed', {}, error); });
    // a restore the launcher made before this hub started: recorded in this database's history
    void this.#recordRestore().catch((error: unknown) => { this.#o.log.warn('updates.restore.record.failed', {}, error); });
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    clearInterval(this.#watchdog);
    await this.#server?.close();
    await this.#tlsServer?.close();
  }

  /**
   * A command without a token from an update Job the control port's authority vouched for: the reads it needs to check
   * an upgrade against the live hub (its facts, probes, instances), and, for the installer Job only, starting the
   * install it runs (`update.begin`).
   */
  async #handleCluster(request: ControlRequest, client: ClusterClient): Promise<ControlResponse> {
    const fail = (code: string, message: string): ControlResponse => ({ id: request.id, ok: false, error: { code, message } });
    if (client !== 'installer' && !CLUSTER_READS.includes(request.command)) return fail('FORBIDDEN', `the precheck Job only reads, so not ${request.command}`);
    try {
      switch (request.command) {
        case 'facts.read': return { id: request.id, ok: true, result: toJson(await this.facts()) };
        case 'db.probe': return { id: request.id, ok: true, result: toJson(await this.probe(Probe.parse(request.args))) };
        case 'instance.health': return { id: request.id, ok: true, result: { ok: true, version: this.#o.version, boot: this.#o.boot } };
        case 'instances.list': return { id: request.id, ok: true, result: toJson(await this.#o.instances?.() ?? [{ boot: this.#o.boot, version: this.#o.version }]) };
        case 'update.begin': {
          // a cluster's update Job (Helm's pre-upgrade hook) starts the install it runs: the found update, as the policy allows
          if (this.#o.settings.platform !== 'kubernetes') return fail('FORBIDDEN', 'only a hub on a container platform starts updates for a Job');
          await this.check(true);
          const found = this.#found;
          const version = typeof request.args['version'] === 'string' ? request.args['version'] : found?.view.version;
          if (version === undefined || found === undefined) return fail('NOTHING_FOUND', 'there is no update to install');
          const required = askPolicy(this.#policy(), (p) => p.approval().required, true, () => undefined);
          const approved = (await this.#approvals()).some((a) => a.version === version && a.status === 'approved');
          if (required === true && !approved) return fail('NEEDS_APPROVAL', `fnloom ${version} needs your organization's approval first (Admin › Updates)`);
          // nobody here can say go ahead: what only a person can move on stops the Job (the organization's approvers
          // saw the dry run, so their yes counts, but never past a block)
          if (this.#report?.to !== version) await this.checkCompatibility().catch((error: unknown) => { this.#o.log.warn('updates.cluster.check.failed', {}, error); });
          const checked = this.#report?.to === version;
          const waiting = await this.#personWait(found);
          const blocked = checked && this.#report?.verdict === 'block';
          if (waiting !== undefined && (!approved || blocked)) return fail('NEEDS_PERSON', `${waiting} Nothing was changed: settle it in Admin › Updates, then run the upgrade again.`);
          // go ahead without asking only after a check here found nothing to ask about (or the approvers said yes): else
          // the installer's own check asks a person when it warns
          const row = await this.install({ version, allowData: false, dryRun: false, confirmed: approved || checked, approved, platform: true }, 'automatically');
          const token = this.#platformTokens.get(row.id) ?? '';
          this.#platformTokens.delete(row.id);
          return { id: request.id, ok: true, result: { update: row.id, token, to: version } };
        }
        default: return fail('FORBIDDEN', `the control port answers only reads without a token, not ${request.command}`);
      }
    } catch (error) {
      return fail('FAILED', error instanceof Error ? error.message : String(error));
    }
  }

  // ─── Settings and the page ──────────────────────────────────────────────────

  /** The organization's policy, when one is on. */
  #policy(): UpdatePolicy | undefined {
    return this.#o.policy?.();
  }

  /** The settings as they apply: the saved ones with what the organization's policy forces. */
  get settings(): UpdateSettings {
    return effectiveSettings(this.#settings, this.#policy());
  }

  /** Change the settings (admins); a setting the organization locked can't be changed. */
  async setSettings(change: { readonly [K in keyof UpdateSettings]?: UpdateSettings[K] | undefined }): Promise<void> {
    const locked = askPolicy(this.#policy(), (p) => p.settings().locked.locked, [], (e) => { this.#o.log.warn('updates.policy.failed', {}, e); }) ?? [];
    const changing = Object.entries(change).filter(([, value]) => value !== undefined).map(([name]) => name);
    const refused = changing.filter((name) => locked.some((l) => l === name));
    if (refused.length > 0) throw reject(403, 'LOCKED', `Set by your organization: ${refused.join(', ')}.`);
    const zone = change.quietHours?.timeZone;
    if (zone !== undefined && !knownZone(zone)) throw reject(400, 'UNKNOWN_TIME_ZONE', `${zone} is not a time zone this hub knows`);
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
      version: this.#o.version, settings: this.settings,
      ...(this.#lastCheck === undefined ? {} : { lastCheck: this.#lastCheck }),
      ...(this.#found === undefined ? {} : { available: this.#found.view }),
      ...(this.#report === undefined ? {} : { report: this.#report }),
      ...(current === undefined ? {} : { current }),
      install: this.#o.settings.launcher === '' ? { ok: false, why: 'Installing needs fnloom start (or the desktop app). This hub can still check for updates.' } : { ok: true },
      asks, actions, history, activity: await this.activity(), ...(runtime === undefined ? {} : { runtime }),
      ...(runtime?.previous === undefined ? {} : { rollback: { version: runtime.previous.version, ...await this.#canGoBack(runtime.previous.version) } }),
      ...await this.#restoreView(runtime?.previous?.version),
      ...this.#policyView(),
      ...(this.#auto === undefined || !this.settings.autoInstall ? {} : { auto: { waiting: this.#auto.why, ...(this.#auto.at === undefined ? {} : { at: this.#auto.at }) } }),
    };
  }

  /** What the organization's policy sets, for the page. */
  #policyView(): Pick<UpdatesView, 'policy'> {
    const policy = this.#policy();
    if (policy === undefined) return {};
    const now = this.#o.clock();
    const warn = (error: unknown): void => { this.#o.log.warn('updates.policy.failed', {}, error); };
    const locked = askPolicy(policy, (p) => p.settings().locked, LockedUpdateSettings.parse({ locked: ['check', 'autoInstall', 'channel', 'when', 'quietHours', 'dataChanges'] }), warn);
    const window = askPolicy(policy, (p) => p.window(now), { open: false, why: "Your organization's update policy couldn't be read." }, warn);
    const approval = askPolicy(policy, (p) => p.approval().required, true, warn);
    const allowed = this.#found === undefined ? undefined : askPolicy(policy, (p) => p.allows(this.#found?.view.version ?? '', now), { ok: false as const, why: "Your organization's update policy couldn't be read." }, warn);
    return {
      policy: {
        locked: locked ?? LockedUpdateSettings.parse({}),
        window: { open: window?.open ?? true, ...(window?.next === undefined ? {} : { next: window.next }), ...(window?.why === undefined ? {} : { why: window.why }) },
        approval: approval ?? false,
        ...(allowed === undefined || allowed.ok ? {} : { notAllowed: allowed.why }),
      },
    };
  }

  /**
   * Restore backup, when going back is refused because the data changed: the update that changed it, its copy (still
   * on disk), and what would be lost.
   */
  async #restoreView(previous: string | undefined): Promise<Pick<UpdatesView, 'restore'>> {
    const found = await this.#restorable(previous);
    if (found === undefined) return {};
    return { restore: { backup: found.backup, version: found.version, madeAt: found.madeAt, lost: await lostSince(this.#o.store, found.madeAt) } };
  }

  /** The copy made before the update that brought this version, when going back to `previous` is refused and the copy is still there. */
  async #restorable(previous: string | undefined): Promise<{ backup: string; version: string; madeAt: number; update: string } | undefined> {
    if (previous === undefined) return undefined;
    const allowed = await this.#canGoBack(previous);
    if (allowed.ok) return undefined;
    const rows = (await allRows(this.#o.store.table('updates'), { where: { to: this.#o.version } }))
      .filter((row) => (row.state === 'done' || row.state === 'done-with-problems') && !row.dryRun && row.backup !== undefined && row.from === previous)
      .sort((a, b) => b.startedAt - a.startedAt);
    const row = rows[0];
    if (row?.backup === undefined || !existsSync(row.backup)) return undefined;
    return { backup: row.backup, version: row.from, madeAt: Math.floor(statSync(row.backup).mtimeMs), update: row.id };
  }

/** What anyone may ask in chat (`hub/update_status`): admins also see what was found and what is left to do. */
  async status(admin: boolean): Promise<UpdateStatus> {
    const history = (await this.#o.store.table('updates').find({ limit: 20, order: [['startedAt', 'desc']] })).items.filter((row) => !row.dryRun);
    const current = history.find((row) => !FINISHED_STATES.includes(row.state));
    const last = history.find((row) => FINISHED_STATES.includes(row.state) && row.endedAt !== undefined);
    const found = this.#found?.view;
    const actions = admin ? (await allRows(this.#o.store.table('updateActions'), { where: { status: 'open' } })).map((a) => a.action.text) : [];
    return {
      version: this.#o.version, automatic: this.settings.autoInstall, actions,
      ...(admin && found !== undefined ? {
        available: {
          version: found.version, title: found.notes[0]?.notes.title ?? `fnloom ${found.version}`, installsWithoutStop: false,
          windowsReload: found.frontendRefresh === 'required', changesData: found.destructive.length > 0,
        },
      } : {}),
      ...(current === undefined ? {} : { inProgress: { to: current.to, ...(current.step === undefined ? {} : { step: current.step }) } }),
      ...(last?.endedAt === undefined ? {} : { last: { from: last.from, to: last.to, at: last.endedAt, ...(last.outcome === undefined ? {} : { outcome: last.outcome }) } }),
    };
  }

  /** Release notes this hub has (the verified manifests it keeps): one version's, or every version's after `since`, newest first. */
  notes(query: UpdateNotesQuery): UpdateNotesView {
    const dir = join(this.#o.data, 'updates', 'manifests');
    const known = (existsSync(dir) ? readdirSync(dir) : []).filter((name) => name.endsWith('.json')).flatMap((name) => {
      try {
        const manifest = ReleaseManifest.parse(JSON.parse(readFileSync(join(dir, name), 'utf8')));
        return [{ version: manifest.version, notes: manifest.notes }];
      } catch {
        return [];
      }
    }).sort((a, b) => compareVersions(b.version, a.version));
    if (query.since !== undefined) {
      const since = query.since;
      const upTo = query.version;
      return { notes: known.filter((n) => compareVersions(n.version, since) > 0 && (upTo === undefined || compareVersions(n.version, upTo) <= 0)) };
    }
    const version = query.version ?? this.#o.version;
    return { notes: known.filter((n) => n.version === version) };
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
    const extra = askPolicy(this.#policy(), (p) => p.source().extraKeys, [], (e) => { this.#o.log.warn('updates.policy.failed', {}, e); }) ?? [];
    return [...(this.#o.keys ?? trustedKeys(this.#o.settings.keysFile)), ...extra];
  }

  /** Where updates come from: the organization's mirror, or the hub's setting. */
  #baseUrl(): string {
    // a policy that can't be read checks nowhere (never the public site behind a locked mirror's back)
    const url = askPolicy(this.#policy(), (p) => p.source().baseUrl ?? this.#o.settings.baseUrl, '', (e) => { this.#o.log.warn('updates.policy.failed', {}, e); }) ?? this.#o.settings.baseUrl;
    if (url === '') throw new Error("your organization's update policy couldn't be read");
    return url;
  }

  /** Check the channel for a newer version; `force` checks even when the setting is off (Check now). */
  async check(force = false): Promise<void> {
    if (!force && !this.settings.check) return;
    const now = this.#o.clock();
    try {
      const channel = this.settings.channel;
      const seen = await this.#feedSeen();
      const result = await checkFeed({
        baseUrl: this.#baseUrl(), keys: this.#keys(), version: this.#o.version, channel, now,
        cosign: askPolicy(this.#policy(), (p) => p.source().cosign ?? [], ['(unreadable policy)'], (e) => { this.#o.log.warn('updates.policy.failed', {}, e); }) ?? [],
        ...(this.#o.fetch === undefined ? {} : { fetch: this.#o.fetch }),
        ...(seen[channel] === undefined ? {} : { seen: seen[channel] }),
      });
      await this.#o.store.meta?.set(FEED_SEEN_KEY, JSON.stringify({ ...seen, [channel]: result.seen }));
      this.#lastCheck = { at: now, ok: true, ...(result.unavailable.length === 0 ? {} : { unavailable: [...result.unavailable] }), ...(result.held === undefined ? {} : { held: result.held }) };
      if (result.unavailable.length > 0) this.#o.log.warn('updates.check.unavailable', { versions: result.unavailable.map((u) => `${u.version}: ${u.why}`).join('; ') });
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
        if (before !== combined.to) {
          await this.#tellAdmins(combined);
          this.#o.bus?.publish('update.available', { version: combined.to, notes: combined.notes[0]?.notes.title ?? '', channel: this.settings.channel });
        }
        await this.#beforeActions(combined);
      }
    } catch (error) {
      let base = '';
      try { base = this.#baseUrl(); } catch { /* the policy's error is the one reported */ }
      this.#lastCheck = { at: now, ok: false, error: checkProblem(error, base) };
      this.#o.log.warn('updates.check.failed', { error: error instanceof Error ? error.message : String(error) });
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
      ...base, hub: { ...base.hub, launcher: this.#o.settings.launcher !== '', deployment: this.#o.settings.platform === 'kubernetes' ? 'kubernetes' : 'machine', ...(this.#o.handover?.frontDoor === true ? { frontDoorProtocol: FRONT_DOOR_PROTOCOL } : {}) },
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

/**
   * An artifact as this hub downloads it: from a mirror (`FNLOOM_UPDATES_URL` or the organization's, not fnloom.com)
   * first, at `<base>/releases/<version>/<name>` (`fnloom updates mirror` writes that layout), then where the release
   * says. The hashes in the signed manifest are checked whichever copy comes.
   */
  #viaMirror(artifact: ReleaseArtifact, version: string): ReleaseArtifact {
    let base: string;
    try { base = this.#baseUrl(); } catch { return artifact; }
    if (base === DEFAULT_UPDATES_URL) return artifact;
    const copy = `${base.replace(/\/+$/, '')}/releases/${version}/${artifactFileName(artifact)}`;
    return { ...artifact, url: copy, mirrors: [...(artifact.url === undefined ? [] : [artifact.url]), ...artifact.mirrors] };
  }

  /** An artifact of the target, downloaded and verified into the update folder. */
  async #artifact(id: string, dir: string, found: Found): Promise<string> {
    const artifact = found.target.manifest.artifacts.find((a) => a.id === id);
    if (artifact === undefined) throw reject(409, 'NO_ARTIFACT', `fnloom ${found.combined.to} has no ${id}`);
    const file = join(dir, id === 'checker' ? 'check.mjs' : id === 'updater' ? 'updater.mjs' : artifactFileName(artifact));
    await downloadVerified(this.#viaMirror(artifact, found.combined.to), file, { version: this.#o.version, ...(this.#o.fetch === undefined ? {} : { fetch: this.#o.fetch }) });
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
      if (this.#o.settings.platform === 'kubernetes') {
        // a cluster's update Jobs run it, across the rollout: it is left over only once its token can no longer work
        running = this.#o.clock() < row.startedAt + DRAIN_HARD + 2 * 3_600_000;
      } else if (this.#o.settings.launcher === '') {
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
  install(input: InstallInput, by: string): Promise<UpdateRecord> {
    // the check for an update under way and the new row are one step: two clicks never start two
    const next = this.#installing.then(() => this.#install(input, by), () => this.#install(input, by));
    this.#installing = next.catch(() => undefined);
    return next;
  }

  async #install(input: InstallInput, by: string): Promise<UpdateRecord> {
    const found = this.#found;
    if (found?.combined.to !== input.version) throw reject(409, 'NOT_FOUND', `fnloom ${input.version} isn't the update found here; check again.`);
    if (this.#o.settings.launcher === '' && input.platform !== true) throw reject(409, 'NO_LAUNCHER', 'Installing needs fnloom start (or the desktop app).');
    await this.reconcile();
    const open = (await allRows(this.#o.store.table('updates'), {})).find((row) => !FINISHED_STATES.includes(row.state));
    if (open !== undefined) throw reject(409, 'IN_PROGRESS', `An update to ${open.to} is already under way.`);
    const blockingBefore = (await this.#openBefore(found.combined)).filter((row) => row.action.blocking);
    if (!input.dryRun && blockingBefore.length > 0) throw reject(409, 'BEFORE_ACTIONS', `Before installing: ${blockingBefore.map((row) => row.action.text).join(' ')}`);
    if (found.combined.updater.controlProtocol.min > CONTROL_PROTOCOL) throw reject(409, 'TOO_OLD', `fnloom ${input.version} needs a newer installer channel: update to ${found.combined.steppingStones[0] ?? 'an earlier version'} first.`);
    // the default updater runs the standard workflow, so it gets the standard set; a release asks for anything beyond it
    const { updater } = found.combined;
    const asked = updater.kind === 'default' ? [...new Set([...DEFAULT_UPDATER_CAPABILITIES, ...updater.capabilities])] : updater.capabilities;
    // reading or changing data directly needs the release's own reason, and a person's yes (allowData)
    const data = asked.filter((c) => DATA_CAPABILITIES.some((d) => d === c));
    if (data.length > 0 && (updater.why === null || updater.why.trim() === '')) throw reject(409, 'CAPABILITIES', `This update's installer asks to work on your data directly (${data.join(', ')}) without saying why, so it isn't installed.`);
    // an organization's policy: the version, the window, the ceiling, and its approval of a dry run first
    const policy = this.#policy();
    const now0 = this.#o.clock();
    const warn = (error: unknown): void => { this.#o.log.warn('updates.policy.failed', {}, error); };
    const allowed = askPolicy(policy, (p) => p.allows(input.version, now0), { ok: false as const, why: "your organization's update policy couldn't be read" }, warn);
    if (allowed !== undefined && !allowed.ok) throw reject(409, 'NOT_ALLOWED', `Your organization doesn't allow fnloom ${input.version} here: ${allowed.why}`);
    if (!input.dryRun) {
      const window = askPolicy(policy, (p) => p.window(now0), { open: false, why: "your organization's update policy couldn't be read" }, warn);
      if (window !== undefined && !window.open) throw reject(409, 'OUTSIDE_WINDOW', `Updates install only in your organization's maintenance window${window.next === undefined ? '' : ` (next: ${new Date(window.next).toISOString()})`}${window.why === undefined ? '' : `: ${window.why}`}.`);
      const approval = askPolicy(policy, (p) => p.approval(), { required: true, dryRunFirst: true }, warn);
      if (approval?.required === true && input.approved !== true) return this.#askApproval(input, by);
    }
    const ceiling = askPolicy(policy, (p) => p.capabilities(), [], warn);
    const { granted, refused } = grantCapabilities(asked, { allowData: input.allowData, ...(ceiling === undefined ? {} : { ceiling }) });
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
    if (!input.dryRun) this.#record({ name: 'update.started', update: id, from: row.from, to: row.to, by, at: now });
    // the old version finishes its work for up to an hour (or what the release or this hub's setting says), never past
    // the fixed hard limit
    const drainHard = DRAIN_HARD;
    const drainSoft = Math.min(updater.drainSoft ?? this.#o.settings.drainSoft, drainHard);
    // beside the running version only when every version on the path allows it and a front door can switch (§5.5)
    const rolling = found.combined.rolling && this.#o.handover?.frontDoor === true && this.#o.settings.launcher !== '';
    const plan: StoredPlan = {
      update: id, from: this.#o.version, to: input.version, combined: found.combined, artifacts: found.target.manifest.artifacts, manifestSha256: found.target.sha256, dryRun: input.dryRun,
      timeouts: { drainSoft, drainHard, start: 600_000, ready: 120_000, probation: this.#o.settings.probation ?? 300_000 }, rolling,
      confirmed: input.confirmed === true || input.approved === true,
      blockOnWarn: askPolicy(policy, (p) => p.blockOnWarn(), true, warn) ?? false,
    };
    writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan));
    try {
      await this.#artifact('updater', dir, found);
      // the hubs it may touch: only the ones its own handover starts or replaces (the launcher checks)
      const token = this.mint(id, granted, now + drainHard + 2 * 3_600_000, []);
      // a cluster's update Job runs the installer itself: it gets the token
      if (input.platform === true) { this.#platformTokens.set(id, token); return row; }
      // the launcher finds the installer and its hash in the update's folder; the request only says which update
      await callControl(this.#o.settings.launcher, { id: 'run', token: this.#hubToken(id, ['read', 'instances']), command: 'updater.run', args: { update: id, token } });
    } catch (error) {
      await this.#finish(id, 'failed', `The installer couldn't be started: ${error instanceof Error ? error.message : String(error)}. Nothing was changed.`);
      throw error;
    }
    return row;
  }

  // ─── Approvals (an organization's policy) ───────────────────────────────────

  async #approvals(): Promise<Approval[]> {
    const saved = await this.#o.store.meta?.get(APPROVALS_KEY);
    if (saved === undefined) return [];
    const parsed = z.array(Approval).safeParse(JSON.parse(saved));
    return parsed.success ? parsed.data : [];
  }

  async #saveApproval(approval: Approval): Promise<void> {
    const kept = (await this.#approvals()).filter((a) => a.id !== approval.id).slice(-49);
    await this.#o.store.meta?.set(APPROVALS_KEY, JSON.stringify([...kept, approval]));
  }

  /** The dry run the organization's approvers will see; the install starts once they approve it. */
  async #askApproval(input: InstallInput, by: string): Promise<UpdateRecord> {
    const waiting = (await this.#approvals()).find((a) => a.version === input.version && (a.status === 'dry-run' || a.status === 'pending'));
    if (waiting !== undefined) throw reject(409, 'AWAITING_APPROVAL', `fnloom ${input.version} is waiting for your organization's approval.`);
    const row = await this.#install({ ...input, dryRun: true }, by);
    await this.#saveApproval({ id: row.id, version: input.version, by, allowData: input.allowData, status: 'dry-run', at: this.#o.clock() });
    await this.#log(row.id, 'Your organization approves updates first: this dry run is what its approvers see.');
    return row;
  }

  /** A dry run ended: one made for an approval goes to the approvers when it finished, else the approval ends. */
  async #dryRunEnded(row: UpdateRecord, state: UpdateState, outcome: string): Promise<void> {
    const approval = (await this.#approvals()).find((a) => a.id === row.id && a.status === 'dry-run');
    const policy = this.#policy();
    if (approval === undefined || policy === undefined) return;
    if (state !== 'done') {
      await this.#saveApproval({ ...approval, status: 'refused', why: `The dry run didn't finish: ${outcome}` });
      return;
    }
    await this.#saveApproval({ ...approval, status: 'pending' });
    const found = this.#found;
    const ended = await this.#o.store.table('updates').get(row.id) ?? row;
    const { updater } = found?.combined ?? { updater: undefined };
    const capabilities = updater === undefined ? [...DEFAULT_UPDATER_CAPABILITIES] : (updater.kind === 'default' ? [...new Set([...DEFAULT_UPDATER_CAPABILITIES, ...updater.capabilities])] : [...updater.capabilities])
      .flatMap((c) => { const parsed = UpdateCapability.safeParse(c); return parsed.success ? [parsed.data] : []; });
    try {
      if (found === undefined) throw new Error('the update found is gone; check again');
      await policy.requestApproval({
        id: row.id, from: row.from, to: row.to, update: found.view, dryRun: ended, ...(ended.report === undefined ? {} : { report: ended.report }), capabilities, by: approval.by,
        data: capabilities.some((c) => DATA_CAPABILITIES.includes(c)),
      });
      this.#record({ name: 'update.approval-asked', update: row.id, from: row.from, to: row.to, by: approval.by, at: this.#o.clock() });
    } catch (error) {
      this.#o.log.warn('updates.approval.ask.failed', {}, error);
      await this.#saveApproval({ ...approval, status: 'refused', why: `Your organization's approvers couldn't be asked: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  /** The organization's approvers decided (the policy calls this). An approved install starts now, or when the window opens. */
  async decide(id: string, decision: UpdateApprovalDecision): Promise<void> {
    const approval = (await this.#approvals()).find((a) => a.id === id);
    if (approval?.status !== 'pending') throw reject(409, 'NOT_PENDING', 'That update isn\'t waiting for an approval.');
    const now = this.#o.clock();
    await this.#saveApproval({ ...approval, status: decision.approved ? 'approved' : 'refused', decidedBy: decision.by, ...(decision.why === undefined ? {} : { why: decision.why }), at: now });
    this.#record({ name: decision.approved ? 'update.approved' : 'update.refused', update: id, from: this.#o.version, to: approval.version, by: decision.by, at: now, ...(decision.why === undefined ? {} : { detail: decision.why }) });
    const users = approval.by === 'automatically' ? await this.#admins() : [ActorId.parse(approval.by)];
    for (const user of users) {
      await this.#o.notify({
        user, reason: 'update', title: decision.approved ? `fnloom ${approval.version} was approved` : `fnloom ${approval.version} wasn't approved`,
        body: decision.why ?? (decision.approved ? 'It installs in your organization\'s next maintenance window.' : 'Your organization\'s approvers said no.'), link: { updates: 'settings' }, key: 'update:available',
      }).catch(() => undefined);
    }
    if (decision.approved) await this.#installApproved();
  }

  /** Approved installs whose window is open start now. */
  async #installApproved(): Promise<void> {
    for (const approval of (await this.#approvals()).filter((a) => a.status === 'approved')) {
      const window = askPolicy(this.#policy(), (p) => p.window(this.#o.clock()), { open: false }, () => undefined);
      if (window !== undefined && !window.open) return;
      if (this.#found?.view.version !== approval.version) continue;
      try {
        await this.install({ version: approval.version, allowData: approval.allowData, dryRun: false, approved: true }, approval.by);
        await this.#saveApproval({ ...approval, status: 'installed' });
      } catch (error) {
        this.#o.log.warn('updates.approved.install.failed', { version: approval.version }, error);
      }
    }
  }

  /** Tell the organization's policy (its audit log) what happened. */
  #record(event: UpdateEvent): void {
    try { this.#policy()?.record?.(event); } catch (error) { this.#o.log.warn('updates.policy.record.failed', { event: event.name }, error); }
    // the hub's events of an install: started, applied, failed (a rollback is a failure to update)
    const to = event.to ?? '';
    if (event.name === 'update.started') this.#o.bus?.publish('update.started', { from: event.from, to });
    else if (event.name === 'update.done') this.#o.bus?.publish('update.applied', { from: event.from, to });
    else if (event.name === 'update.failed' || event.name === 'update.rolled-back') this.#o.bus?.publish('update.failed', { from: event.from, to, error: event.detail ?? event.name });
  }

  // ─── Automatic installs ─────────────────────────────────────────────────────

  /**
   * Every minute (`update.auto`): approved installs whose window opened start; with "Install updates automatically"
   * on, the update found installs when `autoDecision` says so, else the page says what it waits for (admins are told
   * once when only a person can move it on).
   */
  async autoTick(): Promise<void> {
    await this.#installApproved();
    const settings = this.settings;
    const found = this.#found;
    if (!settings.autoInstall || found === undefined) { this.#auto = undefined; return; }
    const open = (await allRows(this.#o.store.table('updates'), {})).find((row) => !FINISHED_STATES.includes(row.state));
    if (open !== undefined) return;
    if (this.#report?.to !== found.view.version && this.canRestart()) {
      await this.checkCompatibility().catch((error: unknown) => { this.#o.log.warn('updates.auto.check.failed', {}, error); });
    }
    const now = this.#o.clock();
    const warn = (error: unknown): void => { this.#o.log.warn('updates.policy.failed', {}, error); };
    const policy = this.#policy();
    const usage = await this.#o.usage?.().catch(() => undefined) ?? { idle: false, active: true };
    const decision: AutoDecision = autoDecision({
      now, settings, found: found.view, report: this.#report, idle: usage.idle, active: usage.active, canInstall: this.canRestart(),
      // quiet hours with no zone of their own are the hub's (Settings › Hub, else FNLOOM_TIME_ZONE, else the machine's)
      timeZone: defaultPlace().timeZone,
      blockingBefore: (await this.#openBefore(found.combined)).filter((row) => row.action.blocking).length,
      backupNeedsPerson: this.#backupNeedsPerson(),
      // installing without a stop needs the launcher's handover (its instances say their role); else a short stop
      rolling: found.view.rolling && this.#o.handover?.frontDoor === true && await this.#launcherHandsOver(),
      ...(policy === undefined ? {} : {
        policy: {
          allows: askPolicy(policy, (p) => p.allows(found.view.version, now), { ok: false as const, why: 'your organization\'s update policy couldn\'t be read' }, warn) ?? { ok: true as const },
          window: askPolicy(policy, (p) => p.window(now), { open: false }, warn) ?? { open: true },
          blockOnWarn: askPolicy(policy, (p) => p.blockOnWarn(), true, warn) ?? false,
        },
      }),
    });
    if (decision.go) {
      this.#auto = undefined;
      this.#o.log.info('updates.auto.install', { version: found.view.version });
      await this.install({ version: found.view.version, allowData: false, dryRun: false, confirmed: true }, 'automatically')
        .catch((error: unknown) => { this.#auto = { why: error instanceof Error ? error.message : String(error) }; this.#o.log.warn('updates.auto.install.failed', {}, error); });
      return;
    }
    this.#auto = { why: decision.why, ...(decision.at === undefined ? {} : { at: decision.at }) };
    const told = `${found.view.version}|${decision.why}`;
    if (decision.person && this.#toldWaiting !== told) {
      this.#toldWaiting = told;
      for (const user of await this.#admins()) {
        await this.#o.notify({ user, reason: 'update', title: `fnloom ${found.view.version} is waiting for you`, body: decision.why, link: { updates: 'settings' }, key: 'update:available' }).catch(() => undefined);
      }
    }
  }

/** Whether the copy made before an update needs a person: the organization backs the database up itself and an admin confirms one. */
  #backupNeedsPerson(): boolean {
    if (this.#o.backup !== undefined) return false;
    return askPolicy(this.#policy(), (p) => p.backup?.(), undefined, (e) => { this.#o.log.warn('updates.policy.failed', {}, e); })?.kind === 'confirm';
  }

  /** Why an install nobody started by hand waits for a person now (`personWait`), or undefined. */
  async #personWait(found: Found): Promise<string | undefined> {
    const now = this.#o.clock();
    const policy = this.#policy();
    const warn = (error: unknown): void => { this.#o.log.warn('updates.policy.failed', {}, error); };
    return personWait({
      found: found.view, report: this.#report, settings: this.settings, backupNeedsPerson: this.#backupNeedsPerson(),
      blockingBefore: (await this.#openBefore(found.combined)).filter((row) => row.action.blocking).length,
      ...(policy === undefined ? {} : { policy: { allows: askPolicy(policy, (p) => p.allows(found.view.version, now), { ok: false as const, why: "your organization's update policy couldn't be read" }, warn) ?? { ok: true as const } } }),
    });
  }

  /** Whether the launcher can start a new version beside this one (phase 2's front door: its instances carry a role). */
  async #launcherHandsOver(): Promise<boolean> {
    if (this.#o.settings.launcher === '') return false;
    try {
      const answer = await callControl(this.#o.settings.launcher, { id: 'instances', token: this.#hubToken('upd_auto', ['read']), command: 'launcher.instances', args: {} }, 10_000);
      return Array.isArray(answer) && answer.some((one) => typeof one === 'object' && one !== null && !Array.isArray(one) && typeof one['role'] === 'string');
    } catch {
      return false;
    }
  }

  // ─── Restore backup ─────────────────────────────────────────────────────────

  /**
   * Put the copy made before the update that brought this version back, and go back to the version that made it: what
   * a person may do when going back is refused because the data changed. Everything made since the copy is set aside
   * (the replaced database is kept beside it), so the page shows what would be lost before anyone confirms.
   */
  async restore(by: string): Promise<void> {
    if (this.#o.settings.launcher === '') throw reject(409, 'NO_LAUNCHER', 'Restoring a backup needs fnloom start (or the desktop app).');
    const current = readCurrent(this.#o.data);
    const found = await this.#restorable(current?.previous?.version);
    if (found === undefined) throw reject(409, 'NO_BACKUP', 'There is no copy to put back here: going back is possible without one, or the copy is gone.');
    await this.reconcile();
    const open = (await allRows(this.#o.store.table('updates'), {})).find((row) => !FINISHED_STATES.includes(row.state));
    if (open !== undefined) throw reject(409, 'IN_PROGRESS', `An update to ${open.to} is already under way.`);
    const now = this.#o.clock();
    const id = `upd_${randomUUID()}`;
    await this.#o.store.table('updates').insert({
      id, from: this.#o.version, to: found.version, path: [found.version], state: 'starting', step: 'Putting the copy of your data back', rolling: false, by, startedAt: now, dryRun: false,
      backup: found.backup, log: [{ at: now, text: `Putting back the copy made before updating to ${this.#o.version}, and going back to ${found.version}.` }],
    });
    this.#record({ name: 'update.restored', update: id, from: this.#o.version, to: found.version, by, at: now, detail: found.backup });
    try {
      await callControl(this.#o.settings.launcher, { id: 'restore', token: this.#hubToken(id, ['read', 'instances', 'backup', 'progress']), command: 'backup.restore', args: { update: id, backup: found.backup, by } });
    } catch (error) {
      if (this.#stopping) return;
      const message = error instanceof Error ? error.message : String(error);
      await this.#finish(id, 'failed', `Couldn't put the copy back: ${message}. Nothing was changed.`);
      throw reject(409, 'RESTORE_FAILED', `Couldn't put the copy back: ${message}`);
    }
  }

  /** A restore the launcher made: recorded as a finished update in this (restored) database's history. */
  async #recordRestore(): Promise<void> {
    const note = readRestoredNote(this.#o.data);
    if (note === undefined) return;
    const id = `upd_${randomUUID()}`;
    const text = `The copy of your data from ${new Date(statSync(note.backup).mtimeMs).toISOString()} was put back, and fnloom went back to ${note.to}. The data from before that is kept at ${note.replaced}.`;
    await this.#o.store.table('updates').insert({
      id, from: note.from, to: note.to, path: [note.to], state: 'done', step: text, rolling: false, by: note.by, startedAt: note.at, endedAt: this.#o.clock(), dryRun: false,
      backup: note.backup, outcome: text, log: [{ at: note.at, text }],
    });
    removeRestoredNote(this.#o.data);
    const users = note.by === 'automatically' ? await this.#admins() : [ActorId.parse(note.by)];
    for (const user of users) await this.#o.notify({ user, reason: 'update', title: `Back on fnloom ${note.to}`, body: text, link: { updates: 'settings' }, key: 'update:available', tone: 'ok' }).catch(() => undefined);
  }

  /** Mint a capability token for an update. */
  mint(update: string, caps: Parameters<typeof mintToken>[1]['caps'], exp: number, instances?: readonly string[]): string {
    if (this.#key === undefined) throw new Error('the update service is not started');
    return mintToken(this.#key.privateKey, { update, caps, iat: this.#o.clock(), exp, ...(instances === undefined ? {} : { instances }) });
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
    // an admin confirming the organization's own backup: the update has its backup
    if (askId.startsWith('ask_backup_') && answer === true) await this.#o.store.table('updates').update(ask.update, { backup: `confirmed by ${by} at ${new Date(this.#o.clock()).toISOString()}` });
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
    // on a container platform there is no launcher: the hub answers its commands with what the platform must do, after
    // the same checks as its own (the token, the update, a key done before, a dry run, the audit)
    const platform = rule?.endpoint === 'launcher' && this.#o.settings.platform === 'kubernetes';
    if (rule === undefined || (rule.endpoint !== 'hub' && !platform)) return fail('UNKNOWN_COMMAND', `this hub has no command ${request.command}`);
    if (this.#key === undefined) return fail('NOT_READY', 'not started');
    const verified = verifyToken(this.#key.publicKey, request.token, this.#o.clock());
    if (!verified.ok) return fail('FORBIDDEN', verified.why);
    const { claims } = verified;
    if (HUB_ONLY_COMMANDS.some((name) => name === request.command) && !claims.hub) return fail('FORBIDDEN', `only the hub's own tools may ask for ${request.command}`);
    // a deployment's drain before it stops this hub belongs to no update
    if (request.command === 'hub.drain' && claims.caps.includes('drain')) return this.#drainForStop(request, claims.update);
    if (!claims.caps.includes(rule.capability)) return this.#audit(request, claims.update, rule.capability, fail('FORBIDDEN', `this installer may not ${request.command} (it needs ${rule.capability})`));
    const row = await this.#o.store.table('updates').get(claims.update);
    if (row === undefined) return fail('NO_UPDATE', 'no such update');
    if (FINISHED_STATES.includes(row.state) && rule.capability !== 'read') return fail('FINISHED', `this update is ${row.state}`);
    if (request.key !== undefined && rule.mutates) {
      // the same command of the same update: a key sent again with another command runs that command
      const done = (await this.#o.store.table('updateCommands').find({ where: { key: request.key }, limit: 5 })).items.find((c) => c.ok && c.update === claims.update && c.command === request.command);
      if (done !== undefined) return { id: request.id, ok: true, result: done.result ?? null };
    }
    // a command from the installer shows it is alive: its holds last another while
    this.#renew(claims.update);
    const dryRun = request.dryRun || row.dryRun;
    let response: ControlResponse;
    try {
      const result = rule.mutates && dryRun && !['progress.report', 'update.finish', 'person.notify'].includes(request.command)
        ? { dryRun: true, would: request.command, args: request.args }
        : platform ? platformAnswer(request.command, request.args, { version: this.#o.version, boot: this.#o.boot }) : await this.#run(request.command, request.args, row);
      response = { id: request.id, ok: true, result: toJson(result) };
    } catch (error) {
      response = fail(typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'FAILED', error instanceof Error ? error.message : String(error));
    }
    return rule.mutates || !response.ok ? this.#audit(request, claims.update, rule.capability, response) : response;
  }

/** `hub.drain`: hold intake for good (this hub is stopping) and answer once nothing runs, or the wait is up. */
  async #drainForStop(request: ControlRequest, by: string): Promise<ControlResponse> {
    const wait = Math.min(Math.max(Number(request.args['wait'] ?? 0), 0), DRAIN_HARD);
    if (!this.#o.intake.held()) { this.#o.intake.hold(); this.#heldByUs = false; }
    this.#o.log.info('updates.drain.stop', { by, wait });
    const until = this.#o.clock() + wait;
    for (;;) {
      const left = (await this.activity()).filter((item) => item.kind === 'run').length;
      if (left === 0 || this.#o.clock() >= until || this.#stopping) return { id: request.id, ok: true, result: { settled: left === 0, left } };
      await new Promise((resolve) => { setTimeout(resolve, 1_000).unref(); });
    }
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
      case 'hub.run_step': return this.#runStep(row, typeof args['step'] === 'string' ? args['step'] : '');
      case 'later.schedule': {
        const steps = Array.isArray(args['steps']) ? args['steps'].filter((s): s is string => typeof s === 'string') : [];
        const known = new Set((this.#o.steps?.list() ?? []).map((s) => s.header.id));
        const unknown = steps.filter((s) => !known.has(s));
        if (unknown.length > 0) throw Object.assign(new Error(`this version has no data step ${unknown.join(', ')}`), { code: 'NO_STEP' });
        const later = await this.#later();
        const added = steps.filter((s) => !later.some((l) => l.step === s)).map((step) => ({ step, update: row.id, since: row.to, at: now }));
        await this.#o.store.meta?.set(LATER_KEY, JSON.stringify([...later, ...added]));
        await this.#log(row.id, `${String(added.length)} clean-up step${added.length === 1 ? '' : 's'} will run once no older version can still use the data.`);
        return { scheduled: added.map((a) => a.step) };
      }
      case 'db.query': {
        const sqlText = typeof args['sql'] === 'string' ? args['sql'] : '';
        const problem = sqlProblem(sqlText);
        if (problem !== undefined) throw Object.assign(new Error(problem), { code: 'SQL_REFUSED' });
        const updateSql = this.#o.store.updateSql;
        if (updateSql === undefined) throw Object.assign(new Error('this database is read by its deployment\'s own tools, not by an update'), { code: 'UNSUPPORTED' });
        const params = Array.isArray(args['params']) ? args['params'] : [];
        const timeoutMs = Math.min(Math.max(Number(args['timeoutMs'] ?? 10_000), 100), 30_000);
        const maxRows = Math.min(Math.max(Number(args['maxRows'] ?? 1_000), 1), 10_000);
        const read = await updateSql.read(sqlText, params, { timeoutMs, maxRows });
        await this.#log(row.id, `The installer read your data directly (${String(read.rows.length)} rows).`);
        return read;
      }
      case 'db.exec': {
        const sqlText = typeof args['sql'] === 'string' ? args['sql'] : '';
        const problem = sqlProblem(sqlText, 'write');
        if (problem !== undefined) throw Object.assign(new Error(problem), { code: 'SQL_REFUSED' });
        // only after a copy of the data made in this update
        const fresh = await this.#o.store.table('updates').get(row.id);
        if (fresh?.backup === undefined) throw Object.assign(new Error('a copy of your data must be made in this update before the installer may change data directly'), { code: 'NO_BACKUP' });
        const updateSql = this.#o.store.updateSql;
        if (updateSql === undefined) throw Object.assign(new Error('this database is changed by its deployment\'s own tools, not by an update'), { code: 'UNSUPPORTED' });
        const result = await updateSql.write(sqlText, Array.isArray(args['params']) ? args['params'] : []);
        await this.#log(row.id, `The installer changed your data directly (${String(result.changes)} row${result.changes === 1 ? '' : 's'}).`);
        return result;
      }
      case 'systems.list': return (await this.#o.systems?.list()) ?? [];
      case 'system.stop': {
        const systems = this.#systems();
        const name = typeof args['system'] === 'string' ? args['system'] : '';
        await systems.stop(name);
        await this.#log(row.id, `The installer stopped the system ${name}.`);
        return { stopped: name };
      }
      case 'system.update': {
        const systems = this.#systems();
        const name = typeof args['system'] === 'string' ? args['system'] : '';
        const changed = await systems.update(name, typeof args['version'] === 'string' ? args['version'] : undefined);
        await this.#log(row.id, `The installer updated the system ${name} from ${changed.from} to ${changed.to}.`);
        return changed;
      }
      case 'system.move': {
        const systems = this.#systems();
        if (systems.move === undefined) throw Object.assign(new Error('moving a system to another hub needs the side-by-side handover, which this hub has not got'), { code: 'UNSUPPORTED' });
        return systems.move(typeof args['system'] === 'string' ? args['system'] : '');
      }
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
        if (this.#o.backup === undefined) return this.#backupByPolicy(row);
        const dir = join(this.#o.data, 'backups');
        let file: string | undefined;
        try {
          file = await backupBeforeMigrate({ backup: this.#o.backup, dir, from: row.from, to: row.to, keep: 3, days: 14, clock: this.#o.clock, log: this.#o.log });
        } catch (error) {
          this.#o.bus?.publish('backup.failed', { where: dir, error: error instanceof Error ? error.message : String(error) });
          throw error;
        }
        if (file !== undefined) {
          await this.#o.store.table('updates').update(row.id, { backup: file });
          let bytes: number | undefined;
          try { bytes = statSync(file).size; } catch { bytes = undefined; }
          this.#o.bus?.publish('backup.done', { where: file, ...(bytes === undefined ? {} : { bytes }) });
        }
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
        // on a container platform the new image is the platform's to roll out: nothing to stage here
        if (this.#o.settings.platform === 'kubernetes') return { path: 'platform', version };
        const manifest = await this.#manifestFromDisk(version);
        const platform = `runtime-${process.platform}-${process.arch}`;
        const artifact = manifest.manifest.artifacts.find((a) => a.id === platform);
        if (artifact === undefined) throw Object.assign(new Error(`fnloom ${version} has no ready-made version for this computer`), { code: 'NO_RUNTIME' });
        const path = await stageRuntime({ data: this.#o.data, version, artifact: this.#viaMirror(artifact, version), manifestSha256: manifest.sha256, hubVersion: this.#o.version, ...(this.#o.fetch === undefined ? {} : { fetch: this.#o.fetch }) });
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

/**
   * A backup the hub can't make itself (Postgres), the way the organization's policy says: its command, its webhook, or
   * an admin confirming one exists (asked like an installer's question; the installer waits for the answer). The
   * update records what was made, so data changes after it are allowed.
   */
  async #backupByPolicy(row: UpdateRecord): Promise<unknown> {
    const method = askPolicy(this.#policy(), (p) => p.backup?.(), undefined, (e) => { this.#o.log.warn('updates.policy.failed', {}, e); });
    if (method === undefined) return { made: false, why: 'This database is backed up by its deployment.' };
    const stamp = new Date(this.#o.clock()).toISOString().replace(/[:.]/g, '-');
    if (method.kind === 'confirm') {
      const ask = UpdateAsk.parse({
        id: `ask_backup_${randomUUID()}`, update: row.id, to: 'admins', title: 'Is there a backup of the database?',
        why: `fnloom ${row.to} changes the database, and your organization backs it up itself. Say yes once a backup from now exists.`,
        type: { name: 'boolean' }, status: 'open', createdAt: this.#o.clock(),
      });
      await this.#o.store.table('updateAsks').insert(ask);
      for (const user of await this.#admins()) await this.#o.notify({ user, reason: 'update', title: ask.title, body: ask.why, link: { updates: 'settings' }, key: `update-ask:${ask.id}` }).catch(() => undefined);
      await this.#setState(row.id, 'asking', ask.title);
      return { made: false, confirm: ask.id };
    }
    let made: string;
    if (method.kind === 'command') {
      const file = join(this.#o.data, 'backups', `hub-${row.from}-to-${row.to}-${stamp}.dump`);
      mkdirSync(join(this.#o.data, 'backups'), { recursive: true });
      const args = method.args.map((arg) => arg.split('{file}').join(file));
      const out = await new Promise<string>((resolve, fail) => {
        execFile(method.command, args, { timeout: method.timeoutMs ?? 1_800_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => { if (error === null) resolve(stdout); else fail(new Error(`the backup command failed: ${error.message}`)); });
      });
      const last = out.trim().split('\n').at(-1)?.trim() ?? '';
      made = last === '' ? file : last;
    } else {
      const response = await fetch(method.url, {
        method: 'POST', headers: { 'content-type': 'application/json', ...method.headers }, body: JSON.stringify({ update: row.id, from: row.from, to: row.to }),
        signal: AbortSignal.timeout(method.timeoutMs ?? 1_800_000),
      });
      if (!response.ok) throw Object.assign(new Error(`the backup service answered ${String(response.status)}`), { code: 'BACKUP_FAILED' });
      const id = z.object({ id: z.string().min(1) }).safeParse(await response.json().catch(() => ({})));
      if (!id.success) throw Object.assign(new Error('the backup service gave no backup id'), { code: 'BACKUP_FAILED' });
      made = `snapshot ${id.data.id}`;
    }
    await this.#o.store.table('updates').update(row.id, { backup: made });
    await this.#log(row.id, `A backup of the database was made (${made}).`);
    return { made: true, file: made };
  }

  #systems(): NonNullable<UpdateServiceOptions['systems']> {
    const systems = this.#o.systems;
    if (systems === undefined) throw Object.assign(new Error('this hub runs no systems an installer can reach'), { code: 'UNSUPPORTED' });
    return systems;
  }

  /** Run a data step this version ships, by id (recorded once done; a contract step only once no older hub can use the data). */
  async #runStep(row: UpdateRecord, id: string): Promise<unknown> {
    const step = this.#o.steps?.list().find((s) => s.header.id === id);
    if (step === undefined) throw Object.assign(new Error(`this version has no data step ${id}`), { code: 'NO_STEP' });
    if (step.header.kind === 'contract') {
      const why = await this.#contractWait(step.header.since);
      if (why !== undefined) throw Object.assign(new Error(`${id} removes data an older version may still use: ${why}`), { code: 'TOO_EARLY' });
    }
    const ran = await this.#o.steps?.run([step]) ?? {};
    await this.#log(row.id, ran[id] === undefined ? `The data step ${id} had already run.` : `The data step ${id} ran (${String(ran[id])} changed).`);
    return { step: id, ran: ran[id] !== undefined, changed: ran[id] ?? 0 };
  }

  /** Why a contract step from `since` must still wait (a hub older than it runs on the data, or ran lately), or undefined. */
  async #contractWait(since: string): Promise<string | undefined> {
    const running = await this.#o.instances?.() ?? [];
    const older = running.filter((hub) => compare(hub.version, since) < 0);
    if (older.length > 0) return `fnloom ${older.map((h) => h.version).join(', ')} still runs on this data`;
    const versions = await this.#versionsSeen();
    const recent = versions.filter((v) => compare(v.version, since) < 0 && this.#o.clock() - v.lastAt < PROBATION);
    if (recent.length > 0) return `fnloom ${recent.map((v) => v.version).join(', ')} ran on this data in the last few minutes`;
    return undefined;
  }

  /** The versions that have run on this data (`_hub`). */
  async #versionsSeen(): Promise<Array<{ version: string; lastAt: number }>> {
    const rows = await this.#o.store.meta?.list('version:') ?? [];
    return rows.flatMap((r) => {
      try { const v = z.object({ version: z.string(), lastAt: z.number() }).parse(JSON.parse(r.value)); return [v]; } catch { return []; }
    });
  }

  /** Steps waiting to run later. */
  async #later(): Promise<Array<{ step: string; update: string; since: string; at: number }>> {
    const saved = await this.#o.store.meta?.get(LATER_KEY);
    if (saved === undefined) return [];
    const parsed = z.array(z.object({ step: z.string(), update: z.string(), since: z.string(), at: z.number() })).safeParse(JSON.parse(saved));
    return parsed.success ? parsed.data : [];
  }

  /**
   * Run the steps scheduled for later (`later.schedule`) whose time has come: past the probation after the update that
   * scheduled them, and, for a contract step, once no older hub runs on the data or ran lately. Each runs once; one that
   * fails stays for the next try. Called every few minutes (`update.later`).
   */
  async runLater(): Promise<void> {
    const later = await this.#later();
    if (later.length === 0) return;
    const now = this.#o.clock();
    const left: typeof later = [];
    for (const item of later) {
      const step = this.#o.steps?.list().find((s) => s.header.id === item.step);
      if (step === undefined) { this.#o.log.warn('updates.later.unknown', { step: item.step }); continue; }
      if (now - item.at < PROBATION) { left.push(item); continue; }
      if (step.header.kind === 'contract' && await this.#contractWait(step.header.since) !== undefined) { left.push(item); continue; }
      try {
        const ran = await this.#o.steps?.run([step]) ?? {};
        this.#o.log.info('updates.later.ran', { step: item.step, changed: ran[item.step] ?? 0 });
        await this.#log(item.update, `The clean-up step ${item.step} ran.`);
      } catch (error) {
        this.#o.log.warn('updates.later.failed', { step: item.step }, error);
        left.push(item);
      }
    }
    await this.#o.store.meta?.set(LATER_KEY, JSON.stringify(left));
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
    if (row.dryRun) await this.#dryRunEnded(row, state, outcome);
    // a dry run changes nothing: only real installs are recorded
    if (!row.dryRun) this.#record({
      name: state === 'done' || state === 'done-with-problems' ? 'update.done' : state === 'rolled-back' ? 'update.rolled-back' : state === 'cancelled' || state === 'interrupted' ? 'update.stopped' : 'update.failed',
      update, from: row.from, to: row.to, by: row.by, at: now, detail: outcome,
    });
    const users = row.by === 'automatically' ? await this.#admins() : [ActorId.parse(row.by)];
    for (const user of users) {
      await this.#o.notify({
        user, reason: 'update', title: state === 'done' ? (row.dryRun ? 'The dry run finished' : `Updated to fnloom ${row.to}`) : `fnloom ${row.to} wasn't installed`,
        body: outcome === '' ? 'See Settings › Updates.' : outcome, link: { updates: 'settings' }, key: 'update:available', tone: state === 'done' ? 'ok' : 'failed',
      }).catch(() => undefined);
    }
  }

  /** A release's actions for after the update: one row each, and an inbox item for the people they are for. */
/**
   * A path's actions to do before installing: one row each (`<version>:<id>`), made when the update is found, with an
   * inbox item for the admins. They show on the Updates page with Done (and Skip for those that don't block); an open
   * blocking one keeps the update from installing, by hand or automatically.
   */
  async #beforeActions(combined: CombinedUpdate): Promise<void> {
    for (const { version, action } of this.#beforeOf(combined)) {
      const id = `${version}:${action.id}`;
      if (await this.#o.store.table('updateActions').get(id) !== undefined) continue;
      await this.#o.store.table('updateActions').insert({ id, version, action, status: 'open' });
      for (const user of await this.#admins()) {
        await this.#o.notify({ user, reason: 'update', title: `Before installing fnloom ${combined.to}`, body: action.text, link: { updates: 'settings' }, key: `update-action:${id}` }).catch(() => undefined);
      }
    }
  }

  /** The path's before-actions, each with the version that asks for it. */
  #beforeOf(combined: CombinedUpdate): Array<{ version: string; action: RequiredAction }> {
    return combined.actions.flatMap((raw) => {
      const action = RequiredAction.parse(raw);
      if (action.when !== 'before') return [];
      // keyed by the target: the path's actions are combined (a later one replaces an earlier one with the same id)
      return [{ version: combined.to, action }];
    });
  }

  /** The path's before-actions still open. */
  async #openBefore(combined: CombinedUpdate): Promise<UpdateActionRecord[]> {
    const open: UpdateActionRecord[] = [];
    for (const { version, action } of this.#beforeOf(combined)) {
      const row = await this.#o.store.table('updateActions').get(`${version}:${action.id}`);
      if (row === undefined || row.status === 'open') open.push(row ?? { id: `${version}:${action.id}`, version, action, status: 'open' });
    }
    return open;
  }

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
