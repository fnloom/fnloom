/**
 * The release's update flags, computed so nobody has to remember them (the plan's release discipline).
 *
 * - **Snapshots** (`snapshot()`): what a release is, as data: every table's columns and indexes, the data steps, the
 *   schema epochs, the web API's endpoints and generation, the link protocols, and the setting names. Kept per release
 *   in `release/snapshots/<version>.json`, committed, so the next release diffs against it.
 * - **Flags** (`computeFlags()`): the diff against the previous release's snapshot, and the hand-written overrides in
 *   `release/update/<version>.json`, give the manifest's `update` block: rolling or not and why, the front-end refresh,
 *   the epochs, the new data steps (destructive ones listed), the link protocol range, removed settings. An override may
 *   only make a flag stricter; one that loosens what was computed fails the release.
 * - **The installer** (`updater` in the overrides): a custom updater, capabilities beyond the standard set, or a
 *   drain time of its own. Asking for `db.read`/`db.write` needs `why` (people are shown it), and a custom updater or
 *   data access (the installer's, or a hook's) needs a second review before the release is signed (`needsSecondReview`,
 *   the release job's gate), as does a release whose control channel has commands the previous release's didn't.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  API_ACCEPTS, API_EPOCH, compareVersions, CONTROL_COMMANDS, CONTROL_PROTOCOL, DATA_CAPABILITIES, DRAIN_HARD, hubWebSpec, LINK_PROTOCOLS, RequiredAction, UpdateCapability, UpdateFlags,
  type DataStepHeader, type FrontendRefresh,
} from '@fnloom/core';
import { HUB_SETTINGS } from '@fnloom/hub';
import { z } from 'zod';
import { hubDataStepHeaders } from '../../packages/hub/src/store/data-steps.ts';
import { HUB_SCHEMA } from '../../packages/hub/src/store/hub-meta.ts';
import { TABLE_NAMES, tableIndexes, tableLayout } from '../../packages/hub/src/store/schema.ts';
import { REPO } from './config.ts';

/** What a release is, as data. */
export const Snapshot = z.object({
  format: z.literal(1),
  version: z.string(),
  schema: z.object({
    epoch: z.number().int(), minReader: z.number().int(),
    tables: z.record(z.string(), z.object({ columns: z.record(z.string(), z.string()), indexes: z.array(z.array(z.string())) })),
  }),
  steps: z.array(z.object({ id: z.string(), rev: z.number().int().min(1).default(1), kind: z.enum(['expand', 'data', 'contract']), since: z.string(), destructive: z.object({ what: z.string(), probe: z.string().optional(), keepsCopy: z.string().optional() }).optional() })),
  api: z.object({ epoch: z.number().int(), accepts: z.array(z.number().int()), endpoints: z.array(z.string()) }),
  link: z.object({ min: z.number().int(), max: z.number().int() }),
  settings: z.array(z.string()),
  /** The update control channel: its protocol and commands (absent in snapshots before 0.10.0). */
  control: z.object({ protocol: z.number().int(), commands: z.array(z.string()) }).optional(),
});
export type Snapshot = z.infer<typeof Snapshot>;

/** The folders the release tooling keeps its files in. */
export const RELEASE_DIRS = {
  snapshots: join(REPO, 'release', 'snapshots'),
  notes: join(REPO, 'release', 'notes'),
  overrides: join(REPO, 'release', 'update'),
} as const;

/** This code's snapshot. */
export function snapshot(version: string): Snapshot {
  const tables = Object.fromEntries([...TABLE_NAMES].sort().map((name) => [name, {
    columns: Object.fromEntries([...tableLayout(name)].sort(([a], [b]) => a.localeCompare(b))),
    indexes: tableIndexes(name).map((columns) => [...columns]),
  }]));
  const steps = hubDataStepHeaders().map((header: DataStepHeader) => ({
    id: header.id, rev: header.rev, kind: header.kind, since: header.since, ...(header.destructive === undefined ? {} : { destructive: header.destructive }),
  }));
  return {
    format: 1, version,
    schema: { epoch: HUB_SCHEMA.epoch, minReader: HUB_SCHEMA.minReader, tables },
    steps,
    api: { epoch: API_EPOCH, accepts: [...API_ACCEPTS], endpoints: Object.keys(hubWebSpec.endpoints).sort() },
    link: { min: LINK_PROTOCOLS.min, max: LINK_PROTOCOLS.max },
    settings: HUB_SETTINGS.describe().flatMap((field) => field.vars).sort(),
    control: { protocol: CONTROL_PROTOCOL, commands: Object.keys(CONTROL_COMMANDS).sort() },
  };
}

/** The snapshot of the newest release before `version` kept in the folder, if any. */
export function previousSnapshot(version: string, dir: string = RELEASE_DIRS.snapshots): Snapshot | undefined {
  if (!existsSync(dir)) return undefined;
  const versions = readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length))
    .filter((v) => /^\d+\.\d+\.\d+/.test(v) && compareVersions(v, version) < 0).sort(compareVersions);
  const last = versions.at(-1);
  return last === undefined ? undefined : Snapshot.parse(JSON.parse(readFileSync(join(dir, `${last}.json`), 'utf8')));
}

/** The oldest release snapshot kept: what a release can update from by default. */
export function oldestSnapshot(dir: string = RELEASE_DIRS.snapshots): string | undefined {
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length)).filter((v) => /^\d+\.\d+\.\d+/.test(v)).sort(compareVersions)[0];
}

/** The hand-written overrides for a release (`release/update/<version>.json`): only ever stricter than computed. */
export const Overrides = z.object({
  fromAtLeast: z.string().optional(),
  rolling: z.literal(false).optional(),
  rollingWhy: z.string().optional(),
  frontendRefresh: z.enum(['none', 'soft', 'required']).optional(),
  actions: z.array(RequiredAction).default([]),
  settings: z.object({ renamed: z.record(z.string(), z.string()).default({}) }).optional(),
  /**
   * A loosening, so a reviewed one: a `data` step (by id) whose rewritten rows the older hub reads both ways, with why.
   * It keeps the release rolling only with `because` (who reviewed it and how it was tested).
   */
  readsBoth: z.record(z.string(), z.string()).default({}),
  /** This is the first release with update manifests: there is no snapshot before it to compare with. */
  first: z.boolean().default(false),
  /**
   * The installer: `custom` (the release ships its own; a second review and its own side-by-side run), capabilities
   * beyond the standard set (`db.read`/`db.write` need `why`, in customer words), and its own drain time (ms, at most
   * the hard limit).
   */
  updater: z.object({
    kind: z.enum(['default', 'custom']).default('default'),
    capabilities: z.array(z.string()).default([]),
    why: z.string().optional(),
    drainSoft: z.number().int().min(0).optional(),
    /** The release's hooks (at the workflow's hook points) and what each asks for beyond the installer's own. */
    hooks: z.record(z.string(), z.object({ capabilities: z.array(z.string()).default([]) })).default({}),
  }).optional(),
  because: z.string().optional(),
});
export type Overrides = z.infer<typeof Overrides>;

const REFRESH: readonly FrontendRefresh[] = ['none', 'soft', 'required'];

/** What `computeFlags` found besides the flags: problems that fail the release, and notes for the person releasing. */
export interface FlagReport {
  readonly update: UpdateFlags;
  readonly problems: readonly string[];
  readonly notes: readonly string[];
}

/**
 * The manifest's `update` block from this release's snapshot, the previous one's and the overrides. A table column
 * whose kind changed, a link protocol the previous release spoke that this one doesn't, or a new `data` step makes it
 * not rolling; a removed web endpoint without a new API generation is a problem; an override that loosens a flag is a
 * problem.
 */
export function computeFlags(current: Snapshot, previous: Snapshot | undefined, overrides: Overrides = Overrides.parse({}), options: { readonly fromAtLeast?: string; readonly nodeRange: string; readonly webChanged?: boolean } = { nodeRange: '>=22.21' }): FlagReport {
  const problems: string[] = [];
  const notes: string[] = [];
  const why: string[] = [];
  // the schema: a kind change on a table that may hold rows can't run beside the release before
  for (const [table, now] of Object.entries(current.schema.tables)) {
    const was = previous?.schema.tables[table];
    if (was === undefined) continue;
    for (const [column, kind] of Object.entries(now.columns)) {
      const before = was.columns[column];
      if (before !== undefined && before !== kind) why.push(`The ${table} table's ${column} changes from ${before} to ${kind}.`);
    }
    for (const column of Object.keys(was.columns)) if (!(column in now.columns)) notes.push(`${table}.${column} left the schema; its column and data stay (the migrator keeps retired columns).`);
  }
  // no release before to compare with fails the release, unless this is said to be the first (never fail open)
  if (previous === undefined && !overrides.first) problems.push('no snapshot of the release before was found in release/snapshots: the flags can\'t be computed (say `first: true` in release/update only for the first release with manifests)');
  if (overrides.first && overrides.because === undefined) problems.push('release/update says first without because');
  // new data steps (or a step at a new revision, which every hub runs again) since the release before
  const stepKey = (step: { readonly id: string; readonly rev: number }): string => `${step.id}@${String(step.rev)}`;
  const known = new Set(previous?.steps.map(stepKey) ?? []);
  const added = current.steps.filter((step) => !known.has(stepKey(step)));
  const destructive = added.filter((step) => step.kind === 'contract' || step.destructive !== undefined).map((step) => {
    if (step.destructive === undefined) problems.push(`data step ${step.id} is a contract step but declares nothing it removes (destructive.what)`);
    return { id: step.id, what: step.destructive?.what ?? step.id, backupRequired: true, ...(step.destructive?.probe === undefined ? {} : { probe: step.destructive.probe }), ...(step.destructive?.keepsCopy === undefined ? {} : { keepsCopy: step.destructive.keepsCopy }) };
  });
  // removing or rewriting data can't run beside the version before
  for (const step of destructive) why.push(`Data step ${step.id} removes or rewrites data: ${step.what}`);
  const readsBoth = Object.keys(overrides.readsBoth);
  if (readsBoth.length > 0 && overrides.because === undefined) problems.push(`release/update says the older hub reads both shapes for ${readsBoth.join(', ')} without because (a reviewed loosening)`);
  for (const id of readsBoth) notes.push(`reviewed loosening: ${id} stays rolling because the older hub reads both shapes (${overrides.readsBoth[id] ?? ''})`);
  // the version before recorded no data steps at all (before update bookkeeping): one honest reason, not one per step
  const untracked = previous !== undefined && previous.steps.length === 0 && added.some((step) => step.kind === 'data' && step.destructive === undefined);
  if (untracked) why.push('The version before doesn\'t record which data steps it ran, so it can\'t run beside this one.');
  for (const step of added) {
    if (untracked || step.kind !== 'data' || step.destructive !== undefined || previous === undefined) continue;
    if (overrides.readsBoth[step.id] === undefined || overrides.because === undefined) why.push(`Data step ${step.id} rewrites stored rows the version before reads the old way.`);
  }
  // the web API: a removed endpoint needs a new generation (or an adapter that keeps it)
  if (previous !== undefined) {
    const removed = previous.api.endpoints.filter((name) => !current.api.endpoints.includes(name));
    if (removed.length > 0 && current.api.epoch === previous.api.epoch) problems.push(`web endpoints removed without a new API_EPOCH (or an adapter): ${removed.join(', ')}`);
  }
  let refresh: FrontendRefresh = previous === undefined || options.webChanged === false ? 'none' : 'soft';
  if (previous !== undefined && !current.api.accepts.includes(previous.api.epoch)) refresh = 'required';
  // the link protocol: systems the release before spoke to must still connect
  if (previous !== undefined && (previous.link.max < current.link.min)) why.push(`Systems built for link protocol ${String(previous.link.max)} can't connect to this version.`);
  // the version before must still read the data once this one has migrated it
  if (previous !== undefined && current.schema.minReader > previous.schema.epoch) why.push(`The data this version writes needs a reader of generation ${String(current.schema.minReader)}; the version before reads ${String(previous.schema.epoch)}.`);
  // windows from before the version handshake send no header: a required reload can't reach them
  if (refresh === 'required' && previous !== undefined) notes.push('frontendRefresh is required: windows from before the version handshake (0.8.2 and earlier) send no x-fnloom-ui and are never told to reload; plan for them.');
  // the epochs only grow
  if (previous !== undefined && current.schema.epoch < previous.schema.epoch) problems.push(`HUB_SCHEMA.epoch went down (${String(previous.schema.epoch)} → ${String(current.schema.epoch)})`);
  // settings that left
  const removedSettings = previous === undefined ? [] : previous.settings.filter((name) => !current.settings.includes(name) && !(name in (overrides.settings?.renamed ?? {})));

  // overrides: only stricter
  if (overrides.frontendRefresh !== undefined) {
    if (REFRESH.indexOf(overrides.frontendRefresh) < REFRESH.indexOf(refresh)) problems.push(`release/update says frontendRefresh ${overrides.frontendRefresh}, looser than the computed ${refresh}`);
    else refresh = overrides.frontendRefresh;
  }
  const rolling = why.length === 0 && overrides.rolling === undefined;
  if (overrides.rolling === false && overrides.rollingWhy === undefined) problems.push('release/update makes it not rolling without rollingWhy (the reason people are shown)');
  const fromAtLeast = overrides.fromAtLeast ?? options.fromAtLeast ?? current.version;
  if (options.fromAtLeast !== undefined && overrides.fromAtLeast !== undefined && compareVersions(overrides.fromAtLeast, options.fromAtLeast) < 0) {
    problems.push(`release/update says fromAtLeast ${overrides.fromAtLeast}, older than the oldest tested ${options.fromAtLeast}`);
  }
  // the installer: what it asks for, and why
  const installer = overrides.updater;
  for (const name of installer?.capabilities ?? []) if (!UpdateCapability.safeParse(name).success) problems.push(`release/update asks for an installer capability that doesn't exist: ${name}`);
  const data = (installer?.capabilities ?? []).filter((name) => DATA_CAPABILITIES.some((c) => c === name));
  if (data.length > 0 && (installer?.why ?? '').trim() === '') problems.push(`release/update asks for ${data.join(', ')} without why (people are shown it before they say yes)`);
  if (installer?.kind === 'custom' && (installer.why ?? '').trim() === '') problems.push('release/update ships a custom installer without why');
  if (installer?.drainSoft !== undefined && installer.drainSoft > DRAIN_HARD) problems.push(`release/update sets drainSoft ${String(installer.drainSoft)}, past the ${String(DRAIN_HARD)} ms hard limit`);
  if (needsSecondReview(overrides)) notes.push('this release needs a second review before it is signed: a custom installer, or one that reads or changes data directly');
  const update = UpdateFlags.parse({
    fromAtLeast,
    rolling,
    rollingWhy: rolling ? null : [...why, ...(overrides.rollingWhy === undefined ? [] : [overrides.rollingWhy])].join(' '),
    frontendRefresh: refresh,
    apiEpoch: current.api.epoch,
    apiAccepts: current.api.accepts,
    schema: { epoch: current.schema.epoch, readsFrom: previous?.schema.epoch ?? current.schema.epoch, minReader: current.schema.minReader },
    destructive,
    actions: overrides.actions,
    systems: { protocol: current.link },
    runtime: { nodeRange: options.nodeRange },
    migrations: added.map((step) => ({ id: step.id, kind: step.kind })),
    settings: { renamed: overrides.settings?.renamed ?? {}, removed: removedSettings },
    updater: {
      kind: installer?.kind ?? 'default',
      capabilities: installer?.capabilities ?? [],
      why: installer?.why ?? null,
      ...(installer?.drainSoft === undefined ? {} : { drainSoft: Math.min(installer.drainSoft, DRAIN_HARD) }),
    },
  });
  return { update, problems, notes };
}

/**
 * Whether a release needs a second review before it is signed: a custom installer, an installer or a hook that reads or
 * changes data, or control commands the previous release's channel didn't have (a snapshot before 0.10.0 lists none,
 * so there is nothing to compare with).
 */
export function needsSecondReview(overrides: Overrides, current?: Snapshot, previous?: Snapshot): boolean {
  const installer = overrides.updater;
  const data = (names: readonly string[]): boolean => names.some((name) => DATA_CAPABILITIES.some((c) => c === name));
  if (installer?.kind === 'custom' || data(installer?.capabilities ?? [])) return true;
  if (Object.values(installer?.hooks ?? {}).some((hook) => data(hook.capabilities))) return true;
  return newControlCommands(current, previous).length > 0;
}

/** Control commands this release has that the previous one's channel didn't (none when either snapshot lists none). */
export function newControlCommands(current: Snapshot | undefined, previous: Snapshot | undefined): string[] {
  if (current?.control === undefined || previous?.control === undefined) return [];
  const before = new Set(previous.control.commands);
  return current.control.commands.filter((command) => !before.has(command));
}
