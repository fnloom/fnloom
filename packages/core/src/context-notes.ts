/**
 * People-only notes on context items (`ContextNotes`): the UX and audit side of a plan, kept apart from what context
 * is for (storing and finding information). A plan question's notes hold why it matters, its repercussions, each
 * option's pros and cons, pictures, files and before/after comparisons, a recommendation, whether it was parked, and the
 * knobs used on it (with what it was before, for undo). A staged item's notes hold its quotes and attachments, its
 * uniqueness check, the person's choice for it, and its last re-check.
 *
 * Notes live in their own table (`contextNotes`, keyed by item name), never on `ContextRecord`: search, the contextor,
 * exports, `hub/ctx_get` and the history snapshots read the record, so a field there would leak the first time a reader
 * forgot to strip it. Notes are never indexed and never in a record view; only the plan's own views and the plan
 * agent's tools read them (never chats or retrieval).
 */
import { z } from 'zod';
import { PlanEdge, PlanOption, PlanOptionId } from './context-plan.ts';
import { PlanKnob, StagedCheck } from './plan-research.ts';
import { ActorId, QualifiedName, RunId, Timestamp, Usd } from './primitives.ts';
import { Provenance } from './provenance.ts';
import { ResourceUri } from './resources.ts';

/** The most a stored note may weigh, as JSON (about 64 KB): notes are for people, not for storing documents. */
export const CONTEXT_NOTES_MAX_BYTES = 64_000;

/** A link a note may hold: a hub resource (`hub://…`) or a web page. */
export const NoteUri = z.union([ResourceUri, z.url().max(2000)]);
export type NoteUri = z.infer<typeof NoteUri>;

/** A picture, file or link on a note, with where it came from. */
export const NoteAttachment = z.object({
  kind: z.enum(['image', 'file', 'link']),
  uri: NoteUri,
  title: z.string().min(1).max(200),
  caption: z.string().max(1000).optional(),
  source: Provenance.optional(),
});
export type NoteAttachment = z.infer<typeof NoteAttachment>;

/** Two pictures to compare with a slider. */
export const NoteCompare = z.object({
  before: ResourceUri,
  after: ResourceUri,
  beforeLabel: z.string().min(1).max(100),
  afterLabel: z.string().min(1).max(100),
  caption: z.string().max(1000).optional(),
});
export type NoteCompare = z.infer<typeof NoteCompare>;

/** One option's notes: pros, cons, repercussions, attachments, and a comparison. */
export const OptionNotes = z.object({
  option: PlanOptionId,
  pros: z.array(z.string().min(1).max(500)).max(20).default([]),
  cons: z.array(z.string().min(1).max(500)).max(20).default([]),
  repercussions: z.array(z.string().min(1).max(500)).max(20).default([]),
  attachments: z.array(NoteAttachment).max(20).default([]),
  compare: NoteCompare.optional(),
});
export type OptionNotes = z.infer<typeof OptionNotes>;

/** A recommendation for a question: the options recommended and why (it never picks). */
export const QuestionRecommendation = z.object({
  options: z.array(PlanOptionId).max(10),
  reasons: z.array(z.string().min(1).max(1000)).min(1).max(10),
  model: z.string(),
  at: Timestamp,
});
export type QuestionRecommendation = z.infer<typeof QuestionRecommendation>;

/** A question put aside: not now, or the person doesn't know; it stays open but out of the "decide now" count. */
export const QuestionParked = z.object({
  kind: z.enum(['not_now', 'dont_know']),
  by: ActorId,
  at: Timestamp,
  note: z.string().max(1000).optional(),
});
export type QuestionParked = z.infer<typeof QuestionParked>;

/** A question's notes, the knobs aside. */
export const QuestionNotesBase = z.object({
  why: z.string().max(2000).optional(),
  repercussions: z.array(z.string().min(1).max(500)).max(20).default([]),
  options: z.array(OptionNotes).max(20).default([]),
  attachments: z.array(NoteAttachment).max(20).default([]),
  compares: z.array(NoteCompare).max(10).default([]),
  recommendation: QuestionRecommendation.optional(),
  parked: QuestionParked.optional(),
});
export type QuestionNotesBase = z.infer<typeof QuestionNotesBase>;

/**
 * A question that breaking one up put in its place: its name, whether it was in the plan already, and the places it was
 * put that it did not have before (the broken-up question's own: the options above it, and the first questions), so
 * undoing takes back just those.
 */
export const KnobPart = z.object({
  name: QualifiedName,
  existed: z.boolean(),
  edges: z.array(PlanEdge).max(50).default([]),
  root: z.boolean().default(false),
});
export type KnobPart = z.infer<typeof KnobPart>;

/** One use of a knob on a question, with the question as it was before (for undo), and what breaking it up added. */
export const KnobUse = z.object({
  knob: PlanKnob,
  by: ActorId,
  at: Timestamp,
  model: z.string().optional(),
  cost: Usd.min(0).default(0),
  before: z.object({ question: z.string(), options: z.array(PlanOption), notes: QuestionNotesBase.optional() }),
  /** Break it up: the questions that took its place. */
  parts: z.array(KnobPart).max(10).optional(),
});
export type KnobUse = z.infer<typeof KnobUse>;

/** The most knob uses a question keeps (the oldest fall off). */
export const KNOB_USES_MAX = 50;

/** A question's notes. */
export const QuestionNotes = QuestionNotesBase.extend({
  knobs: z.array(KnobUse).max(KNOB_USES_MAX).default([]),
});
export type QuestionNotes = z.infer<typeof QuestionNotes>;

/** What the person chose for a staged item that updates or conflicts with an existing one (`keep_old` by default). */
export const STAGED_CHOICES = ['keep_old', 'use_new', 'keep_both'] as const;
export const StagedChoice = z.enum(STAGED_CHOICES);
export type StagedChoice = z.infer<typeof StagedChoice>;

/** A staged item's notes: quotes, attachments, its uniqueness check, the person's choice, and its last re-check. */
export const StagedNotes = z.object({
  quotes: z.array(z.string().min(1).max(2000)).max(10).default([]),
  attachments: z.array(NoteAttachment).max(20).default([]),
  check: StagedCheck,
  choice: StagedChoice.optional(),
  recheck: z.object({ at: Timestamp, changed: z.boolean(), diff: z.string().max(10_000).optional() }).optional(),
});
export type StagedNotes = z.infer<typeof StagedNotes>;

/** An item's people-only notes: a plan question's, a staged item's, or both; size-capped. */
export const ContextNotes = z.object({
  v: z.literal(1),
  question: QuestionNotes.optional(),
  staged: StagedNotes.optional(),
  updatedAt: Timestamp,
  by: ActorId,
}).refine((notes) => JSON.stringify(notes).length <= CONTEXT_NOTES_MAX_BYTES, { message: `notes may hold at most ${CONTEXT_NOTES_MAX_BYTES} characters` });
export type ContextNotes = z.infer<typeof ContextNotes>;

/** The row of the `contextNotes` table: an item's notes, by item, with the plan they belong to. */
export const ContextNotesRecord = z.object({
  name: QualifiedName,
  plan: RunId.optional(),
  notes: ContextNotes,
  updatedAt: Timestamp,
});
export type ContextNotesRecord = z.infer<typeof ContextNotesRecord>;

// ─── Plans and their context ──────────────────────────────────────────────────

/**
 * What an item is to a plan: a `question` of it, a `staged` item it found, one it `added` on approval, an `existing`
 * item it relies on, one it `replaced`, a staged one it `discarded`, or its `summary` item.
 */
export const PLAN_LINK_ROLES = ['question', 'staged', 'added', 'existing', 'replaced', 'discarded', 'summary'] as const;
export const PlanLinkRole = z.enum(PLAN_LINK_ROLES);
export type PlanLinkRole = z.infer<typeof PlanLinkRole>;

/** The roles a search within a plan finds (`{ plan }`): every one but `replaced` and `discarded`. */
export const PLAN_SEARCH_ROLES = ['question', 'staged', 'added', 'existing', 'summary'] as const satisfies readonly PlanLinkRole[];

/** The row of the `planLinks` table: one item's role in one plan, who linked it and when. */
export const PlanLinkRecord = z.object({
  plan: RunId,
  item: QualifiedName,
  role: PlanLinkRole,
  at: Timestamp,
  by: ActorId,
});
export type PlanLinkRecord = z.infer<typeof PlanLinkRecord>;
