/**
 * Context cost attribution: what every model call and ledger line spent on context was for, so spend can be read by
 * context group, owner, source, file, item, person, model and kind of work.
 *
 * - **`ContextAttribution`** rides on a model call's site (`ModelSite` in the hub), and is kept on its `ModelCall` and
 *   on the `LedgerEntry` it settles into. Callers fill it in: they already hold the item, so its group and owner are
 *   read at call time.
 * - **Shares** (`AttributionShare`): a call that spans many items (one decide call asking 256 questions) splits its
 *   cost across them by weight (each question's characters). Each settled line writes one `ModelCallShare` row per
 *   share (one row with share 1 when it has none), so cost is read per item, group or source without parsing JSON.
 * - **Daily rollup** (`ContextSpendDay`): the same spend added up by day, group, owner, source, kind of work, model and
 *   person. Charts read it, and it outlives the pruning of raw model calls and shares.
 * - **Receipts** (`ContextReceipt`): one per import or sync, with what it saw and did and what it cost by kind of work.
 *
 * Rollups to parent groups are worked out when read, from the group tree as it is then, so moving a group never
 * rewrites history: a cost stays with the group its item was in when the money was spent.
 */
import { z } from 'zod';
import { ActorId, IDS, ModelCallId, QualifiedName, Timestamp, Usd } from './primitives.ts';

/**
 * The kinds of context work that cost money:
 * - `wording`: an item's question, when, asker and splits (the `metadata` role);
 * - `embed`: embeddings of items, their sections and questions;
 * - `dupe-check`: the duplicate and contradiction checks when an item changes;
 * - `sweep-check`, `sweep-write`: a group sweep's checks and its merged or split texts;
 * - `search-judge`: the search decision judging hits;
 * - `crawl`: a context crawl's link decisions;
 * - `pick`: suggestion and contextor picks;
 * - `source-decide`, `source-llm`: a source's file decisions, by the source file picker or by an LLM;
 * - `convert`: turning a file into text and sections (compute, and models that describe or read pictures);
 * - `trace`: the extra calls a context trace makes (its Explain reasons).
 */
export const CONTEXT_COST_OPS = [
  'wording', 'embed', 'dupe-check', 'sweep-check', 'sweep-write', 'search-judge', 'crawl', 'pick', 'source-decide', 'source-llm', 'convert', 'trace',
] as const;
export const ContextCostOp = z.enum(CONTEXT_COST_OPS);
export type ContextCostOp = z.infer<typeof ContextCostOp>;

/**
 * A context group's id as costs keep it (`ContextGroupId`'s length, without its pattern: a cost row keeps the id the
 * group had, and is read whatever it is now).
 */
export const ContextGroupRef = z.string().min(1).max(200);
export type ContextGroupRef = z.infer<typeof ContextGroupRef>;

/** A context source's id (a source is an outside file set imported as context into one group). */
export const ContextSourceRef = z.string().min(1).max(200);
export type ContextSourceRef = z.infer<typeof ContextSourceRef>;

/** A receipt's id: one import or sync. */
export const ContextReceiptId = IDS.contextReceipt;
export type ContextReceiptId = z.infer<typeof ContextReceiptId>;

/**
 * What a cost was for. `op` always; the rest when known: the context `group` and its `owner`, the `source` and the
 * file in it (`sourceFile`, its path), the `item`, the person who started the work (`actor`), and the import or
 * sync it belongs to (`receipt`).
 */
export const ContextAttribution = z.object({
  op: ContextCostOp,
  group: ContextGroupRef.optional(),
  owner: ActorId.optional(),
  source: ContextSourceRef.optional(),
  sourceFile: z.string().max(2000).optional(),
  item: QualifiedName.optional(),
  actor: ActorId.optional(),
  receipt: ContextReceiptId.optional(),
});
export type ContextAttribution = z.infer<typeof ContextAttribution>;

/**
 * One part of a call that spans many items: what it was for and its weight (the characters of its question). A
 * share's own fields win over the call's attribution. `question`: the decision question it answers, so a decider that
 * splits questions into several calls gives each call only its own shares.
 */
export const AttributionShare = z.object({
  item: QualifiedName.optional(),
  group: ContextGroupRef.optional(),
  owner: ActorId.optional(),
  source: ContextSourceRef.optional(),
  sourceFile: z.string().max(2000).optional(),
  question: z.string().optional(),
  weight: z.number().min(0),
});
export type AttributionShare = z.infer<typeof AttributionShare>;

/**
 * One settled line's part for one item (`modelCallShares`): every attributed line writes at least one. `id` is the
 * ledger line's id and the share's index. `call` is absent for compute lines (no model). Pruned with the model calls.
 * `group`, `owner` and `source` are '' when unknown, so they can be grouped and indexed.
 */
export const ModelCallShare = z.object({
  id: z.string().min(1),
  ledger: z.string().min(1),
  call: ModelCallId.optional(),
  at: Timestamp,
  op: ContextCostOp,
  group: z.string(),
  owner: z.string(),
  source: z.string(),
  sourceFile: z.string().optional(),
  item: z.string(),
  actor: z.string(),
  model: z.string(),
  receipt: z.string().optional(),
  /** Its part of the line, 0 to 1. */
  share: z.number().min(0).max(1),
  cost: Usd,
  tokens: z.number().min(0),
  computeMs: z.number().min(0).optional(),
});
export type ModelCallShare = z.infer<typeof ModelCallShare>;

/**
 * Context spend added up per day (`contextSpendDaily`), by group, owner, source, kind of work, model and person ('' for
 * none). `day` is the UTC date (`2026-12-04`).
 */
export const ContextSpendDay = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  group: z.string(),
  owner: z.string(),
  source: z.string(),
  op: ContextCostOp,
  model: z.string(),
  actor: z.string(),
  cost: Usd,
  tokens: z.number().min(0),
  calls: z.number().int().min(0),
  computeMs: z.number().min(0),
  updatedAt: Timestamp,
});
export type ContextSpendDay = z.infer<typeof ContextSpendDay>;

/** The UTC day of a time (`2026-12-04`). */
export function spendDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** What an import or sync did with files. */
export const ReceiptFiles = z.object({
  seen: z.number().int().min(0),
  decided: z.number().int().min(0),
  imported: z.number().int().min(0),
  removed: z.number().int().min(0),
});
export type ReceiptFiles = z.infer<typeof ReceiptFiles>;

/** The kinds of receipt: a group's file import, making context from a resource, a source's sync, a re-evaluation. */
export const CONTEXT_RECEIPT_KINDS = ['import', 'resource', 'sync', 'reevaluate'] as const;
export const ContextReceiptKind = z.enum(CONTEXT_RECEIPT_KINDS);
export type ContextReceiptKind = z.infer<typeof ContextReceiptKind>;

/** One import or sync (`contextReceipts`): what it saw and did, and what it cost by kind of work, added as calls settle. */
export const ContextReceipt = z.object({
  id: ContextReceiptId,
  kind: ContextReceiptKind,
  group: ContextGroupRef,
  source: ContextSourceRef.optional(),
  /** Who started it. */
  by: ActorId,
  status: z.enum(['running', 'done', 'failed']),
  startedAt: Timestamp,
  endedAt: Timestamp.optional(),
  files: ReceiptFiles,
  cost: Usd,
  calls: z.number().int().min(0),
  computeMs: z.number().min(0),
  byOp: z.record(z.string(), Usd),
  /** A line about it ("3 files from handbook.zip"). */
  note: z.string().max(500).optional(),
});
export type ContextReceipt = z.infer<typeof ContextReceipt>;

/** Split a line's cost into shares by weight; one whole share when there are none (or they weigh nothing). */
export function splitShares(shares: readonly AttributionShare[] | undefined): Array<{ readonly share: AttributionShare | undefined; readonly part: number }> {
  const list = shares ?? [];
  const total = list.reduce((sum, share) => sum + share.weight, 0);
  if (list.length === 0 || total <= 0) return [{ share: undefined, part: 1 }];
  return list.map((share) => ({ share, part: share.weight / total }));
}
