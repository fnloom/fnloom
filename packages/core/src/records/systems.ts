/** The hub's records of systems: what is paired, installed and configured, and what each contributes. */
import { z } from 'zod';
import { ContextDecl, FnDecl, KindDecl, Manifest, TypeDecl } from '../manifest.ts';
import { CONTEXT_ORIGIN_TYPES, ContextOrigin, ContextTokens } from '../context-graph.ts';
import { ContextGroupId } from '../context-owners.ts';
import { ContextAskedBy, ContextFlag, ContextMetadata, ContextSplit, ContextStatus, ContextStatusChange, liveStatus, STATUS_HISTORY_MAX } from '../context-questions.ts';
import { GinTypeDef } from '../gin.ts';
import { ActorId, Duration, InstanceName, InstanceRef, Json, PairingId, PairingTokenId, QualifiedName, RunId, SystemName, Timestamp } from '../primitives.ts';
import { CONTENT_HASH } from '../resources.ts';
import { FnMetrics, noOutcomes, OutcomeCounts } from '../metrics.ts';
import { AutoPairChoice } from '../auto-pair.ts';
import { ConfigSecrets } from '../config-secrets.ts';
import { StoreDecl } from '../stores.ts';
import { SystemStage } from '../grants.ts';
import { Availability } from '../fn-block.ts';

/**
 * Where an instance is. `needs-config`: connected, but without a valid config, so it can't be used yet. A system's
 * status is worked out from its instances (`systemStatus` in the hub's link module).
 */
export const SystemStatus = z.enum(['pairing', 'needs-config', 'connected', 'disconnected', 'removed']);
export type SystemStatus = z.infer<typeof SystemStatus>;

/** Where an installed system came from. */
export const InstallSource = z.union([
  z.object({ path: z.string() }),
  z.object({ package: z.string(), version: z.string() }),
  z.object({ git: z.string(), ref: z.string() }),
  /** An uploaded package zip (`harness system pack`): its content hash and the file name it came as. */
  z.object({ zip: z.string().regex(CONTENT_HASH), file: z.string() }),
]);
export type InstallSource = z.infer<typeof InstallSource>;

/**
 * Where an install asks for a system from: a source, or (`carried`) a system an installed extension package carries
 * (the Pro and Enterprise source systems), looked up by its name and installed only while its capability is on. A
 * carried system's folder is never taken as a plain `path`.
 */
export const InstallRequestSource = z.union([InstallSource, z.object({ carried: SystemName })]);
export type InstallRequestSource = z.infer<typeof InstallRequestSource>;

/** How the hub restarts an installed system that exits. */
export const RestartPolicy = z.object({
  policy: z.enum(['always', 'on-failure', 'never']),
  backoff: Duration,
  /** Stop retrying after this many crashes in an hour. */
  maxPerHour: z.number().int().min(1),
});
export type RestartPolicy = z.infer<typeof RestartPolicy>;

/** The states of an installed system's process. */
export const InstalledStatus = z.enum(['installing', 'stopped', 'starting', 'running', 'crashed', 'disabled']);
export type InstalledStatus = z.infer<typeof InstalledStatus>;

/**
 * An instance the hub installs, keeps on disk and starts itself. It is paired at install time (the hub makes its key),
 * starts when the hub starts, and is restarted if it crashes. Instances running elsewhere don't have one.
 */
export const InstalledSystem = z.object({
  name: SystemName,
  instance: InstanceName,
  source: InstallSource,
  /** The system's folder under the hub's data folder (`versions/` shared by its instances, `instances/` each). */
  dir: z.string(),
  command: z.object({ run: z.string(), args: z.array(z.string()), env: z.record(z.string(), z.string()), cwd: z.string().optional() }),
  version: z.string(),
  /** The last version that started cleanly; repeated crashes roll back to it. */
  goodVersion: z.string().optional(),
  autoStart: z.boolean(),
  restart: RestartPolicy,
  status: InstalledStatus,
  pid: z.number().int().optional(),
  /** The end of its output from its last exit, for the admin page. */
  lastExit: z.object({ code: z.number().int(), at: Timestamp, output: z.string() }).optional(),
  installedBy: ActorId,
  installedAt: Timestamp,
  /**
   * `worker`: a worker replica of the instance `replicaOf` (`<instance>-worker-<n>`), started with
   * `FNLOOM_SYSTEM_ROLE=worker`: it serves only the system's fns routed to replicas, with that instance's config.
   */
  role: z.enum(['worker']).optional(),
  replicaOf: InstanceName.optional(),
});
export type InstalledSystem = z.infer<typeof InstalledSystem>;

/**
 * What an admin has switched on. Functions off keeps renderers drawing old messages; renderers off uses plain views.
 * Context off leaves every context item of the system out of selection, search and loading; absent means on.
 */
export const SystemEnabled = z.object({ functions: z.boolean(), renderers: z.boolean(), context: z.boolean().optional() });
export type SystemEnabled = z.infer<typeof SystemEnabled>;

/** An instance's config, checked against the contract's config type. */
export const InstanceConfig = z.object({ value: Json, version: z.number().int().min(1), setBy: ActorId, setAt: Timestamp });
export type InstanceConfig = z.infer<typeof InstanceConfig>;

/**
 * Build 1 kept one instance's facts on the system's row. They are read once, by the migration that moves them onto
 * the system's `main` instance (`InstanceRecord`), and cleared; nothing else reads or writes them.
 */
export const LegacyInstanceFields = z.object({
  /** @deprecated moved to `InstanceRecord.keyFingerprint`. */
  keyFingerprint: z.string().optional(),
  /** @deprecated moved to `InstanceRecord.publicKey`. */
  publicKey: z.string().optional(),
  /** @deprecated moved to `InstanceRecord.config`. */
  config: InstanceConfig.optional(),
  /** @deprecated moved to `InstanceRecord.pairedAt`. */
  pairedAt: Timestamp.optional(),
  /** @deprecated moved to `InstanceRecord.pairedBy`. */
  pairedBy: ActorId.optional(),
  /** @deprecated moved to `InstanceRecord.lastSeenAt`. */
  lastSeenAt: Timestamp.optional(),
  /** @deprecated moved to `InstanceRecord.address`. */
  address: z.string().optional(),
});
export type LegacyInstanceFields = z.infer<typeof LegacyInstanceFields>;

/** How many copies a system runs (`system.json`'s `instances`): `one`, a single instance named `main`; `many`, a fleet. */
export const InstanceMode = z.enum(['one', 'many']);
export type InstanceMode = z.infer<typeof InstanceMode>;

/**
 * The hub's row for a system: what is true of the system whatever copy runs it. Each attached copy is an instance with
 * its own key, config, status and folders (`InstanceRecord`, table `instances`).
 */
export const SystemRecord = z.object({
  name: SystemName,
  description: z.string(),
  /** What the chat model is told about it in its `<systems>` list, from its contract (`Manifest.about`). */
  about: z.string().optional(),
  /** Worked out from its instances: connected when one is, else needs config, else disconnected; removed when all are. */
  status: SystemStatus,
  enabled: SystemEnabled,
  /** The newest version an instance said it runs. */
  version: z.string(),
  /** The hash of the manifest the catalog accepted (blank when something was refused, so it is sent again). */
  manifestHash: z.string(),
  /** Where a run goes when neither its args nor its session pick an instance (fleets). */
  defaultInstance: InstanceName.optional(),
  actor: ActorId,
  /** Installed (nothing offered yet) or live; absent on rows stored before build 7, which count as live. */
  stage: SystemStage.optional(),
  /** Whether it runs one instance or a fleet, as its instances say in their hello; absent until one says (a fleet's UI then). */
  instances: InstanceMode.optional(),
}).extend(LegacyInstanceFields.shape);
export type SystemRecord = z.infer<typeof SystemRecord>;

/** A pairing waiting for an admin. */
export const PairingRequest = z.object({
  id: PairingId,
  name: SystemName,
  keyFingerprint: z.string(),
  publicKey: z.string(),
  version: z.string(),
  address: z.string(),
  /** `code`: the admin compares the code the system printed. `token`: the system brought a one-time token. */
  method: z.enum(['code', 'token']),
  code: z.string().optional(),
  /** The instance is paired to a different key; approving replaces that instance's key. */
  replaces: SystemName.optional(),
  /** What the system said about itself while waiting (`pairingInfo`): shown on the pairing page. */
  description: z.string().optional(),
  /** The instance it asks to be (from its hello); the admin may rename it when approving. */
  instance: InstanceName.optional(),
  /** Its config type, so the pairing page asks for config at approval. */
  configType: GinTypeDef.optional(),
  /** Its config's secret fields (`PairingInfo.configSecrets`), sealed when the admin picks a config at approval. */
  configSecrets: ConfigSecrets.optional(),
  /** Its own SQL store (`PairingInfo.store`), so the pairing page asks where it should live. */
  store: StoreDecl.optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'expired']),
  createdAt: Timestamp,
  expiresAt: Timestamp,
});
export type PairingRequest = z.infer<typeof PairingRequest>;

/** A one-time token an admin creates so a system can pair without a code. */
export const PairingToken = z.object({
  id: PairingTokenId,
  /** The name it may claim; absent for any. */
  name: SystemName.optional(),
  tokenHash: z.string(),
  createdBy: ActorId,
  expiresAt: Timestamp,
  usedAt: Timestamp.optional(),
  /** The instance it pairs may re-pair by itself: its secret is granted in the first welcome. */
  autoPair: AutoPairChoice.optional(),
  /**
   * A token granted to an approved install run (`grantPairing`). It pairs only a hello with this instance and
   * manifest hash (and `PairingToken.name`), and grants auto pair, so the hosted system re-pairs by itself.
   */
  boundTo: z.object({ instance: InstanceName, manifestHash: z.string().min(1), host: InstanceRef, run: RunId }).optional(),
});
export type PairingToken = z.infer<typeof PairingToken>;

/**
 * The last manifest the hub accepted from a system, without the entries it refused. The hub keeps it so a system
 * whose manifest hash matches need not send it again, and so the sections without a table of their own (hooks,
 * mentions, sectioners, actions, settings, attachments, the config type) are known while it is offline.
 */
export const SystemManifest = z.object({ system: SystemName, manifest: Manifest, importedAt: Timestamp });
export type SystemManifest = z.infer<typeof SystemManifest>;

// ─── Catalog ──────────────────────────────────────────────────────────────────

// what blocks a fn (FnUnavailable, Availability, FnBlock and its refusals) is in fn-block.ts, which run records share

/**
 * Running numbers about a fn's runs: how many ended each way, the running means of cost, run time and queue wait, the
 * tokens they used, and `p95`, the 95th percentile run time over the last week from the daily metrics. The fields it
 * shares with `FnMetrics` are `FnMetrics`' own. A build 1 row (which counted runs otherwise) starts its counts again.
 */
export const FnStats = FnMetrics.pick({ averageCost: true, averageQueued: true, p95: true, lastRunAt: true }).extend({
  outcomes: OutcomeCounts.default(noOutcomes),
  averageTime: Duration,
  tokens: FnMetrics.shape.tokens.default(0),
});
export type FnStats = z.infer<typeof FnStats>;

/** The numbers of a fn that hasn't run yet. */
export function noFnStats(): FnStats {
  return { outcomes: noOutcomes(), averageCost: 0, averageTime: 0, tokens: 0 };
}

/** Where a system's declaration came from: `contract`, its manifest; `runtime`, a patch it sent while running. */
export const DeclaredBy = z.enum(['contract', 'runtime']);
export type DeclaredBy = z.infer<typeof DeclaredBy>;

/** The hub's row for a fn. */
export const FnRecord = z.object({
  name: QualifiedName,
  system: SystemName,
  decl: FnDecl,
  /** Hash of the decl; runs record the version they used. */
  version: z.string(),
  /** `contract`: declared by its system. `runtime`: declared while running. */
  origin: DeclaredBy,
  addedBy: ActorId.optional(),
  available: Availability,
  /** Queued runs wait while paused (by an admin, or automatically after repeated failures). */
  paused: z.boolean(),
  disabled: z.boolean(),
  stats: FnStats,
  updatedAt: Timestamp,
});
export type FnRecord = z.infer<typeof FnRecord>;

/** The hub's row for a kind. */
export const KindRecord = z.object({ name: QualifiedName, system: SystemName, decl: KindDecl });
export type KindRecord = z.infer<typeof KindRecord>;

/**
 * The hub's row for a named type: its declaration, qualified, with its methods left to the fns named `Type.method`.
 * Types re-declared by a system must stay compatible (gin `compatible`).
 */
export const TypeRecord = TypeDecl.omit({ name: true, methods: true }).extend({
  name: QualifiedName,
  system: SystemName,
  /**
   * The named types its definition refers to directly (gin `typeReferences`), so a receiver can load them first. The
   * hub works these out from `def` itself; this is the only place they are kept.
   */
  references: z.array(QualifiedName),
  /** From its system's contract or added while running; absent on rows stored before build 6. */
  declaredBy: DeclaredBy.optional(),
  /** Hash of its declaration, so a change reads as a new version. */
  version: z.string().optional(),
  updatedAt: Timestamp,
});
export type TypeRecord = z.infer<typeof TypeRecord>;

/** Named type definitions, dependencies first, with the names asked for (or referred to) that the hub doesn't know. */
export const TypeDefinitions = z.object({ types: z.array(TypeRecord), missing: z.array(QualifiedName) });
export type TypeDefinitions = z.infer<typeof TypeDefinitions>;

/**
 * A context declaration as a stored row holds it: `ContextDecl`, plus the `alwaysFor` rows written before injected
 * context replaced it, kept readable only so the store migration (`alwaysForToInject`) can turn them into `inject`.
 */
export const StoredContextDecl = ContextDecl.extend({
  /** @deprecated Replaced by `inject`; read only by the store migration, which removes it. */
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- the legacy field is declared here, for the migration to read
  alwaysFor: z.array(QualifiedName).optional(),
});
export type StoredContextDecl = z.infer<typeof StoredContextDecl>;

/** The hub's row for context: declared by a system, written as memory, or made from a resource. */
export const ContextRecord = z.object({
  name: QualifiedName,
  /** The owning system; `hub` for memory and resource context. */
  system: SystemName,
  /**
   * Who owns it (`context-owners.ts`): a person or a group. A system's item: whoever installed the system; a memory:
   * its author; resource context: whoever made it. Absent on rows from before owners until the store migration fills it.
   */
  owner: ActorId.optional(),
  /** Its home group (`ContextGroupId`); absent until the store migration fills it (`contextPlacement` reads a default). */
  group: ContextGroupId.optional(),
  /** Who made it, when that is not its owner's own doing (resource context made by a person or their agent). */
  createdBy: ActorId.optional(),
  /** Where it came from; absent means declared by its system. */
  origin: ContextOrigin.optional(),
  /** For a system's own context, from its contract (or context folder) or added while running. */
  declaredBy: DeclaredBy.optional(),
  /** Hash of its declaration, so a change reads as a new version. */
  version: z.string().optional(),
  decl: StoredContextDecl,
  /** Estimated tokens of the full content and of the summary; absent until the contextor sizes it. */
  tokens: ContextTokens.optional(),
  /**
   * Whether it is in use (`ContextStatus`, `context-questions.ts`): `active`, `hidden` (switched off by a person;
   * `hub/forget` hides a memory), `not_applicable`, `pending_approval`, `pending_removal`, `pending_plan` or `staged`. Rows
   * stored before statuses read as `active`; the store migration turns the old `disabled` into `hidden`.
   */
  status: ContextStatus.default('active'),
  /** Why it has its status, in a sentence a person reads ("You chose Postgres for 'Which database?'"). */
  statusReason: z.string().optional(),
  /** Every change of its status, oldest first, at most `STATUS_HISTORY_MAX`. */
  statusHistory: z.array(ContextStatusChange).optional(),
  /** @deprecated Replaced by `status: 'hidden'`; read only by the store migration (`context-status.ts`), which removes it. */
  disabled: z.boolean().optional(),
  /** Its system's context is switched off (`SystemEnabled.context`); kept apart from `status`, so switching the system back on restores each item's own status. */
  systemOff: z.boolean().optional(),
  /**
   * Its context group (or one above it) is turned off (`ContextGroupRecord.off`): kept, but never offered, injected,
   * searched or loaded. Kept apart from `status`, and written by the store whenever the item or a group changes, so
   * turning the group back on restores each item's own status.
   */
  groupOff: z.boolean().optional(),
  /**
   * When its text last changed: what its declaration says (`ContextDecl.lastModified`), else for a system's own
   * context when the hub first saw its current version, for a resource's the resource's modified time, otherwise when
   * it was written. Duplicates compare it: the older item is the one flagged.
   */
  lastModified: Timestamp.optional(),
  /** It may say the same as another item (`of`, the newer one), as the decision model judged; shown in Review. */
  duplicate: ContextFlag.optional(),
  /** Its answer may disagree with another item's answer to the same question; set on both, shown in Review. */
  contradiction: ContextFlag.optional(),
  /** Items a person said are not duplicates of this one, so the check never flags the pair again. */
  notDuplicates: z.array(QualifiedName).optional(),
  /** When the duplicate and contradiction check last ran on it, and the hash of the text it compared (a change checks again). */
  checked: z.object({ contentHash: z.string(), at: Timestamp }).optional(),
  /** Which model filled its metadata, from which content, and which fields. */
  metadata: ContextMetadata.optional(),
  /** Split out of an item that answered several questions (`from`), or split into these (`into`). */
  split: ContextSplit.optional(),
  /** After this its answer should be looked at again (ms since the epoch). */
  validUntil: Timestamp.optional(),
  /** Who asked the question it answers: a person, a system, or research. */
  askedBy: ContextAskedBy.optional(),
  /** References found in the text (`@fs/read`), added to what loading brings along. */
  mentions: z.object({ context: z.array(QualifiedName), fns: z.array(QualifiedName) }),
  /** A source section changed since this was written. */
  stale: z.boolean(),
  updatedAt: Timestamp,
  /**
   * Worked out from the rest of the row by the hub's store on every write, never set by hand, and never read back:
   * whether the background job has metadata to fill, whether it has a duplicate check to run, and whether the item is
   * in Review. They are columns so the job and Review find their items with an indexed query, not by reading every item.
   */
  wantsMetadata: z.boolean().optional(),
  wantsCheck: z.boolean().optional(),
  inReview: z.boolean().optional(),
  /**
   * Also worked out on every write and never read back: where the item came from (`origin.type`, `system` when it has
   * none) and, for a memory, its author, who it is for (`scope.to`) and the person or chat that is (`scope.user`,
   * `scope.session`). Columns so who sees an item is worked out without reading its JSON (`store/visibility.ts`).
   */
  originType: z.enum(CONTEXT_ORIGIN_TYPES).optional(),
  memoryAuthor: z.string().optional(),
  memoryTo: z.enum(['session', 'user', 'everyone']).optional(),
  memoryFor: z.string().optional(),
});
export type ContextRecord = z.infer<typeof ContextRecord>;

/**
 * Whether a context item is out of use: switched off with all its system's context (`systemOff`), in a group that is
 * turned off (`groupOff`), or a status other than `active` and `pending_removal` (`LIVE_STATUSES`). Off items are never
 * chosen for a model, searched by default or loaded; a `not_applicable` item with an answer can still be read by name
 * or asked for (`modelSeesContext`).
 */
export function contextOff(record: Pick<ContextRecord, 'status' | 'systemOff' | 'groupOff'>): boolean {
  return switchedOff(record) || !liveStatus(record.status);
}

/** Whether an item is switched off whatever its status: its system's context, or its group, is off. */
export function switchedOff(record: Pick<ContextRecord, 'systemOff' | 'groupOff'>): boolean {
  return record.systemOff === true || record.groupOff === true;
}

/** Whether an item has an answer: text a model can read. A `pending_plan` question has none until it is answered. */
export function contextAnswered(record: Pick<ContextRecord, 'decl' | 'status'>): boolean {
  return record.status !== 'pending_plan' && (record.decl.content ?? '').trim() !== '';
}

/**
 * Whether a model may see an item at all (by name, or when a search asks for not-applicable items): live ones, and a
 * `not_applicable` one that has an answer. Never a hidden, pending-approval, pending-plan or staged item, nor a not-applicable
 * one with no answer.
 */
export function modelSeesContext(record: Pick<ContextRecord, 'status' | 'systemOff' | 'groupOff' | 'decl'>): boolean {
  if (switchedOff(record)) return false;
  return liveStatus(record.status) || (record.status === 'not_applicable' && contextAnswered(record));
}

/** When an item last changed: its `lastModified`, else when it was last written. */
export function lastModifiedOf(record: Pick<ContextRecord, 'lastModified' | 'updatedAt'>): number {
  return record.lastModified ?? record.updatedAt;
}

/**
 * The record with its status set and the change kept in its history (`STATUS_HISTORY_MAX` at most). The reason is kept
 * as `statusReason` (cleared when none is given); the same status again changes nothing.
 */
export function withStatus(record: ContextRecord, status: ContextStatus, change: { readonly by: ActorId; readonly reason?: string | undefined; readonly at: number }): ContextRecord {
  if (record.status === status && change.reason === record.statusReason) return record;
  const entry: ContextStatusChange = { status, from: record.status, by: change.by, at: change.at, ...(change.reason === undefined ? {} : { reason: change.reason }) };
  const { statusReason: _reason, ...rest } = record;
  return {
    ...rest, status, ...(change.reason === undefined ? {} : { statusReason: change.reason }),
    statusHistory: [...(record.statusHistory ?? []), entry].slice(-STATUS_HISTORY_MAX),
  };
}
