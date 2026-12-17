/**
 * Context as questions. Every context item is one question and its answer: its
 * `question` (the item worded as one question), `when` (the situations it is for, written for a model), when it was last
 * modified, and a status that says whether it is in use. A metadata model fills the question and the rest for hub
 * items, and splits an item that answers several questions into one item per question. A decision model checks new and
 * extracted items against their nearest neighbours: one that asks the same question as an older one marks the older as
 * a possible duplicate, and answers that disagree are flagged on both as a contradiction. Admins work through these in
 * the Context page's Review.
 *
 * **Statuses** (`ContextStatus`):
 * - `active`: in use, the default.
 * - `hidden`: switched off by a person (a forgotten memory, an item an admin hid, a duplicate merged away).
 * - `not_applicable`: a question a plan ruled out ("You chose Postgres for 'Which database?'"); a model sees it only
 *   when it has an answer, and only when asked for (`returnNotApplicable`).
 * - `pending_approval`: new context from a system or a resource, waiting for an admin (the "New context from systems
 *   and resources" setting); never searched or loaded until approved.
 * - `pending_removal`: its system dropped it in a new contract, or its resource section went away; it keeps working
 *   until an admin confirms the removal (which removes it) or rejects it (which restores it).
 * - `pending_plan`: an open question a plan made, with no answer yet; only the plan's own matching sees it.
 * - `staged`: context a plan's research found and cited (origin `plan`), written into its target group and waiting for
 *   the person to approve the plan's items; only the plan (its views, `{ plan }` search) and the uniqueness check of
 *   other staged items see it. Approving the plan makes it `active` (or `pending_approval` when the group's rules say a
 *   manager decides). Named `staged`, not `planning`: `pending_plan` already means an open plan question and the Plan
 *   model role is already "Planning", so the status names the item's own state (written, cited, waiting for a yes).
 *
 * This module holds the shapes and the rules every reader applies; the hub does the work.
 */
import { z } from 'zod';
import { ActorId, QualifiedName, Timestamp } from './primitives.ts';

// ─── Statuses ─────────────────────────────────────────────────────────────────

/** Every status a context item can have (see the module). */
export const CONTEXT_STATUSES = ['active', 'hidden', 'not_applicable', 'pending_approval', 'pending_removal', 'pending_plan', 'staged'] as const;
export const ContextStatus = z.enum(CONTEXT_STATUSES);
export type ContextStatus = z.infer<typeof ContextStatus>;

/**
 * The statuses a search may ask for: every one but `pending_plan`, which only a plan's own matching sees, and `staged`,
 * which only a search within its plan (`plan`) and the uniqueness check of staged items see.
 */
export const SEARCHABLE_STATUSES = ['active', 'hidden', 'not_applicable', 'pending_approval', 'pending_removal'] as const satisfies readonly ContextStatus[];
export const SearchableStatus = z.enum(SEARCHABLE_STATUSES);
export type SearchableStatus = z.infer<typeof SearchableStatus>;

/** What a normal search returns, and what a model's context is chosen from: items in use, including those waiting to be removed. */
export const LIVE_STATUSES = ['active', 'pending_removal'] as const satisfies readonly ContextStatus[];

/** The statuses that put an item in front of an admin in Review. */
export const REVIEW_STATUSES = ['pending_approval', 'pending_removal'] as const satisfies readonly ContextStatus[];

/** Whether a status is one a normal search returns and a model's context is chosen from (`LIVE_STATUSES`). */
export function liveStatus(status: ContextStatus): boolean {
  return status === 'active' || status === 'pending_removal';
}

/** Who asked the question an item answers: a person, a system (its own guides), or something worth researching. */
export const CONTEXT_ASKERS = ['person', 'system', 'research'] as const;
export const ContextAskedBy = z.enum(CONTEXT_ASKERS);
export type ContextAskedBy = z.infer<typeof ContextAskedBy>;

/** One change of an item's status: what it became, what it was, who changed it, why, and when. Newest last. */
export const ContextStatusChange = z.object({
  status: ContextStatus,
  from: ContextStatus.optional(),
  by: ActorId,
  reason: z.string().optional(),
  at: Timestamp,
});
export type ContextStatusChange = z.infer<typeof ContextStatusChange>;

/** The most status changes an item keeps; older ones fall off the front. */
export const STATUS_HISTORY_MAX = 50;

// ─── Flags, metadata, splits ──────────────────────────────────────────────────

/**
 * A flag one item carries about another (`duplicate`, `contradiction`): the other item, how close their questions are
 * (cosine similarity of their `embedding`, 0 to 1, when both have one), the decision model's reason, and when.
 */
export const ContextFlag = z.object({
  of: QualifiedName,
  similarity: z.number().min(0).max(1).optional(),
  reason: z.string(),
  at: Timestamp,
});
export type ContextFlag = z.infer<typeof ContextFlag>;

/** The fields the metadata model fills (`ContextMetadata.fields` lists which it filled). */
export const METADATA_FIELDS = ['question', 'when', 'askedBy', 'validUntil'] as const;
export const MetadataField = z.enum(METADATA_FIELDS);
export type MetadataField = z.infer<typeof MetadataField>;

/**
 * Which model filled an item's metadata, when, the hash of the content it read (`contentHash`, so a change to the
 * content fills it again), and the fields it filled.
 */
export const ContextMetadata = z.object({
  model: z.string(),
  at: Timestamp,
  contentHash: z.string(),
  fields: z.array(MetadataField),
});
export type ContextMetadata = z.infer<typeof ContextMetadata>;

/**
 * How an item that answered several questions was split: `into` on the original (the items made from it, one per
 * question), `from` on each item made from it.
 */
export const ContextSplit = z.object({
  from: QualifiedName.optional(),
  into: z.array(QualifiedName).optional(),
});
export type ContextSplit = z.infer<typeof ContextSplit>;

// ─── The admin's setting for new context ──────────────────────────────────────

/** The hub option holding what new context from systems and resources starts as. */
export const NEW_CONTEXT_STATUS_OPTION = 'newContextStatus';

/**
 * What new context from systems and resources starts as: `active` (in use at once, as before), `pending_approval` (an
 * admin approves each in Review), or `hidden` (off until an admin shows it). Memory is always active at once.
 */
export const NEW_CONTEXT_STATUSES = ['active', 'pending_approval', 'hidden'] as const satisfies readonly ContextStatus[];
export const NewContextStatus = z.enum(NEW_CONTEXT_STATUSES);
export type NewContextStatus = z.infer<typeof NewContextStatus>;
export const NEW_CONTEXT_STATUS_DEFAULT: NewContextStatus = 'active';

/** The setting with who set it and when (absent: the default). */
export const NewContextStatusView = z.object({ value: NewContextStatus, setBy: ActorId.optional(), updatedAt: Timestamp.optional() });
export type NewContextStatusView = z.infer<typeof NewContextStatusView>;

// ─── Search ───────────────────────────────────────────────────────────────────

/**
 * What semantic search compares the query with: each item's `embedding` (its question's, or its content's when it has
 * no question; the default), or its `contentEmbedding` (always its content's).
 */
export const SEMANTIC_OVER = ['question', 'content'] as const;
export const SemanticOver = z.enum(SEMANTIC_OVER);
export type SemanticOver = z.infer<typeof SemanticOver>;

/** The status filters a search takes: which statuses (default active + pending removal), and not-applicable answers too. */
export const ContextStatusFilters = z.object({
  /** Only items with these statuses; `active` and `pending_removal` when absent. `pending_plan` and `staged` are never searched this way. */
  statuses: z.array(SearchableStatus).min(1).optional(),
  /** Also return `not_applicable` items (a question a plan ruled out), with the reason in `statusReason`. */
  returnNotApplicable: z.boolean().optional(),
  semanticOver: SemanticOver.optional(),
});
export type ContextStatusFilters = z.infer<typeof ContextStatusFilters>;

/** The statuses a search keeps: its `statuses` (else active + pending removal), plus not_applicable when asked for. */
export function searchStatuses(filters: Pick<ContextStatusFilters, 'statuses' | 'returnNotApplicable'>): ReadonlySet<ContextStatus> {
  const out = new Set<ContextStatus>(filters.statuses ?? LIVE_STATUSES);
  if (filters.returnNotApplicable === true) out.add('not_applicable');
  return out;
}

// ─── Hub fns and endpoints (args and results) ──────────────────────────────────

/**
 * What `hub/ctx_status` does to each item: `approve` (pending approval → active), `hide` (→ hidden), `restore` (hidden,
 * not applicable or pending removal → active; for pending removal it rejects the removal), `confirm_removal` (pending
 * removal → the item is removed for good).
 */
export const CONTEXT_STATUS_ACTIONS = ['approve', 'hide', 'restore', 'confirm_removal'] as const;
export const ContextStatusAction = z.enum(CONTEXT_STATUS_ACTIONS);
export type ContextStatusAction = z.infer<typeof ContextStatusAction>;

/** `hub/ctx_status`: one action on up to 200 items, with the reason kept in each item's status history. */
export const ContextStatusArgs = z.object({
  names: z.array(QualifiedName).min(1).max(200),
  action: ContextStatusAction,
  /** Why, in a sentence a person reads later; kept as the item's `statusReason` and in its history. */
  reason: z.string().min(1).max(500).optional(),
});
export type ContextStatusArgs = z.infer<typeof ContextStatusArgs>;

/** What `hub/ctx_status` did: each item changed (to its new status, or `removed`), and each it left, with why. */
export const ContextStatusResult = z.object({
  changed: z.array(z.object({ name: QualifiedName, status: z.union([ContextStatus, z.literal('removed')]) })),
  skipped: z.array(z.object({ name: QualifiedName, reason: z.string() })),
});
export type ContextStatusResult = z.infer<typeof ContextStatusResult>;

/** What puts an item in Review: a possible duplicate, a contradiction, a new item to approve, or a removal to confirm. */
export const CONTEXT_REVIEW_KINDS = ['duplicate', 'contradiction', 'pending_approval', 'pending_removal'] as const;
export const ContextReviewKind = z.enum(CONTEXT_REVIEW_KINDS);
export type ContextReviewKind = z.infer<typeof ContextReviewKind>;

/** `hub/ctx_review`: the Review queue, of some kinds (all when absent), of some systems, a page at a time. */
export const ContextReviewQuery = z.object({
  kinds: z.array(ContextReviewKind).min(1).optional(),
  systems: z.array(z.string().min(1)).min(1).optional(),
  /** Only items whose home group is one of these (a group and those under it, on the Context page's Review tab). */
  groups: z.array(z.string().min(1)).min(1).max(2000).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  /** The `next` of the page before. */
  cursor: z.string().optional(),
});
export type ContextReviewQuery = z.infer<typeof ContextReviewQuery>;

/** An item as Review shows it: enough to judge it without opening it. */
export const ContextReviewItem = z.object({
  name: QualifiedName,
  system: z.string(),
  title: z.string(),
  question: z.string().optional(),
  status: ContextStatus,
  statusReason: z.string().optional(),
  lastModified: Timestamp,
  /** The start of its content (at most 300 characters). */
  excerpt: z.string().optional(),
});
export type ContextReviewItem = z.infer<typeof ContextReviewItem>;

/** One entry of Review: what it is about, the item, and for a duplicate or a contradiction the other item and the flag. */
export const ContextReviewEntry = z.object({
  kind: ContextReviewKind,
  item: ContextReviewItem,
  other: ContextReviewItem.optional(),
  flag: ContextFlag.optional(),
});
export type ContextReviewEntry = z.infer<typeof ContextReviewEntry>;

/** A page of Review, with how many entries of each kind there are in all (for the tab's counts). */
export const ContextReviewPage = z.object({
  items: z.array(ContextReviewEntry),
  next: z.string().optional(),
  counts: z.object({ duplicate: z.number().int().min(0), contradiction: z.number().int().min(0), pending_approval: z.number().int().min(0), pending_removal: z.number().int().min(0) }),
});
export type ContextReviewPage = z.infer<typeof ContextReviewPage>;

/** `hub/ctx_merge`: keep one item; the other's links and mentions move to it, and the other is hidden. */
export const ContextMergeArgs = z.object({
  keep: QualifiedName,
  drop: QualifiedName,
  reason: z.string().min(1).max(500).optional(),
});
export type ContextMergeArgs = z.infer<typeof ContextMergeArgs>;

/** What a merge did: the items, and how many links and mentions moved. */
export const ContextMergeResult = z.object({
  kept: QualifiedName,
  hidden: QualifiedName,
  links: z.number().int().min(0),
  mentions: z.number().int().min(0),
});
export type ContextMergeResult = z.infer<typeof ContextMergeResult>;

/** `hub/ctx_not_duplicate`: the two items are not duplicates; the flag is cleared and the pair never flagged again. */
export const ContextNotDuplicateArgs = z.object({ name: QualifiedName, of: QualifiedName });
export type ContextNotDuplicateArgs = z.infer<typeof ContextNotDuplicateArgs>;

/** `hub/ctx_reextract`: fill these items' metadata again now (and split them again when they answer several questions). */
export const ContextReextractArgs = z.object({ names: z.array(QualifiedName).min(1).max(20) });
export type ContextReextractArgs = z.infer<typeof ContextReextractArgs>;

/** What re-extraction did, per item: the fields filled and the items it was split into, or why it couldn't. */
export const ContextReextractResult = z.object({
  done: z.array(z.object({ name: QualifiedName, fields: z.array(MetadataField), split: z.array(QualifiedName).optional() })),
  failed: z.array(z.object({ name: QualifiedName, reason: z.string() })),
});
export type ContextReextractResult = z.infer<typeof ContextReextractResult>;

/** One item's metadata and status history, for its page (`contextMetadata`). */
export const ContextMetadataView = z.object({
  name: QualifiedName,
  question: z.string().optional(),
  when: z.string().optional(),
  askedBy: ContextAskedBy.optional(),
  validUntil: Timestamp.optional(),
  lastModified: Timestamp,
  status: ContextStatus,
  statusReason: z.string().optional(),
  statusHistory: z.array(ContextStatusChange),
  metadata: ContextMetadata.optional(),
  /** Whether its content changed since its metadata was filled (it is filled again in the background). */
  metadataStale: z.boolean(),
  duplicate: ContextFlag.optional(),
  contradiction: ContextFlag.optional(),
  notDuplicates: z.array(QualifiedName),
  split: ContextSplit.optional(),
});
export type ContextMetadataView = z.infer<typeof ContextMetadataView>;

/** The longest `answer` a search hit carries. */
export const HIT_ANSWER_MAX = 200;

/** The first line of a plan question's answer (`context-plan.ts` `answerContent`, kept in step with it). */
const PLAN_ANSWER_PREFIX = 'Picked: ';

/**
 * The short answer a search hit for an answered question shows inline, so a model gets the decision without loading the
 * whole item: the first line of its content, cut to `HIT_ANSWER_MAX`. A question a plan answered (`hub/ctx_answer`)
 * shows the option picked, with the person's own words after it when they wrote some ("Postgres — it needs JSON
 * columns"). Undefined for an item with no question, no content, or no answer yet (an open plan question's options are
 * not an answer), nor for a staged item (no one has approved it yet).
 */
export function hitAnswer(item: { readonly decl: { readonly question?: string | undefined; readonly content?: string | undefined }; readonly status?: ContextStatus }): string | undefined {
  const { question, content } = item.decl;
  if (question === undefined || content === undefined || item.status === 'pending_plan' || item.status === 'staged') return undefined;
  const lines = content.split('\n').map((part) => part.trim()).filter((part) => part !== '');
  const [first, second] = lines;
  if (first === undefined) return undefined;
  let line = first;
  if (first.startsWith(PLAN_ANSWER_PREFIX)) {
    const picked = first.slice(PLAN_ANSWER_PREFIX.length);
    // the person's words follow the picks, unless the options list comes straight after
    line = second !== undefined && second !== 'Options:' ? `${picked} — ${second}` : picked;
  }
  return line.length > HIT_ANSWER_MAX ? `${line.slice(0, HIT_ANSWER_MAX - 1)}…` : line;
}
