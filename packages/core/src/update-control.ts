/**
 * The update control channel and what an update records: the shapes the hub, the launcher (`fnloom start`), the
 * updater program (`@fnloom/updater`) and the web app share.
 *
 * - **Capabilities** (`UpdateCapability`): what an updater may do, granted per update in a capability token the hub
 *   signs (`CapabilityClaims`). `db.read` and `db.write` are never granted by default.
 * - **Commands** (`CONTROL_COMMANDS`): each command, the endpoint that serves it (a hub, or the launcher) and the
 *   capability it needs. Every request (`ControlRequest`) carries the token, an idempotency key and may be a dry run.
 * - **The deny list** (`DENIED_TABLES`): tables no probe or query may read, whatever the token says.
 * - **The checker's facts, probes and report** (`CheckFacts`, `Probe`, `CheckReport`).
 * - **An update's records**: the attempt (`UpdateRecord`), each command (`UpdateCommandRecord`), questions to people
 *   (`UpdateAsk`, answered with a gin type), required actions (`UpdateActionRecord`) and the settings (`UpdateSettings`).
 * - **Runtimes**: a staged runtime's descriptor (`RuntimeDescriptor`) and `runtimes/current.json` (`CurrentRuntime`).
 */
import { z } from 'zod';
import { GinTypeDef } from './gin.ts';
import { Json, Timestamp } from './primitives.ts';
import { FrontendRefresh, ReleaseChannel, ReleaseNotes, RequiredAction, DestructiveChange } from './updates.ts';

// ─── Capabilities and commands ────────────────────────────────────────────────

/** The control protocol this code speaks. Commands are kept for at least two releases after a newer protocol. */
export const CONTROL_PROTOCOL = 1;

/** The front-door protocol of the launcher (`fnloom start`) a hub behind it speaks: how it switches and holds connections. */
export const FRONT_DOOR_PROTOCOL = 1;

/** What an updater may be allowed to do. */
export const UpdateCapability = z.enum(['read', 'intake', 'drain', 'backup', 'migrate', 'db.read', 'db.write', 'instances', 'frontdoor', 'systems', 'ask', 'progress']);
export type UpdateCapability = z.infer<typeof UpdateCapability>;

/** Granted to every updater, whatever it asks for. */
export const ALWAYS_GRANTED: readonly UpdateCapability[] = ['read', 'progress'];

/** The standard set: what an updater gets without asking a person first. */
export const DEFAULT_UPDATER_CAPABILITIES: readonly UpdateCapability[] = ['read', 'intake', 'drain', 'backup', 'migrate', 'instances', 'frontdoor', 'ask', 'systems', 'progress'];

/** Capabilities that touch data directly: only with a person's yes (and the company's policy). */
export const DATA_CAPABILITIES: readonly UpdateCapability[] = ['db.read', 'db.write'];

/** Who serves a command: a hub process, or the launcher that runs the hubs. */
export const ControlEndpoint = z.enum(['hub', 'launcher']);
export type ControlEndpoint = z.infer<typeof ControlEndpoint>;

/** One command's rules. */
export interface CommandRule {
  readonly endpoint: ControlEndpoint;
  readonly capability: UpdateCapability;
  /** It changes something (so a dry run only says what it would do). */
  readonly mutates: boolean;
}

/** Every command of control protocol 1. */
export const CONTROL_COMMANDS = {
  // read (always)
  'plan.read': { endpoint: 'hub', capability: 'read', mutates: false },
  'instances.list': { endpoint: 'hub', capability: 'read', mutates: false },
  'instance.activity': { endpoint: 'hub', capability: 'read', mutates: false },
  'instance.health': { endpoint: 'hub', capability: 'read', mutates: false },
  'facts.read': { endpoint: 'hub', capability: 'read', mutates: false },
  'db.probe': { endpoint: 'hub', capability: 'read', mutates: false },
  'policy.read': { endpoint: 'hub', capability: 'read', mutates: false },
  'update.heartbeat': { endpoint: 'hub', capability: 'read', mutates: false },
  // intake and drain
  'intake.hold': { endpoint: 'hub', capability: 'intake', mutates: true },
  'intake.resume': { endpoint: 'hub', capability: 'intake', mutates: true },
  'drain.start': { endpoint: 'hub', capability: 'drain', mutates: true },
  'drain.status': { endpoint: 'hub', capability: 'drain', mutates: false },
  /** Move every item that can move to the new hub now, and stop the rest (the Update panel's Stop everything). */
  'drain.finish': { endpoint: 'hub', capability: 'drain', mutates: true },
  /** Hand one agent run to the new hub now (the Update panel's Move now). */
  'run.handover': { endpoint: 'hub', capability: 'intake', mutates: true },
  /** A standby hub becomes the active one (the launcher asks, once the front door sends people to it). */
  'hub.activate': { endpoint: 'hub', capability: 'instances', mutates: true },
  // backups
  'backup.make': { endpoint: 'hub', capability: 'backup', mutates: true },
  'backup.list': { endpoint: 'hub', capability: 'backup', mutates: false },
  // runtimes: the host downloads and checks the artifact named in the verified manifest
  'runtime.stage': { endpoint: 'hub', capability: 'instances', mutates: true },
  // asking people
  'person.ask': { endpoint: 'hub', capability: 'ask', mutates: true },
  'person.answer': { endpoint: 'hub', capability: 'ask', mutates: false },
  'person.notify': { endpoint: 'hub', capability: 'ask', mutates: true },
  // progress (always)
  'progress.report': { endpoint: 'hub', capability: 'progress', mutates: true },
  'update.finish': { endpoint: 'hub', capability: 'progress', mutates: true },
  // the launcher
  'launcher.instances': { endpoint: 'launcher', capability: 'read', mutates: false },
  'instance.ready': { endpoint: 'launcher', capability: 'read', mutates: false },
  'instance.start': { endpoint: 'launcher', capability: 'instances', mutates: true },
  'instance.stop': { endpoint: 'launcher', capability: 'instances', mutates: true },
  'runtime.current': { endpoint: 'launcher', capability: 'instances', mutates: true },
  // the hub asks the launcher to run an update's installer, or to go back to the runtime before
  'updater.run': { endpoint: 'launcher', capability: 'instances', mutates: true },
  'runtime.rollback': { endpoint: 'launcher', capability: 'instances', mutates: true },
  /** Whether the launcher still runs an update's installer (or a going back): a hub finishes rows nobody runs any more. */
  'updater.status': { endpoint: 'launcher', capability: 'read', mutates: false },
  'frontdoor.hold': { endpoint: 'launcher', capability: 'frontdoor', mutates: true },
  'frontdoor.release': { endpoint: 'launcher', capability: 'frontdoor', mutates: true },
  // the rolling handover: a new hub beside the old one, the front door switched to it, the old one drained
  'instance.activate': { endpoint: 'launcher', capability: 'instances', mutates: true },
  'frontdoor.switch': { endpoint: 'launcher', capability: 'frontdoor', mutates: true },
  'frontdoor.back': { endpoint: 'launcher', capability: 'frontdoor', mutates: true },
} as const satisfies Readonly<Record<string, CommandRule>>;
export type ControlCommand = keyof typeof CONTROL_COMMANDS;

/** Commands only the hub sends (with a token minted for itself, `CapabilityClaims.hub`), never an installer. */
export const HUB_ONLY_COMMANDS: readonly ControlCommand[] = ['updater.run', 'runtime.rollback', 'updater.status'];

/** A command's rules, or undefined for a command this protocol doesn't have. */
export function commandRule(command: string): CommandRule | undefined {
  return isControlCommand(command) ? CONTROL_COMMANDS[command] : undefined;
}

/** Whether a name is a command of this protocol. */
export function isControlCommand(command: string): command is ControlCommand {
  return Object.hasOwn(CONTROL_COMMANDS, command);
}

/**
 * What an updater is granted: what it asks for within the ceiling, plus `ALWAYS_GRANTED`. Data capabilities need
 * `allowData` (a person said yes). `refused` lists what was asked and not granted: an update that is refused anything
 * it asked for doesn't start.
 */
export function grantCapabilities(asked: readonly string[], options: { readonly ceiling?: readonly UpdateCapability[]; readonly allowData?: boolean } = {}): { granted: UpdateCapability[]; refused: string[] } {
  const ceiling = new Set<string>(options.ceiling ?? [...DEFAULT_UPDATER_CAPABILITIES, ...(options.allowData === true ? DATA_CAPABILITIES : [])]);
  const granted = new Set<UpdateCapability>(ALWAYS_GRANTED);
  const refused: string[] = [];
  for (const name of asked) {
    const parsed = UpdateCapability.safeParse(name);
    const data = parsed.success && DATA_CAPABILITIES.includes(parsed.data);
    if (!parsed.success || !ceiling.has(parsed.data) || (data && options.allowData !== true)) { refused.push(name); continue; }
    granted.add(parsed.data);
  }
  return { granted: UpdateCapability.options.filter((c) => granted.has(c)), refused };
}

/** Tables no probe or query reads, whatever a token allows: secrets, keys, sign-ins, push subscriptions. */
export const DENIED_TABLES: readonly string[] = ['secrets', 'credentials', 'authSessions', 'pushSubscriptions', 'vaultValues', 'autoPairSecrets', 'pairingTokens', 'connections', 'externalIdentities'];

/** Whether a table is on the deny list. */
export function isDeniedTable(table: string): boolean {
  return DENIED_TABLES.includes(table);
}

/** What a capability token says (signed by the hub's control key; checked by every endpoint). */
export const CapabilityClaims = z.object({
  v: z.literal(1),
  update: z.string().min(1),
  caps: z.array(UpdateCapability),
  /** Instances it may touch (`*`: any on this data). */
  instances: z.array(z.string()).default(['*']),
  /**
   * Minted for the hub's own requests to the launcher (run an installer, go back), never handed to an installer: the
   * commands only a hub may send (`HUB_ONLY_COMMANDS`) need it.
   */
  hub: z.boolean().default(false),
  iat: Timestamp,
  exp: Timestamp,
});
export type CapabilityClaims = z.infer<typeof CapabilityClaims>;

/** One request on the control channel (one JSON line). */
export const ControlRequest = z.object({
  id: z.string().min(1).max(100),
  token: z.string().min(1),
  command: z.string().min(1).max(100),
  args: z.record(z.string(), Json).default({}),
  /** `<update>:<step>:<n>`: a command already done with this key answers its stored result instead of running again. */
  key: z.string().max(300).optional(),
  dryRun: z.boolean().default(false),
});
export type ControlRequest = z.infer<typeof ControlRequest>;
export type ControlRequestInput = z.input<typeof ControlRequest>;

/** The answer to one request. */
export const ControlResponse = z.union([
  z.object({ id: z.string(), ok: z.literal(true), result: Json }),
  z.object({ id: z.string(), ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
]);
export type ControlResponse = z.infer<typeof ControlResponse>;

// ─── The checker ──────────────────────────────────────────────────────────────

/** A small portable read-only question about the data, never SQL text. */
export const Probe = z.object({
  id: z.string().min(1),
  op: z.enum(['count', 'exists', 'meta', 'size']),
  table: z.string().optional(),
  /** Equality on fields, as the store's query layer reads it. */
  where: z.record(z.string(), Json).optional(),
  timeoutMs: z.number().int().min(1).max(30_000).default(2_000),
});
export type Probe = z.infer<typeof Probe>;
export type ProbeInput = z.input<typeof Probe>;

/** A probe's answer. */
export const ProbeAnswer = z.object({ id: z.string(), ok: z.boolean(), value: Json.optional(), error: z.string().optional() });
export type ProbeAnswer = z.infer<typeof ProbeAnswer>;

/** What a system looks like to the checker. */
export const SystemFacts = z.object({
  name: z.string(),
  version: z.string().optional(),
  source: z.enum(['bundled', 'marketplace', 'custom-path', 'custom-package', 'paired-remote', 'unknown']).default('unknown'),
  protocol: z.number().int().optional(),
  protocols: z.object({ min: z.number().int(), max: z.number().int() }).optional(),
  sdk: z.string().optional(),
  /** The hub versions it says it is built for (`system.json` `hub`). */
  hub: z.string().optional(),
  /** The Node range its server needs (`system.json` `server.node`). */
  node: z.string().optional(),
  connected: z.boolean().default(false),
  /** Hub fns it was granted or called lately. */
  calls: z.array(z.string()).default([]),
  capabilities: z.array(z.string()).default([]),
});
export type SystemFacts = z.infer<typeof SystemFacts>;

/** What the running hub says about itself for a check (names of settings only, never their values). */
export const CheckFacts = z.object({
  hub: z.object({
    version: z.string(),
    epoch: z.number().int().optional(),
    steps: z.array(z.string()).default([]),
    driver: z.string().default('sqlite'),
    node: z.string(),
    platform: z.string(),
    arch: z.string(),
    /** A launcher runs it (`fnloom start`), so it can be updated in place. */
    launcher: z.boolean().default(false),
    frontDoorProtocol: z.number().int().optional(),
    desktopShell: z.string().optional(),
  }),
  data: z.object({
    tables: z.array(z.string()).default([]),
    dbBytes: z.number().min(0).optional(),
    freeBytes: z.number().min(0).optional(),
  }).default({ tables: [] }),
  systems: z.array(SystemFacts).default([]),
  extensions: z.array(z.object({ name: z.string(), version: z.string(), hub: z.string().optional() })).default([]),
  settings: z.array(z.string()).default([]),
  activity: z.object({ runs: z.number().int().min(0).default(0), systems: z.number().int().min(0).default(0) }).default({ runs: 0, systems: 0 }),
});
export type CheckFacts = z.infer<typeof CheckFacts>;
export type CheckFactsInput = z.input<typeof CheckFacts>;

/** How bad a check item is. */
export const CheckLevel = z.enum(['pass', 'info', 'warn', 'block']);
export type CheckLevel = z.infer<typeof CheckLevel>;

/** One finding. */
export const CheckItem = z.object({
  id: z.string(),
  level: CheckLevel,
  area: z.enum(['path', 'data', 'systems', 'extensions', 'settings', 'runtime', 'desktop', 'disk', 'frontdoor', 'activity', 'checker']),
  title: z.string(),
  detail: z.string().optional(),
  counts: z.record(z.string(), z.number()).optional(),
  fix: z.object({ text: z.string() }).optional(),
  /** A person may choose to go on anyway (never auto-install). */
  skippable: z.boolean().optional(),
});
export type CheckItem = z.infer<typeof CheckItem>;

/** The checker's report. */
export const CheckReport = z.object({
  format: z.literal(1),
  checker: z.string(),
  from: z.string(),
  to: z.string(),
  path: z.array(z.string()),
  at: z.string(),
  took: z.number().min(0),
  verdict: CheckLevel,
  rolling: z.boolean(),
  frontendRefresh: FrontendRefresh,
  estimate: z.object({ downloadBytes: z.number().min(0), migrationSeconds: z.number().min(0), downtimeSeconds: z.number().min(0) }),
  items: z.array(CheckItem),
});
export type CheckReport = z.infer<typeof CheckReport>;

const LEVEL_RANK: Readonly<Record<CheckLevel, number>> = { pass: 0, info: 1, warn: 2, block: 3 };

/** The worst level of some items (`pass` for none). */
export function worstLevel(items: ReadonlyArray<{ readonly level: CheckLevel }>): CheckLevel {
  return items.reduce<CheckLevel>((worst, item) => (LEVEL_RANK[item.level] > LEVEL_RANK[worst] ? item.level : worst), 'pass');
}

// ─── An update's records ──────────────────────────────────────────────────────

/** Where an update attempt is (the default updater's states; a brief-stop update goes stopping → starting). */
export const UpdateState = z.enum([
  'checking', 'checked', 'approved', 'downloading', 'staged', 'asking', 'backing-up', 'stopping', 'starting', 'done',
  'failed', 'interrupted', 'cancelled', 'rolled-back',
  // the new version runs, but a step after the switch (making it the one that starts next, a hook, recording the end)
  // didn't finish: not `failed`, since the new version is what serves
  'done-with-problems',
]);
export type UpdateState = z.infer<typeof UpdateState>;

/** States an update never leaves. */
export const FINISHED_STATES: readonly UpdateState[] = ['done', 'failed', 'interrupted', 'cancelled', 'rolled-back', 'done-with-problems'];

/** One update attempt (table `updates`). */
export const UpdateRecord = z.object({
  id: z.string().min(1),
  from: z.string(),
  to: z.string(),
  path: z.array(z.string()).default([]),
  state: UpdateState,
  /** The step it is on, in customer words. */
  step: z.string().optional(),
  rolling: z.boolean().default(false),
  /** Who started it (a person's id) or `automatically`. */
  by: z.string(),
  startedAt: Timestamp,
  endedAt: Timestamp.optional(),
  report: CheckReport.optional(),
  backup: z.string().optional(),
  /** What became of it, in customer words. */
  outcome: z.string().optional(),
  dryRun: z.boolean().default(false),
  log: z.array(z.object({ at: Timestamp, text: z.string() })).default([]),
});
export type UpdateRecord = z.infer<typeof UpdateRecord>;

/** One control command, audited (table `updateCommands`). */
export const UpdateCommandRecord = z.object({
  id: z.string().min(1),
  update: z.string(),
  command: z.string(),
  capability: z.string(),
  key: z.string().optional(),
  argsHash: z.string(),
  dryRun: z.boolean(),
  ok: z.boolean(),
  result: Json.optional(),
  error: z.string().optional(),
  /** Who sent it: the updater, or a person through the Update panel. */
  by: z.string(),
  at: Timestamp,
  took: z.number().min(0),
});
export type UpdateCommandRecord = z.infer<typeof UpdateCommandRecord>;

/** A question an updater asks a person through the app (table `updateAsks`), answered with a gin type. */
export const UpdateAsk = z.object({
  id: z.string().min(1),
  update: z.string(),
  /** `installer` (who started the update), `admins`, or a person's id. */
  to: z.string().default('installer'),
  title: z.string().min(1).max(200),
  why: z.string().max(1000).default(''),
  type: GinTypeDef,
  default: Json.optional(),
  onTimeout: z.enum(['wait', 'default', 'cancel']).default('wait'),
  timeout: z.number().int().min(0).optional(),
  status: z.enum(['open', 'answered', 'cancelled']).default('open'),
  answer: Json.optional(),
  answeredBy: z.string().optional(),
  createdAt: Timestamp,
  answeredAt: Timestamp.optional(),
});
export type UpdateAsk = z.infer<typeof UpdateAsk>;

/** A release's required action on this hub (table `updateActions`). */
export const UpdateActionRecord = z.object({
  id: z.string().min(1),
  version: z.string(),
  action: RequiredAction,
  status: z.enum(['open', 'done', 'skipped']),
  doneBy: z.string().optional(),
  doneAt: Timestamp.optional(),
});
export type UpdateActionRecord = z.infer<typeof UpdateActionRecord>;

/** The update settings (Settings › Updates). */
export const UpdateSettings = z.object({
  /** Check fnloom.com for new versions (anonymous). */
  check: z.boolean().default(true),
  /** Install updates without asking (off by default). */
  autoInstall: z.boolean().default(false),
  channel: ReleaseChannel.default('stable'),
});
export type UpdateSettings = z.infer<typeof UpdateSettings>;

// ─── Runtimes ─────────────────────────────────────────────────────────────────

/**
 * `runtime.json` in a runtime folder: what runs it. Paths are relative to the folder (or absolute); absent, the
 * desktop layout: `node/` (Node.js) and `fnloom/` (the package with its dependencies).
 */
export const RuntimeDescriptor = z.object({
  format: z.literal(1),
  version: z.string(),
  /** The Node.js binary (default: `node/node.exe` or `node/bin/node`; absent there, the launcher's own). */
  node: z.string().optional(),
  /** The node arguments that start the hub (`{root}` is the runtime folder). */
  hub: z.array(z.string()).optional(),
  /** The CLI script (`fnloom`). */
  cli: z.string().optional(),
  /** The built web app. */
  web: z.string().optional(),
  /** Extra environment for the hub. */
  env: z.record(z.string(), z.string()).default({}),
});
export type RuntimeDescriptor = z.infer<typeof RuntimeDescriptor>;

/** `runtimes/current.json`: the runtime `fnloom start`, the global command and the desktop app run. */
export const CurrentRuntime = z.object({
  version: z.string(),
  path: z.string(),
  manifestSha256: z.string(),
  since: Timestamp,
  /** The runtime before it (kept for a rollback). */
  previous: z.object({ version: z.string(), path: z.string() }).optional(),
});
export type CurrentRuntime = z.infer<typeof CurrentRuntime>;

// ─── What the app shows ───────────────────────────────────────────────────────

/** An update found, as the Updates page shows it before anything is downloaded. */
export const AvailableUpdate = z.object({
  version: z.string(),
  versions: z.array(z.string()),
  steppingStones: z.array(z.string()),
  rolling: z.boolean(),
  rollingWhy: z.array(z.object({ version: z.string(), why: z.string() })),
  frontendRefresh: FrontendRefresh,
  destructive: z.array(DestructiveChange),
  actions: z.array(RequiredAction),
  notes: z.array(z.object({ version: z.string(), notes: ReleaseNotes })),
  warnings: z.array(z.string()),
  /** Capabilities its updater asks for beyond the standard set (shown before install). */
  extraCapabilities: z.array(z.string()),
  customUpdater: z.boolean(),
  /** Why its updater asks for more than the standard set (the release's own words), shown with the extra capabilities. */
  updaterWhy: z.string().optional(),
  foundAt: Timestamp,
});
export type AvailableUpdate = z.infer<typeof AvailableUpdate>;

/** One thing the hub is still doing while an update waits for it (the Update panel). */
export const UpdateActivityItem = z.object({
  kind: z.enum(['run', 'model-call', 'queued', 'system', 'socket', 'job', 'upload']),
  id: z.string(),
  label: z.string(),
  startedAt: Timestamp.optional(),
  /** The person can stop it. */
  stoppable: z.boolean(),
  /** It can be moved to the new version now (an agent run at its next step, a system's link). */
  movable: z.boolean().optional(),
  /** How many, for an item that stands for several (open windows, model calls). */
  count: z.number().int().min(0).optional(),
});
export type UpdateActivityItem = z.infer<typeof UpdateActivityItem>;

/** Settings › Updates. */
export const UpdatesView = z.object({
  version: z.string(),
  settings: UpdateSettings,
  lastCheck: z.object({ at: Timestamp, ok: z.boolean(), error: z.string().optional() }).optional(),
  available: AvailableUpdate.optional(),
  report: CheckReport.optional(),
  current: UpdateRecord.optional(),
  /** Whether installing is possible here, and why not. */
  install: z.object({ ok: z.boolean(), why: z.string().optional() }),
  asks: z.array(UpdateAsk),
  actions: z.array(UpdateActionRecord),
  history: z.array(UpdateRecord),
  activity: z.array(UpdateActivityItem),
  runtime: CurrentRuntime.optional(),
  /** Whether going back to the runtime before is possible here, and why not (data the version before can't read). */
  rollback: z.object({ ok: z.boolean(), version: z.string(), why: z.string().optional() }).optional(),
});
export type UpdatesView = z.infer<typeof UpdatesView>;
