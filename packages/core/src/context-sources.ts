/**
 * Context sources: sets of files kept as context, imported from somewhere else and kept in step with it. A source
 * lives in one context group (everything it imports goes there, and the group decides who sees it), has file rules (the
 * kinds of files, folders and names it takes), a schedule (by hand, every so often, or live where its kind supports it),
 * and decision instructions: a decision model (the `source_pick` role, which falls back to the Decisions role's model)
 * or a chat model (an LLM, a set number of file names per call) decides, from file names only, which files to import.
 *
 * **The file ledger** (`sourceFiles`) keeps every file a source has seen, imported or not, with its decision, who or
 * what made it, when and why. A decided file is never asked about again; a person's include or exclude is final (only a
 * person changes it); re-evaluating asks again only about what a model decided and what is still undecided, and only
 * when someone presses "Re-evaluate". Excluding a file that was imported removes it absolutely (its context items, their
 * index entries, links and history, and its stored content) and leaves a one-line audit note (`sourceAudit`).
 *
 * **Syncs** (`sourceSyncs`) are the source's versions: each records what it saw, decided, imported and removed, and what
 * it cost (its receipt). Rolling back to a version removes what later syncs imported and puts back the content they
 * changed; removals stay removed.
 *
 * Kinds: `zip`, `files` and `local-folder` are built in. Cloud kinds (`google-drive`, `sharepoint`, `github`, `gitlab`,
 * `dropbox`) and `fs` (folders on a machine the fs system serves) plug in through the hub's source kinds, mostly from the
 * systems that offer them (`SourceKindInfo.available` says when one is not on this hub). The rules are matched here, so the browser applies the same rules to a folder it walks as the hub applies to a zip.
 */
import { z } from 'zod';
import { ContextGroupId } from './context-owners.ts';
import { NewContextStatus } from './context-questions.ts';
import { ProviderConnect } from './connect-providers.ts';
import { SourceKind, SourceLocationField, SourceScheduleMode, SourceStartRules } from './source-kinds.ts';
import { ActorId, IDS, PageRequest, QualifiedName, SystemName, Timestamp, Usd, page } from './primitives.ts';
import { ContentRef, ResourceUri } from './resources.ts';

// ─── Ids ──────────────────────────────────────────────────────────────────────

export const ContextSourceId = IDS.contextSource;
export type ContextSourceId = z.infer<typeof ContextSourceId>;
export const SourceSyncId = IDS.sourceSync;
export type SourceSyncId = z.infer<typeof SourceSyncId>;
export const SourceAuditId = IDS.sourceAudit;
export type SourceAuditId = z.infer<typeof SourceAuditId>;

// ─── Kinds ────────────────────────────────────────────────────────────────────

/** Who lists a kind's files: the browser (it walks a folder or the files picked) or the hub (a zip, a cloud service). */
export const SourceListing = z.enum(['client', 'hub']);
export type SourceListing = z.infer<typeof SourceListing>;

/** A kind as the add-source picker shows it: what it supports, and whether this hub has it (and if not, why). */
export const SourceKindInfo = z.object({
  kind: SourceKind,
  label: z.string(),
  about: z.string(),
  listing: SourceListing,
  /** The schedule modes it supports. */
  schedules: z.array(SourceScheduleMode),
  /** Whether a person can add one on this hub now. */
  available: z.boolean(),
  /** Why it can't be added yet (a later build, or another edition). */
  unavailable: z.string().optional(),
  /** The system that offers it (a kind a system brings, manifest `sources`); absent: built in or an extension's. */
  system: SystemName.optional(),
  /** Its own icon (a system's kind may bring one); absent: the kind's usual. */
  icon: z.string().optional(),
  /** How its sources sign in (the wizard's Connect step); absent: they don't. */
  connect: ProviderConnect.optional(),
  /** What the wizard asks for, in order (each goes in the source's `location`). */
  location: z.array(SourceLocationField).optional(),
  /** Its sources each use one instance of its system: the first location field (`instance`) chooses it. */
  perInstance: z.boolean().optional(),
  /** The file rules a new source of it starts with in the wizard; absent: the usual ones. */
  startRules: SourceStartRules.optional(),
});
export type SourceKindInfo = z.infer<typeof SourceKindInfo>;

// ─── Rules ────────────────────────────────────────────────────────────────────

/**
 * Families of files a source takes, by extension: each one names the extensions it covers. A rule's `types` lists
 * families and single extensions (`.md`).
 */
export const FILE_FAMILIES = {
  documents: ['.pdf', '.doc', '.docx', '.odt', '.rtf', '.pages', '.ppt', '.pptx', '.odp', '.key', '.epub'],
  text: ['.txt', '.md', '.markdown', '.mdx', '.rst', '.adoc', '.org', '.tex', '.html', '.htm', '.xml'],
  data: ['.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.xls', '.xlsx', '.ods'],
  code: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.cs', '.c', '.h', '.cpp', '.hpp', '.php', '.swift', '.sh', '.sql', '.vue', '.svelte', '.css', '.scss'],
  images: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.tif', '.tiff', '.heic'],
  audio: ['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac'],
  video: ['.mp4', '.mov', '.webm', '.mkv', '.avi'],
} as const satisfies Record<string, readonly string[]>;
export type FileFamily = keyof typeof FILE_FAMILIES;
export const FILE_FAMILY_NAMES: readonly FileFamily[] = ['documents', 'text', 'data', 'code', 'images', 'audio', 'video'];

/** A file family or one extension (`.md`). */
export const FileType = z.union([z.enum(['documents', 'text', 'data', 'code', 'images', 'audio', 'video'] as const satisfies readonly FileFamily[]), z.string().regex(/^\.[a-z0-9]{1,12}$/, 'an extension like .md')]);
export type FileType = z.infer<typeof FileType>;

/** The largest file a source imports unless its rules say less (bytes). */
export const SOURCE_FILE_MAX = 200 * 1024 * 1024;

/**
 * What a source takes, applied before any model sees a name (a file they drop is `ruled-out`, which costs nothing and
 * is looked at again when the rules change):
 * - `types`: families and extensions (documents and text by default);
 * - `dirsInclude`: only these folders (and what is under them), when any are given; `dirsExclude`: never these (excluding
 *   a folder rules out everything under it);
 * - `include` / `exclude`: name patterns (`*`, `**`, `?`, `{a,b}`) on the path from the source's top;
 * - `maxBytes`, `maxFiles`; `hidden`: also files and folders whose name starts with a dot; `followLinks`: follow links.
 */
const RULE_FIELDS = {
  types: z.array(FileType).max(100),
  dirsInclude: z.array(z.string().min(1).max(500)).max(200),
  dirsExclude: z.array(z.string().min(1).max(500)).max(200),
  include: z.array(z.string().min(1).max(500)).max(200),
  exclude: z.array(z.string().min(1).max(500)).max(200),
  maxBytes: z.number().int().min(1).max(SOURCE_FILE_MAX),
  maxFiles: z.number().int().min(1).max(1_000_000),
  hidden: z.boolean(),
  followLinks: z.boolean(),
};
export const SourceRules = z.object({
  types: RULE_FIELDS.types.default(['documents', 'text']),
  dirsInclude: RULE_FIELDS.dirsInclude.default([]),
  dirsExclude: RULE_FIELDS.dirsExclude.default([]),
  include: RULE_FIELDS.include.default([]),
  exclude: RULE_FIELDS.exclude.default([]),
  maxBytes: RULE_FIELDS.maxBytes.default(50 * 1024 * 1024),
  maxFiles: RULE_FIELDS.maxFiles.default(20_000),
  hidden: RULE_FIELDS.hidden.default(false),
  followLinks: RULE_FIELDS.followLinks.default(false),
});
export type SourceRules = z.infer<typeof SourceRules>;
export type SourceRulesInput = z.input<typeof SourceRules>;
/** Some of the rules, as a change sends them (a field left out keeps what it was: no defaults). */
export const SourceRulesPatch = z.object(RULE_FIELDS).partial();
export type SourceRulesPatch = z.infer<typeof SourceRulesPatch>;

/** The rules a new source starts with: documents and text. */
export const DEFAULT_SOURCE_RULES: SourceRules = SourceRules.parse({});

// ─── Deciding ─────────────────────────────────────────────────────────────────

/** The most file names one LLM call is given, unless the source says otherwise. */
export const SOURCE_LLM_BATCH = 256;

/**
 * How a source decides which files to import, from their names only:
 * - `none`: every file the rules let through is imported;
 * - `model`: the Source file picker role's decision model (`source_pick`, else the Decisions role's) answers yes or
 *   no per file, in calls of as many files as the model takes, at its threshold (or this source's);
 * - `llm`: a chat model (the Context metadata role's, or `llmModel`) reads the instructions and up to `llmBatch` names
 *   per call and answers include or not with a reason.
 */
const DECIDE_FIELDS = {
  by: z.enum(['none', 'model', 'llm']),
  /** The decision instructions, in the person's words ("only policies and handbooks; skip drafts"). */
  logic: z.string().max(4000),
  llmBatch: z.number().int().min(1).max(1000),
  /** A chat model for `llm` (default: the Context metadata role's). */
  llmModel: z.string().min(1).max(200).optional(),
  /** The probability a decision model's yes needs (default: the role's threshold). */
  threshold: z.number().min(0).max(1).optional(),
};
export const SourceDecide = z.object({
  ...DECIDE_FIELDS, by: DECIDE_FIELDS.by.default('none'), logic: DECIDE_FIELDS.logic.default(''), llmBatch: DECIDE_FIELDS.llmBatch.default(SOURCE_LLM_BATCH),
});
export type SourceDecide = z.infer<typeof SourceDecide>;
/** Some of the deciding settings, as a change sends them (no defaults: a field left out keeps what it was). */
export const SourceDecidePatch = z.object(DECIDE_FIELDS).partial();
export type SourceDecidePatch = z.infer<typeof SourceDecidePatch>;

// ─── Schedules, budgets, checks ───────────────────────────────────────────────

/** How often a periodic source syncs: hourly, daily, weekly, or every `minutes`. */
export const SourceSchedule = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('manual') }),
  z.object({ mode: z.literal('periodic'), every: z.enum(['hourly', 'daily', 'weekly', 'custom']), minutes: z.number().int().min(5).max(60 * 24 * 31).optional() }),
  /** On every change at the source (its change feed), with a periodic check as the fallback. */
  z.object({ mode: z.literal('live'), fallbackMinutes: z.number().int().min(5).max(60 * 24).default(15) }),
]);
export type SourceSchedule = z.infer<typeof SourceSchedule>;

/** The minutes between periodic syncs, or undefined for a schedule that isn't periodic. */
export function scheduleMinutes(schedule: SourceSchedule): number | undefined {
  if (schedule.mode === 'live') return schedule.fallbackMinutes;
  if (schedule.mode !== 'periodic') return undefined;
  switch (schedule.every) {
    case 'hourly': return 60;
    case 'daily': return 60 * 24;
    case 'weekly': return 60 * 24 * 7;
    case 'custom': return schedule.minutes ?? 60 * 24;
  }
}

/** A source's budget: at most `maxCost` per period (or in all). Reaching it pauses the source and asks its owner. */
export const SourceBudget = z.object({
  maxCost: Usd.min(0),
  period: z.enum(['day', 'week', 'month', 'total']).default('month'),
});
export type SourceBudget = z.infer<typeof SourceBudget>;

/**
 * The personal-data check run on each file's text before it is imported: `hold` keeps a file that looks like it holds
 * personal data out until a person lets it in (or excludes it); `flag` imports it and marks it; `off` doesn't look.
 */
export const PersonalDataCheck = z.enum(['hold', 'flag', 'off']);
export type PersonalDataCheck = z.infer<typeof PersonalDataCheck>;

// ─── The source ───────────────────────────────────────────────────────────────

/** What a source is doing. */
export const SOURCE_STATES = ['idle', 'listing', 'deciding', 'importing', 'paused', 'error'] as const;
export const SourceState = z.enum(SOURCE_STATES);
export type SourceState = z.infer<typeof SourceState>;

/** Why a source is paused: a person paused it, it reached its budget, or its connection needs signing in again. */
export const SourcePause = z.object({
  why: z.enum(['person', 'budget', 'connection', 'rollback']),
  by: ActorId,
  at: Timestamp,
  note: z.string().max(500).optional(),
});
export type SourcePause = z.infer<typeof SourcePause>;

/**
 * Where a source's files come from, by kind: for a local folder the label the browser gave it (its folder name); for
 * cloud kinds the repository and ref, drive folder, site and library, or path.
 */
export const SourceLocation = z.record(z.string().min(1).max(60), z.string().max(4000));
export type SourceLocation = z.infer<typeof SourceLocation>;

/** A source (`contextSources`). */
export const ContextSourceRecord = z.object({
  id: ContextSourceId,
  name: z.string().min(1).max(120),
  /** The group everything it imports goes into. */
  group: ContextGroupId,
  /** Who owns what it imports, and who is asked when it reaches its budget. */
  owner: ActorId,
  kind: SourceKind,
  location: SourceLocation.default({}),
  /** A Vault entry with its sign-in (cloud kinds); never the secret itself. */
  connection: z.string().max(200).optional(),
  schedule: SourceSchedule.default({ mode: 'manual' }),
  rules: SourceRules,
  decide: SourceDecide,
  /** What its items start as (absent: the group's policy, else the hub's setting). */
  newStatus: NewContextStatus.optional(),
  budget: SourceBudget.optional(),
  personalData: PersonalDataCheck.default('hold'),
  state: SourceState.default('idle'),
  paused: SourcePause.optional(),
  /** The last error, in words. */
  error: z.string().max(2000).optional(),
  /** The number of the latest sync (its version); 0 before the first. */
  version: z.number().int().min(0).default(0),
  /** The sync running now. */
  syncing: SourceSyncId.optional(),
  lastSync: Timestamp.optional(),
  /** When the schedule syncs it next. */
  nextSync: Timestamp.optional(),
  /** A cloud kind's change token (delta link, cursor, commit). */
  cursor: z.string().max(4000).optional(),
  createdBy: ActorId,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ContextSourceRecord = z.infer<typeof ContextSourceRecord>;

// ─── The ledger ───────────────────────────────────────────────────────────────

/**
 * A file's decision: `pending` (not decided yet), `included`, `excluded`, or `ruled-out` (the file rules dropped it
 * before any model saw it; looked at again when the rules change).
 */
export const SOURCE_DECISIONS = ['pending', 'included', 'excluded', 'ruled-out'] as const;
export const SourceDecision = z.enum(SOURCE_DECISIONS);
export type SourceDecision = z.infer<typeof SourceDecision>;

/** Who or what decided: `user:<id>`, `model:<role>`, `llm:<model>`, or `rules`. */
export const DecidedBy = z.string().regex(/^(user:act_.+|model:[a-z_]+|llm:.+|rules)$/, 'user:<id>, model:<role>, llm:<model> or rules');
export type DecidedBy = z.infer<typeof DecidedBy>;

/** Whether a decision is a person's (final: no model ever changes it). */
export const byPerson = (by: string | undefined): boolean => by?.startsWith('user:') === true;
/** Whether a decision was a model's or an LLM's (re-evaluating asks again). */
export const byModel = (by: string | undefined): boolean => by?.startsWith('model:') === true || by?.startsWith('llm:') === true;

/** Where an included file's import is. */
export const SOURCE_IMPORTS = ['wanted', 'uploaded', 'importing', 'imported', 'held', 'failed'] as const;
export const SourceImport = z.enum(SOURCE_IMPORTS);
export type SourceImport = z.infer<typeof SourceImport>;

/** One earlier content of an imported file, kept for rollback. */
export const SourceFileVersion = z.object({ sync: z.number().int().min(1), content: ContentRef, at: Timestamp });
export type SourceFileVersion = z.infer<typeof SourceFileVersion>;

/** How many earlier contents of one file are kept for rollback. */
export const SOURCE_FILE_VERSIONS = 5;

/**
 * Who can see a file at its source: `anyone` (with the link), the whole `domain`s, or only the `people` and `groups`
 * named (email addresses or the service's ids). Kept on the ledger for sharing that follows the source.
 */
export const SourceSharing = z.object({
  audience: z.enum(['anyone', 'domain', 'restricted']),
  people: z.array(z.string().max(320)).max(500).default([]),
  groups: z.array(z.string().max(320)).max(500).default([]),
  domains: z.array(z.string().max(253)).max(50).default([]),
});
export type SourceSharing = z.infer<typeof SourceSharing>;

/** One file (or folder) a source has seen (`sourceFiles`, keyed by source and path). */
export const SourceFileRecord = z.object({
  source: ContextSourceId,
  /** From the source's top, with `/` between folders, never starting with one. */
  path: z.string().min(1).max(2000),
  /** A folder: deciding it decides everything under it. */
  dir: z.boolean().default(false),
  /** The service's own id (cloud kinds), so a rename keeps the row. */
  externalId: z.string().max(500).optional(),
  size: z.number().int().min(0).default(0),
  modified: Timestamp.optional(),
  hash: z.string().max(100).optional(),
  /** The sync that first saw it, and the one that last saw it. */
  found: z.number().int().min(0),
  seen: z.number().int().min(0),
  seenAt: Timestamp,
  /** When it went away at the source. */
  goneAt: Timestamp.optional(),
  decision: SourceDecision,
  decidedBy: DecidedBy.optional(),
  decidedAt: Timestamp.optional(),
  /** The sync that decided it (rollback resets the model decisions of later syncs). */
  decidedIn: z.number().int().min(0).optional(),
  /** Why, in words: the rule, the LLM's reason, the person's note. */
  reason: z.string().max(1000).optional(),
  /** A decision model's probability of yes. */
  probability: z.number().min(0).max(1).optional(),
  /** The model call that decided it. */
  call: z.string().max(100).optional(),
  import: SourceImport.optional(),
  /** The hub resource its bytes are kept as. */
  resource: ResourceUri.optional(),
  /** The content it was last imported from, and the sync that imported it. */
  content: ContentRef.optional(),
  importedIn: z.number().int().min(0).optional(),
  importedAt: Timestamp.optional(),
  /** Earlier contents, newest first (at most `SOURCE_FILE_VERSIONS`). */
  versions: z.array(SourceFileVersion).default([]),
  /** The context items made from it. */
  items: z.array(QualifiedName).default([]),
  /** What the personal-data check found, in words ("2 email addresses"). */
  personal: z.string().max(500).optional(),
  /** Who can see it at the source (a cloud kind's sharing), kept for sharing that follows the source. */
  sharing: SourceSharing.optional(),
  /** Why its import failed. */
  failure: z.string().max(1000).optional(),
});
export type SourceFileRecord = z.infer<typeof SourceFileRecord>;

/** A one-line audit note about a source (`sourceAudit`): kept after a removal, which deletes everything else. */
export const SOURCE_AUDIT_ACTIONS = [
  'created', 'changed', 'logic-changed', 'removed', 'sync-started', 'sync-finished', 'reevaluated', 'decided', 'removed-file', 'gone', 'paused', 'resumed', 'rolled-back', 'released',
] as const;
export const SourceAuditRecord = z.object({
  id: SourceAuditId,
  source: ContextSourceId,
  at: Timestamp,
  /** A person, or the hub for its own work. */
  by: ActorId,
  action: z.enum(SOURCE_AUDIT_ACTIONS),
  path: z.string().max(2000).optional(),
  /** The one line: what, who and why. */
  note: z.string().max(1000),
});
export type SourceAuditRecord = z.infer<typeof SourceAuditRecord>;

/** What one sync counted. */
export const SourceCounts = z.object({
  listed: z.number().int().min(0).default(0),
  ruledOut: z.number().int().min(0).default(0),
  decided: z.number().int().min(0).default(0),
  included: z.number().int().min(0).default(0),
  excluded: z.number().int().min(0).default(0),
  uploaded: z.number().int().min(0).default(0),
  imported: z.number().int().min(0).default(0),
  removed: z.number().int().min(0).default(0),
  held: z.number().int().min(0).default(0),
  failed: z.number().int().min(0).default(0),
  renamed: z.number().int().min(0).default(0),
  gone: z.number().int().min(0).default(0),
});
export type SourceCounts = z.infer<typeof SourceCounts>;

/** Every count at zero. */
export const NO_COUNTS: SourceCounts = SourceCounts.parse({});

/** What its work cost, by kind of work (the receipt). */
export const SourceCost = z.object({
  decide: Usd.default(0),
  llm: Usd.default(0),
  convert: Usd.default(0),
  calls: z.number().int().min(0).default(0),
});
export type SourceCost = z.infer<typeof SourceCost>;

/** A sync's cost as the columns the database adds up (`SourceSyncRecord.spent`, `askSpent` and `calls`). */
export function sourceCostColumns(cost: SourceCost): { spent: Usd; askSpent: Usd; calls: number } {
  return { spent: cost.decide + cost.llm + cost.convert, askSpent: cost.decide + cost.llm, calls: cost.calls };
}

/** A sync: one version of the source, and its receipt (`sourceSyncs`). */
export const SourceSyncRecord = z.object({
  id: SourceSyncId,
  source: ContextSourceId,
  /** Its version number (1, 2, …). */
  number: z.number().int().min(1),
  /** `sync` lists everything and reconciles; `reevaluate` asks again; `rollback` went back to an earlier version. */
  mode: z.enum(['sync', 'reevaluate', 'rollback']),
  by: ActorId,
  startedAt: Timestamp,
  finishedAt: Timestamp.optional(),
  status: z.enum(['running', 'done', 'failed', 'cancelled']),
  counts: SourceCounts,
  cost: SourceCost,
  /** What it spent in all (`cost`'s decide, llm and convert added up), kept with `cost` so a budget's period is summed by the database. */
  spent: Usd.optional(),
  /** What its deciding calls spent (`cost`'s decide and llm) and how many calls it made, for a cost per call summed the same way. */
  askSpent: Usd.optional(),
  calls: z.number().int().min(0).optional(),
  /**
   * What it spent on each UTC day (`2026-12-04` → USD), so a sync still running when a budget's period starts counts in
   * that period for what it spent after the start, not in the period it started in.
   */
  spentByDay: z.record(z.string().regex(/^\d{4}-\d{2}-\d{2}$/), Usd).optional(),
  /** Rollback: the version it went back to. */
  to: z.number().int().min(0).optional(),
  /** A zip sync: the archive it was uploaded as (a file a person includes later is read from it). */
  upload: ContentRef.optional(),
  /** Its receipt (`context-costs.ts`): what it cost by kind of work, as the Costs tab shows it. */
  receipt: z.string().regex(/^crc_.+$/).optional(),
  /** Listing is finished (the browser sent its last page, or the hub listed everything). */
  listed: z.boolean().default(false),
  error: z.string().max(2000).optional(),
});
export type SourceSyncRecord = z.infer<typeof SourceSyncRecord>;

// ─── Web API shapes ───────────────────────────────────────────────────────────

/** A source as the Sources tab shows it: its record, its ledger's counts, what the person may do, and the sync running. */
export const ContextSourceView = z.object({
  source: ContextSourceRecord,
  groupName: z.string(),
  /** How many ledger rows have each decision. */
  counts: z.record(SourceDecision, z.number().int().min(0)),
  /** Files held by the personal-data check, and failed imports. */
  held: z.number().int().min(0),
  failed: z.number().int().min(0),
  /** What it spent in its budget's period (or in all). */
  spent: Usd,
  /** The person may change it (manage on its group) and sync it (add). */
  canManage: z.boolean(),
  canSync: z.boolean(),
  sync: SourceSyncRecord.optional(),
});
export type ContextSourceView = z.infer<typeof ContextSourceView>;

/** The sources of a group (and its sub-groups, `sub`), or every source the person can see. */
export const ContextSourcesQuery = z.object({ group: ContextGroupId.optional(), sub: z.boolean().optional() });
export type ContextSourcesQuery = z.infer<typeof ContextSourcesQuery>;

/** Adding a source. */
export const ContextSourceAddArgs = z.object({
  name: z.string().trim().min(1).max(120),
  group: ContextGroupId,
  kind: SourceKind,
  location: SourceLocation.optional(),
  /** The owner's own sign-in for a kind that signs in (a `connections` row with its provider); never a token. */
  connection: z.string().min(1).max(200).optional(),
  schedule: SourceSchedule.optional(),
  rules: SourceRulesPatch.optional(),
  decide: SourceDecidePatch.optional(),
  newStatus: NewContextStatus.optional(),
  budget: SourceBudget.optional(),
  personalData: PersonalDataCheck.optional(),
});
export type ContextSourceAddArgs = z.infer<typeof ContextSourceAddArgs>;

/** Changing a source: a field set to `null` goes back to its default (a budget, a status, a model). */
export const ContextSourceUpdateArgs = z.object({
  id: ContextSourceId,
  name: z.string().trim().min(1).max(120).optional(),
  /** Another sign-in of the owner's (a reconnect); `null` takes it off. */
  connection: z.string().min(1).max(200).nullable().optional(),
  schedule: SourceSchedule.optional(),
  rules: SourceRulesPatch.optional(),
  decide: SourceDecidePatch.optional(),
  newStatus: NewContextStatus.nullable().optional(),
  budget: SourceBudget.nullable().optional(),
  personalData: PersonalDataCheck.optional(),
  location: SourceLocation.optional(),
});
export type ContextSourceUpdateArgs = z.infer<typeof ContextSourceUpdateArgs>;

/** What changing the rules did to the ledger. */
export const SourceRulesEffect = z.object({ ruledOut: z.number().int().min(0), back: z.number().int().min(0), removed: z.number().int().min(0) });
export type SourceRulesEffect = z.infer<typeof SourceRulesEffect>;

export const ContextSourceUpdated = z.object({ view: ContextSourceView, rules: SourceRulesEffect.optional() });
export type ContextSourceUpdated = z.infer<typeof ContextSourceUpdated>;

/** A file as the browser or the hub lists it: its path, size and time (and folders, and a hash when it has one). */
export const ListedFile = z.object({
  path: z.string().min(1).max(2000),
  dir: z.boolean().optional(),
  size: z.number().int().min(0).default(0),
  modified: Timestamp.optional(),
  hash: z.string().max(100).optional(),
  /**
   * The service's own id. In an incremental listing, a file marked `renamed` under a new path with the id of one the
   * source has is that file, renamed or moved. With no `hash` and no `modified` (a git tree's blob ids), a changed id
   * means changed bytes.
   */
  externalId: z.string().max(500).optional(),
  /**
   * An incremental listing's rename or move: this file is one the source already has, now at `path` (found at
   * `renamedFrom` when that is sent, else by `externalId`); it keeps its decision, content and items. Only a file marked
   * so is taken as moved: ids like git blob ids are shared by copies, so a new file with a known id may be a copy. A
   * drive's change feed marks every file it names (its ids name one file each); a git compare only its renames.
   */
  renamed: z.boolean().optional(),
  /** With `renamed`: the path the file had before, when the service says it. */
  renamedFrom: z.string().min(1).max(2000).optional(),
  /**
   * An incremental listing's removal: the file (by `path`, else by `externalId` when no file has that path) went away
   * at the source; a folder takes everything under it. Its other fields are ignored.
   */
  gone: z.boolean().optional(),
  /** Who can see it at the source (a cloud kind's sharing). */
  sharing: SourceSharing.optional(),
});
export type ListedFile = z.infer<typeof ListedFile>;

/** The most files one listing page carries. */
export const LISTING_PAGE_MAX = 1000;

/**
 * Start a sync: `dryRun` lists and applies the rules and says what would happen and what deciding would cost, changing
 * nothing; `sample` (with `dryRun`) also asks the decider about one batch, keeping none of its answers. A zip comes as
 * the content it was uploaded as. The browser sends a local folder's or the picked files' names after this, page by page.
 */
export const SourceSyncArgs = z.object({
  source: ContextSourceId,
  dryRun: z.boolean().optional(),
  sample: z.boolean().optional(),
  upload: ContentRef.optional(),
});
export type SourceSyncArgs = z.infer<typeof SourceSyncArgs>;

/** A page of names from the browser (`done` on the last page: files the ledger has but this sync didn't list are gone). */
export const SourceListPageArgs = z.object({
  source: ContextSourceId,
  sync: SourceSyncId,
  files: z.array(ListedFile).max(LISTING_PAGE_MAX),
  done: z.boolean().optional(),
});
export type SourceListPageArgs = z.infer<typeof SourceListPageArgs>;

/** What a page of names did: what is wanted already (included and new or changed), and the counts so far. */
export const SourceListPageResult = z.object({
  wanted: z.array(z.string()),
  counts: SourceCounts,
});
export type SourceListPageResult = z.infer<typeof SourceListPageResult>;

/** The files a sync still needs the browser to upload (included, new or changed, not uploaded yet). */
export const SourceWantedArgs = z.object({ source: ContextSourceId, sync: SourceSyncId.optional(), limit: z.number().int().min(1).max(1000).optional() });
export const SourceWanted = z.object({ sync: SourceSyncId.optional(), paths: z.array(z.string()), more: z.boolean() });
export type SourceWanted = z.infer<typeof SourceWanted>;

/** A file the browser uploaded: its path and the content it uploaded as (`uploaded` gave it). */
export const SourceFileReadyArgs = z.object({ source: ContextSourceId, sync: SourceSyncId, path: z.string().min(1).max(2000), content: ContentRef });
export type SourceFileReadyArgs = z.infer<typeof SourceFileReadyArgs>;

/** What a dry run found: counts, a few paths of each kind, and what deciding would take. */
export const SourcePreview = z.object({
  counts: SourceCounts,
  /** Up to a few paths per outcome. */
  samples: z.object({
    ruledOut: z.array(z.object({ path: z.string(), reason: z.string() })),
    toDecide: z.array(z.string()),
    included: z.array(z.string()),
    excluded: z.array(z.string()),
    gone: z.array(z.string()),
  }),
  /** Files waiting for a decision, the calls deciding them would take, and an estimate of the cost (absent when unknown). */
  toDecide: z.number().int().min(0),
  calls: z.number().int().min(0),
  estimate: Usd.optional(),
  /** How many files one decision call takes, and what one costs (about), so pages of a preview add up. */
  batch: z.number().int().min(1),
  costPerCall: Usd.optional(),
  /** `sample`: what the decider said about one batch (nothing kept). */
  sampled: z.array(z.object({ path: z.string(), include: z.boolean(), reason: z.string().optional(), probability: z.number().optional() })).optional(),
  /** Why deciding can't run (no model, no logic). */
  problem: z.string().optional(),
});
export type SourcePreview = z.infer<typeof SourcePreview>;

/**
 * A dry run of names the browser listed (a local folder, picked files), a page at a time: nothing is kept. Pages add up
 * (counts, `toDecide`); the calls and cost are `ceil(toDecide / batch)` calls at `costPerCall`.
 */
export const SourceListPreviewArgs = z.object({ source: ContextSourceId, files: z.array(ListedFile).max(LISTING_PAGE_MAX), sample: z.boolean().optional() });
export type SourceListPreviewArgs = z.infer<typeof SourceListPreviewArgs>;

/** What starting a sync answered: the sync (a real one) or a preview (a dry run). */
export const SourceSyncStarted = z.object({ sync: SourceSyncRecord.optional(), preview: SourcePreview.optional() });
export type SourceSyncStarted = z.infer<typeof SourceSyncStarted>;

/** The ledger, filtered: by decision, by who decided (`user`, `model`, `llm`, `rules`), by type, under a folder, by words. */
export const SourceFilesQuery = PageRequest.extend({
  source: ContextSourceId,
  decision: SourceDecision.optional(),
  by: z.enum(['user', 'model', 'llm', 'rules']).optional(),
  type: z.string().max(20).optional(),
  under: z.string().max(2000).optional(),
  import: SourceImport.optional(),
  text: z.string().max(200).optional(),
  gone: z.boolean().optional(),
});
export type SourceFilesQuery = z.infer<typeof SourceFilesQuery>;
export const SourceFilesPage = page(SourceFileRecord).extend({ total: z.number().int().min(0) });
export type SourceFilesPage = z.infer<typeof SourceFilesPage>;

/** A person's include or exclude (final): of files, or of folders and everything under them. */
export const SourceDecideArgs = z.object({
  source: ContextSourceId,
  paths: z.array(z.string().min(1).max(2000)).min(1).max(1000),
  decision: z.enum(['included', 'excluded']),
  reason: z.string().trim().max(500).optional(),
});
export type SourceDecideArgs = z.infer<typeof SourceDecideArgs>;
export const SourceDecideResult = z.object({ decided: z.number().int().min(0), removed: z.number().int().min(0), wanted: z.array(z.string()) });
export type SourceDecideResult = z.infer<typeof SourceDecideResult>;

/** Re-evaluate: `apply: false` previews (what would be asked, and the cost); `apply: true` asks. */
export const SourceReevaluateArgs = z.object({ source: ContextSourceId, apply: z.boolean().default(false), sample: z.boolean().optional() });
export type SourceReevaluateArgs = z.infer<typeof SourceReevaluateArgs>;
export const SourceReevaluateResult = z.object({
  /** Files that would be asked again: decided by a model or an LLM, and undecided ones. */
  modelDecided: z.number().int().min(0),
  pending: z.number().int().min(0),
  /** Decided by a person: never asked again. */
  personal: z.number().int().min(0),
  calls: z.number().int().min(0),
  estimate: Usd.optional(),
  /** `sample`: one batch's answers against what they are now, so the person sees what would flip. */
  flips: z.array(z.object({ path: z.string(), from: SourceDecision, to: SourceDecision, reason: z.string().optional() })).optional(),
  sync: SourceSyncRecord.optional(),
  problem: z.string().optional(),
});
export type SourceReevaluateResult = z.infer<typeof SourceReevaluateResult>;

/** Pause or resume one source, or every source of a group (and its sub-groups), or of the hub (admins). */
export const SourcePauseArgs = z.object({
  source: ContextSourceId.optional(),
  group: ContextGroupId.optional(),
  paused: z.boolean(),
  note: z.string().trim().max(500).optional(),
});
export type SourcePauseArgs = z.infer<typeof SourcePauseArgs>;
export const SourcePauseResult = z.object({ changed: z.array(ContextSourceId) });
export type SourcePauseResult = z.infer<typeof SourcePauseResult>;

/** Roll back to a version: `apply: false` previews. */
export const SourceRollbackArgs = z.object({ source: ContextSourceId, to: z.number().int().min(0), apply: z.boolean().default(false) });
export type SourceRollbackArgs = z.infer<typeof SourceRollbackArgs>;
export const SourceRollbackResult = z.object({
  /** Files imported after the version: their items are removed. */
  dropped: z.number().int().min(0),
  /** Files changed after it: their earlier content comes back. */
  restored: z.number().int().min(0),
  /** Model decisions made after it: undecided again. */
  undecided: z.number().int().min(0),
  /** Files removed after it: removal is absolute, so they can't come back. */
  lost: z.number().int().min(0),
  sync: SourceSyncRecord.optional(),
});
export type SourceRollbackResult = z.infer<typeof SourceRollbackResult>;

/** Let a file the personal-data check held in (`import`) or exclude it. */
export const SourceReleaseArgs = z.object({ source: ContextSourceId, path: z.string().min(1).max(2000), import: z.boolean() });
export type SourceReleaseArgs = z.infer<typeof SourceReleaseArgs>;

export const SourceSyncsQuery = PageRequest.extend({ source: ContextSourceId });
export const SourceSyncsPage = page(SourceSyncRecord);
export type SourceSyncsPage = z.infer<typeof SourceSyncsPage>;
export const SourceAuditQuery = PageRequest.extend({ source: ContextSourceId });
export const SourceAuditPage = page(SourceAuditRecord);
export type SourceAuditPage = z.infer<typeof SourceAuditPage>;

/** Remove a source: everything it imported is removed absolutely (its audit notes stay). */
export const ContextSourceRemoveArgs = z.object({ id: ContextSourceId });
export const ContextSourceRemoved = z.object({ removed: z.boolean(), files: z.number().int().min(0), items: z.number().int().min(0) });
export type ContextSourceRemoved = z.infer<typeof ContextSourceRemoved>;

/**
 * What changed on a source, as viewers of its group hear it live: its state and counts (`progress`), files decided
 * (`decided`, at most a page of them), files the browser should upload now (`wanted`, to the browser that runs the
 * sync), a sync that is due and needs the browser (`due`: a local folder's tab walks it again), and a removed source.
 */
export const SourceChange = z.discriminatedUnion('type', [
  z.object({ type: z.literal('progress'), state: SourceState, sync: SourceSyncId.optional(), counts: SourceCounts, cost: Usd, paused: SourcePause.optional() }),
  z.object({
    type: z.literal('decided'),
    files: z.array(z.object({ path: z.string(), decision: SourceDecision, by: z.string().optional(), reason: z.string().optional() })).max(LISTING_PAGE_MAX),
  }),
  z.object({ type: z.literal('wanted'), sync: SourceSyncId, paths: z.array(z.string()).max(LISTING_PAGE_MAX) }),
  z.object({ type: z.literal('imported'), files: z.array(z.object({ path: z.string(), import: SourceImport, items: z.number().int().min(0) })).max(LISTING_PAGE_MAX) }),
  z.object({ type: z.literal('due') }),
  z.object({ type: z.literal('changed') }),
  z.object({ type: z.literal('removed') }),
]);
export type SourceChange = z.infer<typeof SourceChange>;

// ─── Rules, applied here so the browser and the hub agree ─────────────────────

/** A path with `\` turned into `/`, no leading `./` or `/`, no empty or `.`/`..` parts; undefined when nothing is left or it climbs out. */
export function normalSourcePath(path: string): string | undefined {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return undefined;
    parts.push(part);
  }
  return parts.length === 0 ? undefined : parts.join('/');
}

/** A path's extension, lowercase with its dot (`.md`), or '' when it has none. */
export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

/** The family a path's extension belongs to, or undefined. */
export function fileFamilyOf(path: string): FileFamily | undefined {
  const ext = extensionOf(path);
  return FILE_FAMILY_NAMES.find((family) => FILE_FAMILIES[family].some((one: string) => one === ext));
}

/** A name pattern as a regular expression over a whole path: `**` any folders, `*` any name part, `?` one character, `{a,b}` either. */
export function globRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === '*') {
      if (glob.charAt(i + 1) === '*') {
        // `**/` matches no folders or any; a trailing `**` everything
        const slash = glob.charAt(i + 2) === '/';
        out += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end === -1) { out += '\\{'; continue; }
      out += `(?:${glob.slice(i + 1, end).split(',').map((part) => part.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('|')})`;
      i = end;
    } else {
      out += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`, 'i');
}

/** Whether a path matches a pattern: a pattern without `/` matches the file's name in any folder. */
export function globMatches(glob: string, path: string): boolean {
  const pattern = glob.replace(/^\.?\//, '');
  if (!pattern.includes('/')) return globRegExp(pattern).test(path.slice(path.lastIndexOf('/') + 1));
  return globRegExp(pattern).test(path);
}

/** Whether a path is a folder or under it (`docs` covers `docs`, `docs/a.md`, `docs/x/b.md`; never `docs2`). */
export function underDir(path: string, dir: string): boolean {
  const clean = normalSourcePath(dir);
  if (clean === undefined) return true;
  return path === clean || path.startsWith(`${clean}/`);
}

/** Whether any part of a path is hidden (its name starts with a dot). */
export function hiddenPath(path: string): boolean {
  return path.split('/').some((part) => part.startsWith('.'));
}

/**
 * Why the rules drop a file (or folder), in words, or undefined when they let it through. Folders are checked only
 * against the folder rules (a folder never has a type or size).
 */
export function ruledOutBy(file: Pick<ListedFile, 'path' | 'dir' | 'size'>, rules: SourceRules): string | undefined {
  const path = file.path;
  if (!rules.hidden && hiddenPath(path)) return 'hidden';
  const excludedDir = rules.dirsExclude.find((dir) => underDir(path, dir));
  if (excludedDir !== undefined) return `under excluded folder ${normalSourcePath(excludedDir) ?? excludedDir}`;
  if (rules.dirsInclude.length > 0) {
    // a folder above an included one stays, so the walk can reach it
    const inside = rules.dirsInclude.some((dir) => underDir(path, dir) || (file.dir === true && underDir(normalSourcePath(dir) ?? dir, path)));
    if (!inside) return 'outside the included folders';
  }
  if (file.dir === true) return undefined;
  const pattern = rules.exclude.find((glob) => globMatches(glob, path));
  if (pattern !== undefined) return `matches ${pattern}`;
  if (rules.include.length > 0 && !rules.include.some((glob) => globMatches(glob, path))) return 'matches no include pattern';
  const ext = extensionOf(path);
  const family = fileFamilyOf(path);
  const typed = rules.types.some((type) => (type.startsWith('.') ? type === ext : type === family));
  if (!typed) return ext === '' ? 'no file type' : `${ext} is not a chosen type`;
  if (file.size > rules.maxBytes) return `larger than ${String(Math.round(rules.maxBytes / 1024 / 1024))} MB`;
  return undefined;
}

/** The folders above a path, top first (`a/b/c.md` → `a`, `a/b`). */
export function parentDirs(path: string): string[] {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_part, i) => parts.slice(0, i + 1).join('/'));
}
