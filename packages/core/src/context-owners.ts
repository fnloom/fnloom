/**
 * Context owners, groups, proposals, history and the sweep.
 *
 * - **Owner** (`ContextRecord.owner`): a person or a group (an `ActorId`), as a vault entry is owned. A system's own
 *   item is owned by whoever installed the system, a memory by its author, resource context by whoever made it.
 * - **Groups** (`ContextGroupRecord`): a tree. Every item has one home group (`ContextRecord.group`); tags stay for
 *   labels that cut across groups. Each group has three rules (`view`, `add`, `manage`), each a `ShareRule` checked
 *   as the vault and the access module check theirs. A sub-group starts with its parent's rules and can only narrow
 *   who views it; whoever manages a parent manages its sub-groups. Admins manage everything; a group's owner always
 *   manages it.
 * - **Levels** (`ContextLevel`): `view` (see, search, load); `add` (add items, edit your own; an edit to someone
 *   else's item becomes a proposal); `manage` (merge, split, hide, remove, move, change owner, change rules, approve).
 * - **Proposals** (`ContextProposalRecord`): a pending partial copy of one or more items (only the changed fields).
 *   Whoever decides applies it whole, field by field, or edited first, as far as their own rights go. Merges, splits,
 *   links, moves and the sweep's findings are all proposals: nothing a model found applies by itself.
 * - **History** (`ContextChangeRecord`): an audit row for every change, the last `CONTEXT_VERSIONS_KEPT` of them with
 *   the item as it was after the change (a version), so a change can be reverted and a turn's changes undone.
 * - **The sweep** (`SweepOptions`): a pass over groups that compares items by meaning and proposes merges, splits,
 *   links, moves, rechecks and replacements, within what the person running it (or a group's managers) may see.
 *
 * The well-known groups (`WELL_KNOWN_GROUPS`) exist without a row until someone changes them: `systems/<system>` for a
 * system's own context, `people/<person>` for a person's memories, `shared` for everyone's, `documents` for context
 * made from resources and `plans` for plan questions. Their default rules are `defaultGroup`'s.
 */
import { z } from 'zod';
import { type Sharing, ShareRule } from './access.ts';
import { type ContextOrigin, DeclarableRelation, MemoryScope } from './context-graph.ts';
import { ContextStatus, NewContextStatus } from './context-questions.ts';
import { ContextDecl } from './manifest.ts';
import { ActorId, IDS, PageRequest, QualifiedName, RunId, Timestamp, Usd, page } from './primitives.ts';

// ─── Groups ───────────────────────────────────────────────────────────────────

/** A proposal's id. */
export const ContextProposalId = IDS.contextProposal;
export type ContextProposalId = z.infer<typeof ContextProposalId>;

/**
 * A group's id: a well-known path (`shared`, `people/<person>`, `systems/<system>`) or `grp_<random>` for one a person
 * made. Never shown alone: the tree shows each group's name.
 */
export const ContextGroupId = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9/_.:-]*$/, 'a group id: letters, digits, "/", "_", ".", ":" and "-"');
export type ContextGroupId = z.infer<typeof ContextGroupId>;

/** The top-level groups the hub keeps (each made the first time it is needed). */
export const WELL_KNOWN_GROUPS = { systems: 'systems', people: 'people', shared: 'shared', documents: 'documents', plans: 'plans' } as const;

/** A system's own group. */
export function systemGroupId(system: string): ContextGroupId {
  return `systems/${system}`;
}

/** A person's own group. */
export function personGroupId(person: ActorId): ContextGroupId {
  return `people/${person}`;
}

/** The person a `people/<person>` group belongs to, or undefined for any other group. */
export function personOfGroup(id: ContextGroupId): ActorId | undefined {
  if (!id.startsWith('people/')) return undefined;
  const rest = id.slice('people/'.length);
  const parsed = ActorId.safeParse(rest);
  return parsed.success ? parsed.data : undefined;
}

/** What placing an item reads: its system, origin, and the owner and group it has (if any). */
export interface PlacedItem {
  /** Its name: a plan's question (`hub/plan.q-…`) is told from the hub's own declared items by it. */
  readonly name?: string;
  readonly system: string;
  readonly origin?: ContextOrigin | undefined;
  readonly owner?: ActorId | undefined;
  readonly group?: ContextGroupId | undefined;
  readonly createdBy?: ActorId | undefined;
}

/**
 * Where an item lives and who owns it: what it has, else where an item like it starts (the store migration writes
 * these on old rows; a system's newly declared items read them here until it does). A system's own item lives in
 * `systems/<system>` (the hub's own guides in `systems/hub`); a person's or session memory in its author's group; an
 * everyone memory in `shared`; resource context in `documents`; a plan's question (`hub/plan.q-…`) in `plans`. The owner, when none is stored, is
 * the memory's author, else whoever made it, else `hub` (admins).
 */
export function contextPlacement(item: PlacedItem, hub: ActorId): { readonly group: ContextGroupId; readonly owner: ActorId } {
  const origin = item.origin;
  const owner = item.owner ?? (origin?.type === 'memory' ? origin.author : item.createdBy ?? hub);
  return { group: contextHomeGroup(item), owner };
}

/** An item's home group: its own, else where an item like it starts (`contextPlacement`). */
export function contextHomeGroup(item: Pick<PlacedItem, 'name' | 'system' | 'origin' | 'group'>): ContextGroupId {
  const origin = item.origin;
  if (item.group !== undefined) return item.group;
  if (origin?.type === 'memory') return origin.scope.to === 'everyone' ? WELL_KNOWN_GROUPS.shared : personGroupId(origin.author);
  if (origin?.type === 'resource') return WELL_KNOWN_GROUPS.documents;
  if (item.system === 'hub' && item.name?.startsWith('hub/plan.q-') === true) return WELL_KNOWN_GROUPS.plans;
  return systemGroupId(item.system);
}

/** The ids from a group up to the top, itself first (a missing parent ends it). */
export function groupLineage(id: ContextGroupId, groupOf: (id: ContextGroupId) => Pick<ContextGroupRecord, 'parent'> | undefined): ContextGroupId[] {
  const out: ContextGroupId[] = [];
  let at: ContextGroupId | undefined = id;
  while (at !== undefined && !out.includes(at) && out.length < 64) {
    out.push(at);
    at = groupOf(at)?.parent;
  }
  return out;
}

/** The access levels, lowest first: each includes the ones before it. */
export const CONTEXT_LEVELS = ['view', 'add', 'manage'] as const;
export const ContextLevel = z.enum(CONTEXT_LEVELS);
export type ContextLevel = z.infer<typeof ContextLevel>;

/** Whether `level` reaches `wanted` (manage reaches add and view; undefined reaches nothing). */
export function levelReaches(level: ContextLevel | undefined, wanted: ContextLevel): boolean {
  return level !== undefined && CONTEXT_LEVELS.indexOf(level) >= CONTEXT_LEVELS.indexOf(wanted);
}

/** A group's three rules. */
export const ContextGroupRules = z.object({ view: ShareRule, add: ShareRule, manage: ShareRule });
export type ContextGroupRules = z.infer<typeof ContextGroupRules>;

/** What the sweep compares: items of one owner, of one group, a person's own against shared ones, or across groups. */
export const SWEEP_COMPARISONS = ['same_owner', 'same_group', 'own_vs_shared', 'across_groups'] as const;
export const SweepComparison = z.enum(SWEEP_COMPARISONS);
export type SweepComparison = z.infer<typeof SweepComparison>;

/** What the sweep looks for. */
export const SWEEP_FINDINGS = ['duplicate', 'contradiction', 'split', 'related', 'misfiled', 'due'] as const;
export const SweepFinding = z.enum(SWEEP_FINDINGS);
export type SweepFinding = z.infer<typeof SweepFinding>;

/** The comparisons a sweep makes when its options don't say (across groups only when asked for). */
export const SWEEP_DEFAULT_COMPARISONS: readonly SweepComparison[] = ['same_owner', 'same_group', 'own_vs_shared'];

/**
 * A sweep's options: which comparisons, which findings, and which items it starts from (`since`: those changed since
 * the group's last sweep, or in the last `days` days, or all of them). `nearest` is how many neighbours each item is
 * compared with; `max` caps the items one pass starts from.
 */
export const SweepOptions = z.object({
  compare: z.array(SweepComparison).min(1).optional(),
  findings: z.array(SweepFinding).min(1).optional(),
  since: z.union([z.literal('last'), z.literal('all'), z.object({ days: z.number().int().min(1).max(3650) })]).optional(),
  nearest: z.number().int().min(1).max(20).optional(),
  max: z.number().int().min(1).max(500).optional(),
});
export type SweepOptions = z.infer<typeof SweepOptions>;

/** What one sweep found and proposed, and what it cost. */
export const SweepSummary = z.object({
  at: Timestamp,
  by: ActorId,
  groups: z.array(ContextGroupId),
  /** The items it started from. */
  items: z.number().int().min(0),
  /** The pairs it asked the decision model about. */
  compared: z.number().int().min(0),
  /** The proposals it made, by kind. */
  proposed: z.record(z.string(), z.number().int().min(0)),
  proposals: z.array(ContextProposalId),
  cost: Usd,
  /** Why it stopped early or could not run (no decision model, no embedder). */
  problem: z.string().optional(),
});
export type SweepSummary = z.infer<typeof SweepSummary>;

/** A group's sweep schedule: every `every` days (absent: only by hand), its options, and the last one's summary. */
export const ContextGroupSweep = z.object({
  every: z.number().int().min(1).max(365).optional(),
  options: SweepOptions,
  lastAt: Timestamp.optional(),
  last: SweepSummary.optional(),
});
export type ContextGroupSweep = z.infer<typeof ContextGroupSweep>;

/** A group (`contextGroups`). */
export const ContextGroupRecord = z.object({
  id: ContextGroupId,
  name: z.string().min(1).max(120),
  parent: ContextGroupId.optional(),
  about: z.string().max(1000).optional(),
  /** A person or a group (its members); always manages the group. */
  owner: ActorId,
  view: ShareRule,
  add: ShareRule,
  manage: ShareRule,
  /** What items added here start as; absent: the hub's setting for new context (memory is always active at once). */
  newStatus: NewContextStatus.optional(),
  sweep: ContextGroupSweep.optional(),
  /**
   * Turned off by a manager: the group and everything in it (and in its sub-groups) is kept, but never offered,
   * injected, searched or shown to chats (`ContextRecord.groupOff`), until it is turned back on.
   */
  off: z.boolean().optional(),
  createdBy: ActorId,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ContextGroupRecord = z.infer<typeof ContextGroupRecord>;

/**
 * One step of the group tree as the database keeps it (`contextGroupTree`), so who views or manages a group is a query,
 * never the whole tree read into the hub: a group and each group above it, itself at depth 0, up to the top or to a
 * missing parent (as `groupLineage` walks). Well-known groups without a row are in it as ancestors (and themselves) with
 * their default rules. `open` says whether the ancestor's `view` rule lets everyone in, so a visibility query reads only
 * the steps that can keep someone out. Kept by the store on every write of `contextGroups` (`store/context-tree.ts`).
 */
export const ContextGroupLink = z.object({ group: ContextGroupId, ancestor: ContextGroupId, depth: z.number().int().min(0), open: z.boolean() });
export type ContextGroupLink = z.infer<typeof ContextGroupLink>;

/** The rules a grant row is for: `view` and `manage` (`add` never decides visibility). */
export const ContextGrantRule = z.enum(['view', 'manage']);
export type ContextGrantRule = z.infer<typeof ContextGrantRule>;

/** Who a grant lets in: a person, a group of people (its members), or everyone. */
export const GRANT_EVERYONE = '*';

/**
 * Who one rule of one group lets in (`contextGroupGrants`), one row per person or group named, as `ruleLetsIn` reads the
 * rule: everyone (`*`) for a public rule, else the group's owner and, when shared, each one in `with`.
 */
export const ContextGroupGrant = z.object({ group: ContextGroupId, rule: ContextGrantRule, who: z.string().min(1).max(200) });
export type ContextGroupGrant = z.infer<typeof ContextGroupGrant>;

/** Who a rule lets in, as grant rows' `who` (`ContextGroupGrant`). */
export function grantsOf(rule: ShareRule, owner: ActorId): string[] {
  if (rule.visibility === 'public') return [GRANT_EVERYONE];
  return [...new Set([owner, ...(rule.visibility === 'shared' ? rule.with : [])])];
}

const PUBLIC: ShareRule = { visibility: 'public', with: [] };
const ONLY_OWNER: ShareRule = { visibility: 'private', with: [] };

/**
 * A well-known group as it is before anyone changed it, or undefined for an id that is not well known (`hub` owns
 * the top-level ones, so only admins manage them):
 * - `systems`, `systems/<system>`: everyone views (a system's own visibility still applies), nobody adds.
 * - `people`: everyone views the folder; `people/<person>`: only that person views, adds and manages.
 * - `shared`, `documents`, `plans`: everyone views and adds; admins manage.
 */
export function defaultGroup(id: ContextGroupId, hub: ActorId, at = 0): ContextGroupRecord | undefined {
  const base = { createdBy: hub, createdAt: at, updatedAt: at };
  const person = personOfGroup(id);
  if (person !== undefined) return { id, name: person, parent: WELL_KNOWN_GROUPS.people, owner: person, view: ONLY_OWNER, add: ONLY_OWNER, manage: ONLY_OWNER, ...base };
  if (id.startsWith('systems/')) return { id, name: id.slice('systems/'.length), parent: WELL_KNOWN_GROUPS.systems, owner: hub, view: PUBLIC, add: ONLY_OWNER, manage: ONLY_OWNER, ...base };
  switch (id) {
    case WELL_KNOWN_GROUPS.systems: return { id, name: 'Systems', about: 'What each system declares.', owner: hub, view: PUBLIC, add: ONLY_OWNER, manage: ONLY_OWNER, ...base };
    case WELL_KNOWN_GROUPS.people: return { id, name: 'People', about: 'Each person\'s own memories.', owner: hub, view: PUBLIC, add: ONLY_OWNER, manage: ONLY_OWNER, ...base };
    case WELL_KNOWN_GROUPS.shared: return { id, name: 'Shared', about: 'What everyone keeps together.', owner: hub, view: PUBLIC, add: PUBLIC, manage: ONLY_OWNER, ...base };
    case WELL_KNOWN_GROUPS.documents: return { id, name: 'Documents', about: 'Context made from files and pages.', owner: hub, view: PUBLIC, add: PUBLIC, manage: ONLY_OWNER, ...base };
    case WELL_KNOWN_GROUPS.plans: return { id, name: 'Plans', about: 'Questions plans asked.', owner: hub, view: PUBLIC, add: PUBLIC, manage: ONLY_OWNER, ...base };
    default: return undefined;
  }
}

/** Who asks about levels: the person, whether they are an admin, and the people groups they are in. */
export interface LevelAsker {
  readonly actor: ActorId;
  readonly admin: boolean;
  readonly groups: ReadonlySet<ActorId>;
}

/**
 * Whether a rule lets a person in, the group's owner counting as named: a person owner is let in by any rule; a
 * group owner lets its members in.
 */
export function ruleLetsIn(rule: ShareRule, owner: ActorId, asker: Pick<LevelAsker, 'actor' | 'groups'>): boolean {
  const sharing: Sharing = { owner, ...rule };
  if (sharing.visibility === 'public' || owner === asker.actor || asker.groups.has(owner)) return true;
  return sharing.visibility === 'shared' && sharing.with.some((who) => who === asker.actor || asker.groups.has(who));
}

/**
 * Each group's level for one person, worked out once from the rows (and the well-known defaults for ids with none):
 * - manage: an admin; the owner (or a member of an owning group); the `manage` rule; or managing the parent.
 * - view: managing it, or the `view` rule and viewing the parent (a sub-group only narrows who views it).
 * - add: managing it, or the `add` rule and viewing it.
 * Undefined: nothing. A missing parent counts as viewed (its row was removed; the group stands on its own rules).
 */
export function contextLevels(rows: ReadonlyMap<ContextGroupId, ContextGroupRecord>, asker: LevelAsker, hub: ActorId): (id: ContextGroupId) => ContextLevel | undefined {
  const memo = new Map<ContextGroupId, ContextLevel | 'none'>();
  const groupOf = (id: ContextGroupId): ContextGroupRecord | undefined => rows.get(id) ?? defaultGroup(id, hub);
  const manages = (id: ContextGroupId, depth: number): boolean => {
    if (asker.admin) return true;
    const group = groupOf(id);
    if (group === undefined || depth > 32) return false;
    if (group.owner === asker.actor || asker.groups.has(group.owner) || ruleLetsIn(group.manage, group.owner, asker)) return true;
    return group.parent !== undefined && manages(group.parent, depth + 1);
  };
  const views = (id: ContextGroupId, depth: number): boolean => {
    const group = groupOf(id);
    if (group === undefined || depth > 32) return false;
    if (manages(id, 0)) return true;
    if (!ruleLetsIn(group.view, group.owner, asker)) return false;
    return group.parent === undefined || groupOf(group.parent) === undefined || views(group.parent, depth + 1);
  };
  return (id) => {
    const known = memo.get(id);
    if (known !== undefined) return known === 'none' ? undefined : known;
    const group = groupOf(id);
    let level: ContextLevel | undefined;
    if (group !== undefined) {
      if (manages(id, 0)) level = 'manage';
      else if (views(id, 0)) level = ruleLetsIn(group.add, group.owner, asker) ? 'add' : 'view';
    }
    memo.set(id, level ?? 'none');
    return level;
  };
}

/** A group as the tree shows it to one person: their level, its items, and its rules when they manage it. */
export const ContextGroupView = z.object({
  id: ContextGroupId,
  name: z.string(),
  parent: ContextGroupId.optional(),
  about: z.string().optional(),
  owner: ActorId,
  level: ContextLevel,
  /** The names from the top down to this group (`Shared › Family`). */
  path: z.array(z.string()),
  /** Items whose home is this group (not its sub-groups). */
  items: z.number().int().min(0),
  /** Open proposals this person may decide here. */
  proposals: z.number().int().min(0),
  rules: ContextGroupRules.optional(),
  newStatus: NewContextStatus.optional(),
  sweep: ContextGroupSweep.optional(),
  /** Whether it is one of the hub's own (`WELL_KNOWN_GROUPS`, a person's or a system's group): it can't be removed. */
  wellKnown: z.boolean(),
  /** Turned off: kept, but nothing in it reaches a chat, an agent or a search. */
  off: z.boolean().optional(),
  /** The name of a group above it that is turned off (so this one is off too), when one is. */
  offAbove: z.string().optional(),
  /**
   * A system's group (`systems/<system>`) whose system is removed or no longer installed: offered to admins for
   * clean-up (`deleteContextGroup` on the Context page), which removes it with everything in it.
   */
  orphaned: z.boolean().optional(),
});
export type ContextGroupView = z.infer<typeof ContextGroupView>;

/** `hub/ctx_groups`: the groups this person can see, as a tree (parents first). */
export const ContextGroupsQuery = z.object({});
export type ContextGroupsQuery = z.infer<typeof ContextGroupsQuery>;
export const ContextGroupTree = z.object({ groups: z.array(ContextGroupView) });
export type ContextGroupTree = z.infer<typeof ContextGroupTree>;

/**
 * `hub/ctx_group_add`: a new group under one this person manages, its rules starting as the parent's; or, with no
 * `parent`, a new top-level group (admins only, like the hub's own top-level groups), its rules starting as only its owner's.
 */
export const ContextGroupAddArgs = z.object({
  name: z.string().min(1).max(120),
  /** The group it goes under; left out, a top-level group (admins only). */
  parent: ContextGroupId.optional(),
  about: z.string().max(1000).optional(),
  /** Who views it (only narrower than the parent's view takes effect). */
  view: ShareRule.optional(),
  add: ShareRule.optional(),
  manage: ShareRule.optional(),
});
export type ContextGroupAddArgs = z.infer<typeof ContextGroupAddArgs>;

/** A sweep schedule as it is set: `every` days (null: only by hand) and the options. */
export const ContextSweepSet = z.object({ every: z.number().int().min(1).max(365).nullable().optional(), options: SweepOptions.optional() });
export type ContextSweepSet = z.infer<typeof ContextSweepSet>;

/** `hub/ctx_group_update`: rename, move, describe, set rules, the new-item policy or the sweep (null clears it). */
export const ContextGroupUpdateArgs = z.object({
  id: ContextGroupId,
  name: z.string().min(1).max(120).optional(),
  about: z.string().max(1000).optional(),
  parent: ContextGroupId.optional(),
  owner: ActorId.optional(),
  view: ShareRule.optional(),
  add: ShareRule.optional(),
  manage: ShareRule.optional(),
  newStatus: NewContextStatus.nullable().optional(),
  sweep: ContextSweepSet.nullable().optional(),
});
export type ContextGroupUpdateArgs = z.infer<typeof ContextGroupUpdateArgs>;

/** `hub/ctx_group_remove`: remove an empty group, or move its items and sub-groups to `moveTo` first. */
export const ContextGroupRemoveArgs = z.object({ id: ContextGroupId, moveTo: ContextGroupId.optional() });
export type ContextGroupRemoveArgs = z.infer<typeof ContextGroupRemoveArgs>;

/** Turn a group off (kept, but never offered, injected or searched) or back on. Its managers may. */
export const ContextGroupSwitchArgs = z.object({ id: ContextGroupId, on: z.boolean() });
export type ContextGroupSwitchArgs = z.infer<typeof ContextGroupSwitchArgs>;

/**
 * Remove a group completely (admins only): its items with their sections, links, history and index entries, its
 * sub-groups and everything in them, and its context sources with what they imported. `dryRun`: only count what would
 * go, changing nothing (the confirmation says it). The hub's own groups can't be, except the group of a system that is
 * removed or no longer installed.
 */
export const ContextGroupDeleteArgs = z.object({ id: ContextGroupId, dryRun: z.boolean().optional() });
export type ContextGroupDeleteArgs = z.infer<typeof ContextGroupDeleteArgs>;

/** What removing a group completely takes away (or would, on a dry run). */
export const ContextGroupDeleted = z.object({
  removed: z.boolean(),
  /** The group and its sub-groups. */
  groups: z.number().int().min(0),
  items: z.number().int().min(0),
  sources: z.number().int().min(0),
  /** Stored files (a source's imports, a document's resource) removed with their sections. */
  resources: z.number().int().min(0),
});
export type ContextGroupDeleted = z.infer<typeof ContextGroupDeleted>;

// ─── Proposals ────────────────────────────────────────────────────────────────

/**
 * What a proposal is: `edit` (new words for an item), `merge` (one combined text; the other hidden), `split` (one item
 * as several), `link` (a related link), `move` (another group), `owner` (another owner), `contradiction` (two answers
 * that can't both be true: keep one), `supersede` (a person's newer fact replaces their older one), `recheck` (its
 * answer is due to be looked at again).
 */
export const CONTEXT_PROPOSAL_KINDS = ['edit', 'merge', 'split', 'link', 'move', 'owner', 'contradiction', 'supersede', 'recheck'] as const;
export const ContextProposalKind = z.enum(CONTEXT_PROPOSAL_KINDS);
export type ContextProposalKind = z.infer<typeof ContextProposalKind>;

/** Where a proposal stands. `partial`: accepted with some fields left out. */
export const CONTEXT_PROPOSAL_STATUSES = ['open', 'accepted', 'partial', 'rejected', 'expired'] as const;
export const ContextProposalStatus = z.enum(CONTEXT_PROPOSAL_STATUSES);
export type ContextProposalStatus = z.infer<typeof ContextProposalStatus>;

/** A related link a proposal adds. */
export const ContextPatchLink = z.object({ to: QualifiedName, relation: DeclarableRelation, weight: z.number().min(0).max(1) });
export type ContextPatchLink = z.infer<typeof ContextPatchLink>;

/**
 * The fields of an item a proposal changes: only those set change. `status` hides or brings back; `validUntil: null`
 * clears a due date (a recheck confirmed).
 */
export const ContextPatch = z.object({
  title: z.string().min(1).max(200).optional(),
  text: z.string().min(1).max(100_000).optional(),
  question: z.string().min(1).max(500).optional(),
  when: z.string().min(1).max(500).optional(),
  tags: z.array(z.string().min(1).max(60)).max(30).optional(),
  group: ContextGroupId.optional(),
  owner: ActorId.optional(),
  status: z.enum(['active', 'hidden']).optional(),
  link: ContextPatchLink.optional(),
  validUntil: Timestamp.nullable().optional(),
});
export type ContextPatch = z.infer<typeof ContextPatch>;

/** The fields a patch can hold, for applying some of them. */
export const CONTEXT_PATCH_FIELDS = ['title', 'text', 'question', 'when', 'tags', 'group', 'owner', 'status', 'link', 'validUntil'] as const satisfies ReadonlyArray<keyof ContextPatch>;
export const ContextPatchField = z.enum(CONTEXT_PATCH_FIELDS);
export type ContextPatchField = z.infer<typeof ContextPatchField>;

/** One item's part of a proposal: what it changes, and what those fields were when it was made. */
export const ContextProposalChange = z.object({ name: QualifiedName, patch: ContextPatch, before: ContextPatch });
export type ContextProposalChange = z.infer<typeof ContextProposalChange>;

/** A new item a split proposes. */
export const ContextProposalPart = z.object({
  title: z.string().min(1).max(200),
  text: z.string().min(1).max(100_000),
  question: z.string().min(1).max(500).optional(),
  when: z.string().min(1).max(500).optional(),
});
export type ContextProposalPart = z.infer<typeof ContextProposalPart>;

/** Why a model proposed it: the decision model's answers (0 to 1) and how close the items are. */
export const ContextEvidence = z.object({
  similarity: z.number().min(0).max(1).optional(),
  answers: z.record(z.string(), z.number().min(0).max(1)).optional(),
  model: z.string().optional(),
});
export type ContextEvidence = z.infer<typeof ContextEvidence>;

/**
 * A proposal (`contextProposals`): a pending partial copy of the items it touches. `group` is the group whose
 * managers decide it; `decider`, when set, is the one person who decides it besides them (the owner of the items, for a
 * proposal about their own). `merge` names the kept and the merged-away item, so accepting moves links too.
 */
export const ContextProposalRecord = z.object({
  id: ContextProposalId,
  kind: ContextProposalKind,
  status: ContextProposalStatus,
  group: ContextGroupId,
  decider: ActorId.optional(),
  /** Every item it touches, for the check that whoever sees it may see them all. */
  items: z.array(QualifiedName).min(1),
  changes: z.array(ContextProposalChange),
  parts: z.array(ContextProposalPart).optional(),
  merge: z.object({ keep: QualifiedName, drop: QualifiedName }).optional(),
  by: ActorId,
  run: RunId.optional(),
  /** Made by a sweep. */
  sweep: z.boolean().optional(),
  reason: z.string().max(2000),
  evidence: ContextEvidence.optional(),
  createdAt: Timestamp,
  expiresAt: Timestamp.optional(),
  decidedBy: ActorId.optional(),
  decidedAt: Timestamp.optional(),
  /** The decider's note. */
  note: z.string().max(500).optional(),
  /** What was applied, per item. */
  applied: z.array(z.object({ name: QualifiedName, fields: z.array(ContextPatchField) })).optional(),
  /** The items a split made. */
  created: z.array(QualifiedName).optional(),
});
export type ContextProposalRecord = z.infer<typeof ContextProposalRecord>;

/** An item as a proposal shows it now: enough to judge a change without opening it. */
export const ContextProposalItem = z.object({
  name: QualifiedName,
  title: z.string(),
  text: z.string().optional(),
  question: z.string().optional(),
  status: ContextStatus,
  owner: ActorId.optional(),
  group: ContextGroupId,
  groupPath: z.array(z.string()),
});
export type ContextProposalItem = z.infer<typeof ContextProposalItem>;

/** A proposal as this person sees it: with its items now, and whether they may decide it. */
export const ContextProposalView = ContextProposalRecord.extend({
  details: z.array(ContextProposalItem),
  mayDecide: z.boolean(),
  /** The fields this person may apply, per item (a field they lack the rights for is left out). */
  allowed: z.array(z.object({ name: QualifiedName, fields: z.array(ContextPatchField) })),
});
export type ContextProposalView = z.infer<typeof ContextProposalView>;

/** `hub/ctx_proposals`: proposals this person may see (theirs to decide, or theirs made), open ones by default. */
export const ContextProposalsQuery = PageRequest.extend({
  status: z.array(ContextProposalStatus).min(1).optional(),
  kinds: z.array(ContextProposalKind).min(1).optional(),
  group: ContextGroupId.optional(),
  /** Only proposals touching this item. */
  name: QualifiedName.optional(),
  /** Only those this person may decide. */
  mine: z.boolean().optional(),
});
export type ContextProposalsQuery = z.infer<typeof ContextProposalsQuery>;

export const ContextProposalsPage = page(ContextProposalView).extend({
  /** Open proposals this person may decide, by kind. */
  counts: z.record(z.string(), z.number().int().min(0)),
});
export type ContextProposalsPage = z.infer<typeof ContextProposalsPage>;

/**
 * `hub/ctx_decide`: accept or reject proposals. Accepting applies every field this person may apply, or only `only`
 * (per item), with `edits` replacing values first (one proposal at a time) and, for a split, only the `parts` chosen
 * (`partEdits` replacing them).
 */
export const ContextDecideArgs = z.object({
  ids: z.array(ContextProposalId).min(1).max(200),
  decision: z.enum(['accept', 'reject']),
  only: z.array(z.object({ name: QualifiedName, fields: z.array(ContextPatchField) })).optional(),
  edits: z.array(z.object({ name: QualifiedName, patch: ContextPatch })).optional(),
  parts: z.array(z.number().int().min(0)).optional(),
  partEdits: z.array(ContextProposalPart).optional(),
  note: z.string().min(1).max(500).optional(),
});
export type ContextDecideArgs = z.infer<typeof ContextDecideArgs>;

/** What deciding did, per proposal. */
export const ContextDecideResult = z.object({
  decided: z.array(z.object({
    id: ContextProposalId,
    status: ContextProposalStatus,
    applied: z.array(z.object({ name: QualifiedName, fields: z.array(ContextPatchField) })),
    skipped: z.array(z.object({ name: QualifiedName, field: ContextPatchField.optional(), reason: z.string() })),
    created: z.array(QualifiedName).optional(),
  })),
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
});
export type ContextDecideResult = z.infer<typeof ContextDecideResult>;

// ─── Edits, moves, owners ─────────────────────────────────────────────────────

/** `hub/ctx_edit`: change an item's words or tags; a proposal when this person may only propose. */
export const ContextEditArgs = z.object({
  name: QualifiedName,
  title: z.string().min(1).max(200).optional(),
  text: z.string().min(1).max(100_000).optional(),
  question: z.string().min(1).max(500).optional(),
  when: z.string().min(1).max(500).optional(),
  tags: z.array(z.string().min(1).max(60)).max(30).optional(),
  reason: z.string().min(1).max(500).optional(),
});
export type ContextEditArgs = z.infer<typeof ContextEditArgs>;

/** What a write did: applied at once, or made a proposal (its id) for someone to accept. */
export const ContextWriteResult = z.object({ name: QualifiedName, applied: z.boolean(), proposal: ContextProposalId.optional() });
export type ContextWriteResult = z.infer<typeof ContextWriteResult>;

/** What `hub/remember` did: the memory's name, and whether it waits for a manager to approve it (a model's memory outside its person's own groups). */
export const RememberResult = z.object({ name: QualifiedName, pending: z.boolean().optional() });
export type RememberResult = z.infer<typeof RememberResult>;

/** What `hub/forget` did: forgotten (hidden) now, or proposed to whoever decides (`proposal`). */
export const ForgetResult = z.object({ ok: z.boolean(), proposal: ContextProposalId.optional() });
export type ForgetResult = z.infer<typeof ForgetResult>;

/** `hub/ctx_move`: move up to 200 items into a group. */
export const ContextMoveArgs = z.object({ names: z.array(QualifiedName).min(1).max(200), group: ContextGroupId, reason: z.string().min(1).max(500).optional() });
export type ContextMoveArgs = z.infer<typeof ContextMoveArgs>;

/** `hub/ctx_owner_set`: hand up to 200 items to another person or group. */
export const ContextOwnerSetArgs = z.object({ names: z.array(QualifiedName).min(1).max(200), owner: ActorId, reason: z.string().min(1).max(500).optional() });
export type ContextOwnerSetArgs = z.infer<typeof ContextOwnerSetArgs>;

/** What a move or a change of owner did, per item. */
export const ContextBulkResult = z.object({
  changed: z.array(QualifiedName),
  proposed: z.array(z.object({ name: QualifiedName, proposal: ContextProposalId })),
  skipped: z.array(z.object({ name: QualifiedName, reason: z.string() })),
});
export type ContextBulkResult = z.infer<typeof ContextBulkResult>;

// ─── History ──────────────────────────────────────────────────────────────────

export const ContextChangeId = IDS.contextChange;
export type ContextChangeId = z.infer<typeof ContextChangeId>;

/** How many versions of an item the history keeps (older changes keep their audit row without the version). */
export const CONTEXT_VERSIONS_KEPT = 20;

/** What a change did. `baseline`: the item as it was before the first change the history saw. */
export const CONTEXT_CHANGE_ACTIONS = ['baseline', 'create', 'edit', 'status', 'move', 'owner', 'merge', 'split', 'link', 'revert', 'undo', 'import'] as const;
export const ContextChangeAction = z.enum(CONTEXT_CHANGE_ACTIONS);
export type ContextChangeAction = z.infer<typeof ContextChangeAction>;

/** An item as one version holds it. */
export const ContextSnapshot = z.object({
  decl: ContextDecl,
  status: ContextStatus,
  owner: ActorId.optional(),
  group: ContextGroupId.optional(),
  scope: MemoryScope.optional(),
  validUntil: Timestamp.optional(),
});
export type ContextSnapshot = z.infer<typeof ContextSnapshot>;

/** One change of one item (`contextChanges`), with the item after it while it is one of the last versions kept. */
export const ContextChangeRecord = z.object({
  id: ContextChangeId,
  name: QualifiedName,
  action: ContextChangeAction,
  by: ActorId,
  run: RunId.optional(),
  proposal: ContextProposalId.optional(),
  reason: z.string().max(2000).optional(),
  /** Counted from 1 per item. */
  number: z.number().int().min(1),
  snapshot: ContextSnapshot.optional(),
  /**
   * The item's home group when the change was made (kept when the version is dropped), so a group's changes are picked
   * by the database (Activity). Absent only for a change of an item that was gone before the column was filled.
   */
  group: ContextGroupId.optional(),
  at: Timestamp,
});
export type ContextChangeRecord = z.infer<typeof ContextChangeRecord>;

/** `hub/ctx_history`: an item's changes, newest first. */
export const ContextHistoryQuery = PageRequest.extend({ name: QualifiedName });
export type ContextHistoryQuery = z.infer<typeof ContextHistoryQuery>;
export const ContextHistoryPage = page(ContextChangeRecord);
export type ContextHistoryPage = z.infer<typeof ContextHistoryPage>;

/** `hub/ctx_revert`: put an item back as it was after one of its kept changes (a new change itself). */
export const ContextRevertArgs = z.object({ name: QualifiedName, change: ContextChangeId, reason: z.string().min(1).max(500).optional() });
export type ContextRevertArgs = z.infer<typeof ContextRevertArgs>;

// ─── The sweep ────────────────────────────────────────────────────────────────

/** `hub/ctx_sweep`: sweep groups now, with options (else each group's own, else the defaults). */
export const ContextSweepArgs = SweepOptions.extend({ groups: z.array(ContextGroupId).min(1).max(50) });
export type ContextSweepArgs = z.infer<typeof ContextSweepArgs>;

// ─── Export and import ────────────────────────────────────────────────────────

/** One context file: markdown with a YAML header (`ContextFileHeader`'s fields). */
export const ContextFile = z.object({ path: z.string().min(1).max(300), text: z.string().max(200_000) });
export type ContextFile = z.infer<typeof ContextFile>;

/** `hub/ctx_export`: a group's items (not its sub-groups') as a context folder. */
export const ContextExportArgs = z.object({ group: ContextGroupId });
export type ContextExportArgs = z.infer<typeof ContextExportArgs>;
export const ContextExportResult = z.object({ files: z.array(ContextFile) });
export type ContextExportResult = z.infer<typeof ContextExportResult>;

/** `hub/ctx_import`: context files into a group, as this person's items (the same file again updates its item). */
export const ContextImportArgs = z.object({ group: ContextGroupId, files: z.array(ContextFile).min(1).max(200) });
export type ContextImportArgs = z.infer<typeof ContextImportArgs>;
export const ContextImportResult = z.object({
  created: z.array(QualifiedName),
  updated: z.array(QualifiedName),
  proposed: z.array(z.object({ name: QualifiedName, proposal: ContextProposalId })),
  skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
});
export type ContextImportResult = z.infer<typeof ContextImportResult>;
