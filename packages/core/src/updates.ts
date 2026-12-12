/**
 * Updates: the shapes every part of the update system shares, and the pure functions over them.
 *
 * - **Versions**: `compareVersions` and `satisfiesRange` (a small semver subset: `>=0.8 <1`, `^0.8.0`, `0.8.x`, `||`),
 *   with no dependency, so the hub, the SDK, the release tooling and an updater all read ranges the same way.
 * - **The release manifest** (`ReleaseManifest`): one signed file per version: its notes, its update flags (`UpdateFlags`:
 *   rolling or not, whether open windows must reload, the schema epochs, what it removes, what a person must do, what
 *   systems need) and its artifacts with their hashes. The channel index (`ChannelIndex`) lists the versions.
 * - **Jumping several versions** (`combinePath`): the hub fetches every manifest on the path and combines their flags
 *   itself, the strictest winning, never trusting a merged answer from the server.
 * - **Data steps** (`DataStepHeader`): how a stored-data change declares what it is (`expand`, `data`, `contract`).
 * - **The handover plan** (`HandoverPlan`): what the launcher is told to do to move to a new hub.
 * - **The version handshake** between the web app and the hub (`UI_VERSION_HEADER`, `uiVerdict`).
 */
import { z } from 'zod';
import { SemVer } from './package.ts';

// ─── Versions ─────────────────────────────────────────────────────────────────

/** A version's numeric parts and its prerelease tag (`0.9.0-beta.2` → `[0, 9, 0]`, `beta.2`). */
function versionParts(version: string): { readonly nums: readonly number[]; readonly pre: string | undefined } {
  const clean = version.trim().replace(/^v/, '').split('+')[0] ?? '';
  const dash = clean.indexOf('-');
  const core = dash < 0 ? clean : clean.slice(0, dash);
  const pre = dash < 0 ? undefined : clean.slice(dash + 1);
  const nums = core.split('.').map((part) => (part === '' || part === 'x' || part === '*' ? 0 : Number(part)));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) throw new Error(`not a version: ${version}`);
  while (nums.length < 3) nums.push(0);
  return { nums, pre };
}

/** Compare two prerelease tags by their dot-separated identifiers (numbers numerically, below words). */
function comparePre(a: string, b: string): number {
  const as = a.split('.');
  const bs = b.split('.');
  for (let i = 0; i < Math.max(as.length, bs.length); i += 1) {
    const x = as[i];
    const y = bs[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x) ? Number(x) : undefined;
    const yn = /^\d+$/.test(y) ? Number(y) : undefined;
    if (xn !== undefined && yn !== undefined) { if (xn !== yn) return xn < yn ? -1 : 1; continue; }
    if (xn !== undefined) return -1;
    if (yn !== undefined) return 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Negative when `a` is older than `b`, positive when newer, 0 when the same (semver order; a prerelease is older). */
export function compareVersions(a: string, b: string): number {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i += 1) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.pre === undefined && y.pre === undefined) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return comparePre(x.pre, y.pre);
}

/** One comparator of a range (`>=0.8.0`), as a test on a version. */
function comparator(text: string): (version: string) => boolean {
  const match = /^(>=|<=|>|<|=|\^|~)?\s*v?(\d+(?:\.(?:\d+|x|\*))?(?:\.(?:\d+|x|\*))?(?:-[0-9A-Za-z.-]+)?)$/.exec(text);
  if (match === null) throw new Error(`not a version range: ${text}`);
  const op = match[1] ?? '';
  const raw = match[2] ?? '';
  const given = raw.split('-')[0]?.split('.') ?? [];
  const wild = given.length < 3 || given.some((part) => part === 'x' || part === '*');
  const base = raw;
  const nums = versionParts(raw).nums;
  const major = nums[0] ?? 0;
  const minor = nums[1] ?? 0;
  /** The first version past a wildcard (`0.8.x` → `0.9.0`, `1` → `2.0.0`). */
  const ceiling = (): string => {
    const fixed = given.filter((part) => part !== 'x' && part !== '*').length;
    return fixed <= 1 ? `${major + 1}.0.0` : `${major}.${minor + 1}.0`;
  };
  switch (op) {
    case '>=': return (v) => compareVersions(v, base) >= 0;
    case '>': return (v) => compareVersions(v, base) > 0;
    case '<=': return (v) => compareVersions(v, base) <= 0;
    case '<': return (v) => compareVersions(v, base) < 0;
    case '^': {
      // ^1.2.3 → <2.0.0; ^0.8.1 → <0.9.0; ^0.0.3 → <0.0.4
      const upper = major > 0 ? `${major + 1}.0.0` : minor > 0 ? `0.${minor + 1}.0` : `0.0.${(nums[2] ?? 0) + 1}`;
      return (v) => compareVersions(v, base) >= 0 && compareVersions(v, upper) < 0;
    }
    case '~': {
      const upper = `${major}.${minor + 1}.0`;
      return (v) => compareVersions(v, base) >= 0 && compareVersions(v, upper) < 0;
    }
    default:
      if (wild) { const upper = ceiling(); return (v) => compareVersions(v, base) >= 0 && compareVersions(v, upper) < 0; }
      return (v) => compareVersions(v, base) === 0;
  }
}

/**
 * Whether a version is in a range: comparators separated by spaces must all hold (`>=0.8 <1`), alternatives are
 * separated by `||`; `*` or an empty range accepts every version. Throws on a range it can't read.
 */
export function satisfiesRange(version: string, range: string): boolean {
  const alternatives = range.split('||').map((part) => part.trim());
  return alternatives.some((alternative) => {
    if (alternative === '' || alternative === '*' || alternative === 'x') return true;
    // `>= 0.8` written with a space: join an operator to its version
    const tokens = alternative.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/);
    return tokens.every((token) => comparator(token)(version));
  });
}

// ─── The release manifest ─────────────────────────────────────────────────────

/** How open browser windows take an update: nothing changes for them, a reload is offered, or they must reload. */
export const FrontendRefresh = z.enum(['none', 'soft', 'required']);
export type FrontendRefresh = z.infer<typeof FrontendRefresh>;

/** How severe each `FrontendRefresh` is, for combining (the most severe wins). */
export const REFRESH_RANK: Readonly<Record<FrontendRefresh, number>> = { none: 0, soft: 1, required: 2 };

/** The stored-data generation a version leaves, the oldest it migrates from, and the oldest a running hub must have. */
export const SchemaEpochs = z.object({
  epoch: z.number().int().min(0),
  readsFrom: z.number().int().min(0),
  minReader: z.number().int().min(0),
});
export type SchemaEpochs = z.infer<typeof SchemaEpochs>;

/** A migration that removes or rewrites data, said in customer words, with the probe that counts what it touches. */
export const DestructiveChange = z.object({
  id: z.string(),
  what: z.string(),
  probe: z.string().optional(),
  backupRequired: z.boolean().default(true),
  keepsCopy: z.string().optional(),
});
export type DestructiveChange = z.infer<typeof DestructiveChange>;

/** Something a person must do before or after an update. */
export const RequiredAction = z.object({
  id: z.string(),
  when: z.enum(['before', 'after']),
  who: z.enum(['admin', 'everyone', 'owner']),
  blocking: z.boolean().default(false),
  text: z.string(),
  link: z.string().optional(),
  appliesIf: z.string().optional(),
  /** A later action on the path that replaces this one. */
  supersededBy: z.string().optional(),
});
export type RequiredAction = z.infer<typeof RequiredAction>;

/** A link protocol range: the oldest and newest a hub speaks. */
export const ProtocolRange = z.object({ min: z.number().int().min(1), max: z.number().int().min(1) });
export type ProtocolRange = z.infer<typeof ProtocolRange>;

/** What a version needs from and changes for systems. */
export const SystemsFlags = z.object({
  protocol: ProtocolRange,
  /** The SDK versions it accepts (a range). */
  sdk: z.string().default('*'),
  removedHubFns: z.array(z.string()).default([]),
  renamedHubFns: z.record(z.string(), z.string()).default({}),
  removedCapabilities: z.array(z.string()).default([]),
  /** Premade systems whose version changes with this release (they restart). */
  restarts: z.array(z.string()).default([]),
});
export type SystemsFlags = z.infer<typeof SystemsFlags>;

/** Where an updater hook runs in the default workflow. */
export const HookPoint = z.enum(['beforeBackup', 'beforeMigrate', 'afterMigrate', 'beforeSwitch', 'afterSwitch', 'afterDrain', 'later']);
export type HookPoint = z.infer<typeof HookPoint>;

/** Which updater installs a version, and what it may do. */
export const UpdaterFlags = z.object({
  kind: z.enum(['default', 'custom']).default('default'),
  artifact: z.string().default('updater'),
  controlProtocol: z.object({ min: z.number().int().min(1) }).default({ min: 1 }),
  capabilities: z.array(z.string()).default([]),
  steps: z.array(z.object({ id: z.string(), at: HookPoint, module: z.string(), capabilities: z.array(z.string()).default([]) })).default([]),
  /** Why it asks for more than the standard set (needed for `db.read`/`db.write`), in customer words. */
  why: z.string().nullable().default(null),
  /** How long this release lets the old version finish its work (ms), within the hard limit (`DRAIN_HARD`). */
  drainSoft: z.number().int().min(0).max(7_200_000).optional(),
});
export type UpdaterFlags = z.infer<typeof UpdaterFlags>;

/** How long the old version may keep finishing work before it is stopped whatever is left (2 hours; fixed). */
export const DRAIN_HARD = 7_200_000;
/** How long it finishes work before what's left moves the way a restart moves it, unless the release or a setting says less (1 hour). */
export const DRAIN_SOFT = 3_600_000;

/** A data step as the manifest lists it: its kind, the tables it touches and what it costs per row. */
export const ManifestMigration = z.object({
  id: z.string(),
  kind: z.enum(['expand', 'data', 'contract']),
  tables: z.array(z.string()).default([]),
  costPerRow: z.number().min(0).default(0),
});
export type ManifestMigration = z.infer<typeof ManifestMigration>;

/** A version's update flags: everything an installed hub needs to decide how to move to it. */
export const UpdateFlags = z.object({
  /** The oldest version that can update straight to this one; older ones step through a stepping stone. */
  fromAtLeast: SemVer,
  /** Old and new can run side by side on the same data. */
  rolling: z.boolean(),
  /** Why not, in customer words. */
  rollingWhy: z.string().nullable().default(null),
  frontendRefresh: FrontendRefresh,
  /** The web API generation this version speaks, and the ones it still accepts from open windows. */
  apiEpoch: z.number().int().min(0),
  apiAccepts: z.array(z.number().int().min(0)),
  schema: SchemaEpochs,
  destructive: z.array(DestructiveChange).default([]),
  actions: z.array(RequiredAction).default([]),
  systems: SystemsFlags,
  frontDoor: z.object({ protocol: z.number().int().min(1) }).default({ protocol: 1 }),
  updater: UpdaterFlags.default(UpdaterFlags.parse({})),
  runtime: z.object({ node: z.string().optional(), nodeRange: z.string() }),
  desktopShell: z.object({ min: SemVer }).optional(),
  migrations: z.array(ManifestMigration).default([]),
  /** Settings this version renamed (old → new) or removed. */
  settings: z.object({ renamed: z.record(z.string(), z.string()).default({}), removed: z.array(z.string()).default([]) }).default({ renamed: {}, removed: [] }),
  disk: z.object({ runtime: z.number().int().min(0), migrationFactor: z.number().min(0) }).optional(),
});
export type UpdateFlags = z.infer<typeof UpdateFlags>;

/** One note in a release's what's new. */
export const ReleaseNoteItem = z.object({ kind: z.enum(['new', 'better', 'fixed', 'removed']), text: z.string() });
export type ReleaseNoteItem = z.infer<typeof ReleaseNoteItem>;

/** A release's notes, in customer words. */
export const ReleaseNotes = z.object({
  title: z.string(),
  summary: z.string().default(''),
  items: z.array(ReleaseNoteItem).default([]),
  url: z.string().optional(),
});
export type ReleaseNotes = z.infer<typeof ReleaseNotes>;

/** A file a release ships, covered by its hashes in the signed manifest. */
export const ReleaseArtifact = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string().optional(),
  mirrors: z.array(z.string()).default([]),
  size: z.number().int().min(0).optional(),
  sha256: z.string().optional(),
  sha512: z.string().optional(),
  digest: z.string().optional(),
  platform: z.string().optional(),
  arch: z.string().optional(),
  node: z.string().optional(),
  signed: z.string().optional(),
});
export type ReleaseArtifact = z.infer<typeof ReleaseArtifact>;

/**
 * An artifact's name as a file name in a folder the hub writes (downloads, an update's folder): a plain name, never a
 * path. Throws for anything else (a container image's name, `../x`, `a/b`), so a manifest can't name a file elsewhere.
 */
export function artifactFileName(artifact: Pick<ReleaseArtifact, 'name'>): string {
  const name = artifact.name;
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/.test(name) || name.includes('..')) throw new Error(`the release names a file ${JSON.stringify(name)} that isn't a plain file name`);
  return name;
}

/** The release channels: stable releases, and beta (prerelease tags). */
export const ReleaseChannel = z.enum(['stable', 'beta']);
export type ReleaseChannel = z.infer<typeof ReleaseChannel>;

/** The format of `manifest.json` this hub reads. */
export const MANIFEST_FORMAT = 1;

/** `manifest.json`: one per version, signed, immutable once published. */
export const ReleaseManifest = z.object({
  format: z.literal(MANIFEST_FORMAT),
  product: z.literal('fnloom'),
  version: SemVer,
  channel: ReleaseChannel,
  date: z.string(),
  keyId: z.string(),
  notes: ReleaseNotes,
  update: UpdateFlags,
  artifacts: z.array(ReleaseArtifact).default([]),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifest>;

/** One version in a channel index. */
export const ChannelVersion = z.object({
  version: SemVer,
  date: z.string(),
  fromAtLeast: SemVer,
  rolling: z.boolean(),
  frontendRefresh: FrontendRefresh,
  destructive: z.boolean(),
  actions: z.number().int().min(0),
  title: z.string(),
});
export type ChannelVersion = z.infer<typeof ChannelVersion>;

/** A channel's index (`channels/<channel>.json`), signed like a manifest. */
export const ChannelIndex = z.object({
  format: z.literal(MANIFEST_FORMAT),
  channel: ReleaseChannel,
  latest: SemVer,
  versions: z.array(ChannelVersion),
  revokedKeys: z.array(z.string()).default([]),
  generatedAt: z.string(),
});
export type ChannelIndex = z.infer<typeof ChannelIndex>;

// ─── Jumping several versions ─────────────────────────────────────────────────

/** The path from the running version to a target: the manifests of every version after the current one, up to the target. */
export interface UpdatePath {
  readonly from: string;
  readonly to: string;
  /** Each version's manifest, in any order (they are sorted). */
  readonly manifests: readonly ReleaseManifest[];
}

/** One hop's notes, under its version. */
export interface PathNotes {
  readonly version: string;
  readonly notes: ReleaseNotes;
}

/** What a whole path amounts to, combined from every version on it, the strictest winning. */
export interface CombinedUpdate {
  readonly from: string;
  readonly to: string;
  /** The versions on the path, oldest first. */
  readonly versions: readonly string[];
  /** Versions that must be installed first because the current one is below the next's `fromAtLeast` (empty: one hop). */
  readonly steppingStones: readonly string[];
  /** Every version rolling. */
  readonly rolling: boolean;
  /** Each version's reason it isn't rolling, by version. */
  readonly rollingWhy: ReadonlyArray<{ readonly version: string; readonly why: string }>;
  readonly frontendRefresh: FrontendRefresh;
  /** The target's. */
  readonly apiAccepts: readonly number[];
  readonly apiEpoch: number;
  /** The target's epoch, the highest `minReader` on the path. */
  readonly schema: SchemaEpochs;
  readonly destructive: readonly DestructiveChange[];
  readonly actions: readonly RequiredAction[];
  /** The protocol ranges systems must speak: the target's and each stepping stone's. */
  readonly protocols: readonly ProtocolRange[];
  readonly removedHubFns: readonly string[];
  /** Renames chained: `a → b → c` shows as `a → c`. */
  readonly renamedHubFns: Readonly<Record<string, string>>;
  readonly removedCapabilities: readonly string[];
  readonly restarts: readonly string[];
  readonly frontDoorProtocol: number;
  readonly desktopShellMin: string | undefined;
  /** Every node range on the path; a runtime must meet each. */
  readonly nodeRanges: readonly string[];
  /** Every version's notes, newest first. */
  readonly notes: readonly PathNotes[];
  /** The updater that runs the hop: custom when any on the path is; capabilities the union; hooks in version order. */
  readonly updater: UpdaterFlags;
  readonly migrations: readonly ManifestMigration[];
  readonly settings: { readonly renamed: Readonly<Record<string, string>>; readonly removed: readonly string[] };
  /**
   * Versions on the path that are skipped (not installed) although the hop starts below their `fromAtLeast`: the hop
   * relies on the installed version's own migrations covering them (its `fromAtLeast` says so). Shown, never silent.
   */
  readonly warnings: readonly string[];
}

/** Keep each id once, the latest text winning, in first-seen order. */
function latestById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const item of items) byId.set(item.id, item);
  return [...byId.values()];
}

/** The highest of some versions (undefined for none). */
function highest(versions: ReadonlyArray<string | undefined>): string | undefined {
  return versions.reduce<string | undefined>((best, v) => (v === undefined ? best : best === undefined || compareVersions(v, best) > 0 ? v : best), undefined);
}

/** A version on a path and the oldest version that can update straight to it (a manifest's or a channel index's). */
export interface PathStep {
  readonly version: string;
  readonly fromAtLeast: string;
}

/**
 * The stepping stones from `current` to the end of a sorted list of versions: while the current version is below the
 * next hop's target `fromAtLeast`, take the highest version on the path whose `fromAtLeast` it meets. Throws when
 * there is none.
 */
export function steppingStonesOf(current: string, sorted: readonly PathStep[]): string[] {
  const stones: string[] = [];
  const target = sorted.at(-1);
  if (target === undefined) return stones;
  let at = current;
  while (compareVersions(at, target.fromAtLeast) < 0) {
    const reachable = sorted.filter((m) => compareVersions(m.version, at) > 0 && compareVersions(at, m.fromAtLeast) >= 0);
    const next = reachable.at(-1);
    if (next === undefined) throw new Error(`no stepping stone from ${at} toward ${target.version}: ${target.version} needs ${target.fromAtLeast} or later`);
    stones.push(next.version);
    at = next.version;
  }
  return stones;
}

/** The stepping stones over a sorted list of manifests (`steppingStonesOf`). */
function steppingStones(current: string, sorted: readonly ReleaseManifest[]): string[] {
  return steppingStonesOf(current, sorted.map((m) => ({ version: m.version, fromAtLeast: m.update.fromAtLeast })));
}

/** Combine a path's manifests into one answer (§ "Jumping several versions"); pure and deterministic. */
export function combinePath(path: UpdatePath): CombinedUpdate {
  const sorted = [...path.manifests]
    .filter((m) => compareVersions(m.version, path.from) > 0 && compareVersions(m.version, path.to) <= 0)
    .sort((a, b) => compareVersions(a.version, b.version));
  const target = sorted.at(-1);
  if (target === undefined || target.version !== path.to) throw new Error(`the path from ${path.from} to ${path.to} has no manifest for ${path.to}`);
  const stones = steppingStones(path.from, sorted);
  const flags = sorted.map((m) => m.update);

  // renames chained over the path: a → b then b → c is a → c
  const renamed: Record<string, string> = {};
  for (const f of flags) {
    for (const [from, to] of Object.entries(f.systems.renamedHubFns)) {
      for (const [old, now] of Object.entries(renamed)) if (now === from) renamed[old] = to;
      renamed[from] = to;
    }
  }
  const settingsRenamed: Record<string, string> = {};
  for (const f of flags) {
    for (const [from, to] of Object.entries(f.settings.renamed)) {
      for (const [old, now] of Object.entries(settingsRenamed)) if (now === from) settingsRenamed[old] = to;
      settingsRenamed[from] = to;
    }
  }
  const actions = latestById(flags.flatMap((f) => f.actions));
  const kept = actions.filter((action) => action.supersededBy === undefined || !actions.some((a) => a.id === action.supersededBy));
  const stoneManifests = sorted.filter((m) => stones.includes(m.version));
  const updaters = flags.map((f) => f.updater);
  const minReader = Math.max(...flags.map((f) => f.schema.minReader));
  const union = (lists: ReadonlyArray<readonly string[]>): string[] => [...new Set(lists.flat())];
  // each hop starts at the version before it (the running one, then each stepping stone)
  const installed = [...stones, target.version];
  const warnings: string[] = [];
  for (const m of sorted) {
    if (installed.includes(m.version)) continue;
    const hop = installed.find((v) => compareVersions(v, m.version) > 0) ?? target.version;
    const start = [path.from, ...installed].filter((v) => compareVersions(v, hop) < 0).at(-1) ?? path.from;
    if (compareVersions(start, m.update.fromAtLeast) < 0) warnings.push(`${m.version} needs ${m.update.fromAtLeast} or later and is skipped: ${hop} migrates from ${start} itself.`);
  }

  return {
    from: path.from,
    to: target.version,
    versions: sorted.map((m) => m.version),
    steppingStones: stones,
    rolling: flags.every((f) => f.rolling),
    rollingWhy: sorted.filter((m) => !m.update.rolling).map((m) => ({ version: m.version, why: m.update.rollingWhy ?? 'This version can\'t run beside the one before it.' })),
    frontendRefresh: flags.reduce<FrontendRefresh>((worst, f) => (REFRESH_RANK[f.frontendRefresh] > REFRESH_RANK[worst] ? f.frontendRefresh : worst), 'none'),
    apiAccepts: target.update.apiAccepts,
    apiEpoch: target.update.apiEpoch,
    schema: { epoch: target.update.schema.epoch, readsFrom: target.update.schema.readsFrom, minReader },
    destructive: latestById(flags.flatMap((f) => f.destructive)),
    actions: kept,
    protocols: [target.update.systems.protocol, ...stoneManifests.map((m) => m.update.systems.protocol)],
    removedHubFns: union(flags.map((f) => f.systems.removedHubFns)),
    renamedHubFns: renamed,
    removedCapabilities: union(flags.map((f) => f.systems.removedCapabilities)),
    restarts: union(flags.map((f) => f.systems.restarts)),
    frontDoorProtocol: Math.max(...flags.map((f) => f.frontDoor.protocol)),
    desktopShellMin: highest(flags.map((f) => f.desktopShell?.min)),
    nodeRanges: [...new Set(flags.map((f) => f.runtime.nodeRange))],
    notes: [...sorted].reverse().map((m) => ({ version: m.version, notes: m.notes })),
    updater: {
      kind: updaters.some((u) => u.kind === 'custom') ? 'custom' : 'default',
      artifact: target.update.updater.artifact,
      controlProtocol: { min: Math.max(...updaters.map((u) => u.controlProtocol.min)) },
      capabilities: union(updaters.map((u) => u.capabilities)),
      steps: updaters.flatMap((u) => u.steps),
      why: target.update.updater.why,
      ...(target.update.updater.drainSoft === undefined ? {} : { drainSoft: target.update.updater.drainSoft }),
    },
    migrations: flags.flatMap((f) => f.migrations),
    settings: { renamed: settingsRenamed, removed: union(flags.map((f) => f.settings.removed)) },
    warnings,
  };
}

// ─── The handover plan ────────────────────────────────────────────────────────

/**
 * What the launcher is told to do to move from one running hub to a new one (`instance.start`), and what it does on its
 * own if the updater goes away: the versions and where the new runtime is, whether it is rolling, how open windows
 * take it, the limits of each phase (ms; drainSoft is 1 hour, drainHard 2), and the backup made first.
 */
export const HandoverPlan = z.object({
  format: z.literal(1),
  update: z.string(),
  from: z.object({ version: z.string(), boot: z.string(), port: z.number().int() }),
  to: z.object({ version: z.string(), runtime: z.string(), manifestSha256: z.string() }),
  rolling: z.boolean(),
  frontendRefresh: FrontendRefresh,
  timeouts: z.object({
    start: z.number().int().min(0).default(600_000),
    ready: z.number().int().min(0).default(120_000),
    drainSoft: z.number().int().min(0).default(3_600_000),
    drainHard: z.number().int().min(0).default(7_200_000),
    probation: z.number().int().min(0).default(300_000),
  }).default({ start: 600_000, ready: 120_000, drainSoft: 3_600_000, drainHard: 7_200_000, probation: 300_000 }),
  backup: z.string().optional(),
});
export type HandoverPlan = z.infer<typeof HandoverPlan>;

// ─── Data steps ───────────────────────────────────────────────────────────────

/**
 * What a stored-data step is: `expand` adds fields or rows and never changes what an older hub reads; `data` rewrites
 * rows (not rolling unless the older hub reads both shapes); `contract` removes, only in a release after its expand.
 */
export const DataStepKind = z.enum(['expand', 'data', 'contract']);
export type DataStepKind = z.infer<typeof DataStepKind>;

/** A data step's header: recorded once done, so a start never runs (or rescans for) it again. */
export const DataStepHeader = z.object({
  /** Unique and stable forever: the record of it having run is kept by this id. */
  id: z.string().regex(/^[a-z0-9][a-z0-9.-]*$/),
  /**
   * Its revision: raised whenever its code changes, so every hub runs it again (it is recorded as `<id>@<rev>`).
   * Steps are idempotent, so running a changed step again over rows it already changed is safe.
   */
  rev: z.number().int().min(1).default(1),
  kind: DataStepKind,
  /** The version it first shipped in (`0.0.0` for steps from before steps were recorded). */
  since: z.string(),
  /** What it removes or rewrites, for a `contract` step or a destructive `data` step. */
  destructive: z.object({ what: z.string(), probe: z.string().optional(), keepsCopy: z.string().optional() }).optional(),
  /** Seconds per row, roughly, so a hub can estimate how long it takes. */
  costPerRow: z.number().min(0).optional(),
  /** Run it at every start anyway (its work depends on more than the data, such as which systems are installed). */
  everyStart: z.boolean().optional(),
  /**
   * Run it again whenever a version other than the one that last ran it has started on the data since (an update, or a
   * rolled-back or side-by-side older hub writing the old shapes again); otherwise once, like any step.
   */
  onVersionChange: z.boolean().optional(),
});
export type DataStepHeader = z.infer<typeof DataStepHeader>;
/** A data step header as written (`rev` defaults to 1). */
export type DataStepHeaderInput = z.input<typeof DataStepHeader>;

// ─── The version handshake ────────────────────────────────────────────────────

/** The header every web API request carries, and the socket's first message: `<version>;<apiEpoch>;<build>`. */
export const UI_VERSION_HEADER = 'x-fnloom-ui';

/** The web API generation this code speaks. Bumped when a web endpoint or event changes in a way an older app can't follow. */
export const API_EPOCH = 1;

/** The generations a hub still accepts from open windows: its own and, for one release after a bump, the one before. */
export const API_ACCEPTS: readonly number[] = [API_EPOCH];

/** The file a web build writes beside its `index.html`, naming the build (`{ "build": "…", "version": "…" }`). */
export const WEB_BUILD_FILE = 'build.json';

/** What the web app says it is. */
export interface UiVersion {
  readonly version: string;
  readonly apiEpoch: number;
  readonly build: string;
}

/** The header's text for a web build. */
export function uiVersionHeader(ui: UiVersion): string {
  return `${ui.version};${String(ui.apiEpoch)};${ui.build}`;
}

/** Read the header; undefined when it is missing or not one (an older app, a script). */
export function parseUiVersion(header: string | null | undefined): UiVersion | undefined {
  if (header === null || header === undefined || header === '') return undefined;
  const [version, epoch, build] = header.split(';');
  const apiEpoch = Number(epoch);
  if (version === undefined || version === '' || !Number.isInteger(apiEpoch) || apiEpoch < 0) return undefined;
  return { version, apiEpoch, build: build ?? '' };
}

/**
 * What a hub tells a window about its app: the same version, a reload offered, a reload needed, or `unknown` (a window
 * that sends no header: an app from before the handshake, 0.8.2 and earlier, or a script; it is let through as before,
 * so the first release that needs windows to reload must plan for those that can't be told).
 */
export const UiVerdict = z.enum(['ok', 'reload-offered', 'reload-needed', 'unknown']);
export type UiVerdict = z.infer<typeof UiVerdict>;

/** What the hub is, for the handshake. */
export interface HubUiInfo {
  readonly version: string;
  readonly build: string;
  readonly apiEpoch: number;
  readonly apiAccepts: readonly number[];
}

/**
 * The verdict for a window: `unknown` when it doesn't say (let through as before); `reload-needed` when the hub no
 * longer accepts its API generation (its calls are refused with `ui-outdated` instead of half-working);
 * `reload-offered` for another version whose generation the hub still accepts; else `ok`. Builds of the same version
 * and generation are `ok` (a rebuild isn't an update), and so is a development app (`dev`).
 */
export function uiVerdict(ui: UiVersion | undefined, hub: HubUiInfo): UiVerdict {
  if (ui === undefined) return 'unknown';
  if (!hub.apiAccepts.includes(ui.apiEpoch)) return 'reload-needed';
  if (ui.version === 'dev' || (ui.version === hub.version && ui.apiEpoch === hub.apiEpoch)) return 'ok';
  return 'reload-offered';
}

/** The error code an API call from a window that must reload gets (409). */
export const UI_OUTDATED = 'ui-outdated';
