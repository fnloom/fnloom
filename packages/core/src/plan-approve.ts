/**
 * Approving a plan (`hub/ctx_plan_approve`): the person says, per staged item, what becomes of it, and the hub adds the
 * context, links it to the plan and writes the plan's own summary item, in one run that can be undone.
 *
 * - **Choices** (`PlanApproveChoice`): `add` (a new item goes into context), `keep_old` (an existing item it updates or
 *   conflicts with stays; the staged one is dropped), `use_new` (it is added and replaces the existing item), `keep_both`
 *   (it is added beside the existing item, the two linked as related), `discard` (dropped). Without a choice an item gets
 *   its default (`defaultApproveChoice`): new → add, updates or conflicts → keep old, duplicate → discard.
 * - **Shortcuts**: `all: 'new'` takes every new item, `all: 'all'` every staged item with its choice (or default).
 * - **Re-check**: an item staged longer ago than the plan agent's `recheckDays` has its sources read again and is checked
 *   against context again first; one whose source or class changed is not applied until the person confirms it
 *   (`confirm`).
 *
 * Its own module (not `plan-research.ts`) because it names the plan's staged states (`context-plan.ts`) and the plan
 * link roles (`context-notes.ts`), which both import `plan-research.ts`.
 */
import { z } from 'zod';
import { PlanStagedState } from './context-plan.ts';
import { PlanLinkRole } from './context-notes.ts';
import { StagedClass } from './plan-research.ts';
import { ActorId, QualifiedName, RunId, Timestamp } from './primitives.ts';

/** What becomes of one staged item when the plan is approved. */
export const PLAN_APPROVE_CHOICES = ['add', 'keep_old', 'use_new', 'keep_both', 'discard'] as const;
export const PlanApproveChoice = z.enum(PLAN_APPROVE_CHOICES);
export type PlanApproveChoice = z.infer<typeof PlanApproveChoice>;

/** The choice an item gets when none is given: new → add, updates or conflicts → keep the old item, duplicate → discard. */
export function defaultApproveChoice(kind: StagedClass): PlanApproveChoice {
  switch (kind) {
    case 'new': return 'add';
    case 'updates': case 'conflicts': return 'keep_old';
    case 'duplicate': return 'discard';
  }
}

/** `hub/ctx_plan_approve`: approve a plan's staged context, item by item or all at once. */
export const PlanApproveArgs = z.object({
  run: RunId.describe('The plan: the id of the hub/ctx_plan run that made it.'),
  items: z.array(z.object({
    name: QualifiedName.describe('A staged item of the plan, by its context name (`hub/plan.s-…`).'),
    choice: PlanApproveChoice.optional().describe('What becomes of it: `add`, `keep_old`, `use_new`, `keep_both` or `discard`; its default when left out (new: add; updates or conflicts: keep_old; duplicate: discard).'),
  })).max(500).optional().describe('The staged items to decide, each with its choice.'),
  all: z.enum(['new', 'all']).optional().describe('A shortcut: `new` approves every new item; `all` decides every staged item with its default choice. Items listed in `items` keep their own choice.'),
  confirm: z.array(QualifiedName).max(500).optional().describe('Staged items a re-check flagged (their source or class changed) that the person approves as they are now.'),
});
export type PlanApproveArgs = z.infer<typeof PlanApproveArgs>;

/** One staged item the approval decided: its choice, where it stands now, and the existing item it replaced or a proposal made for it. */
export const PlanApproveApplied = z.object({
  name: QualifiedName,
  title: z.string(),
  choice: PlanApproveChoice,
  state: PlanStagedState,
  /** The existing item it replaced (`use_new`), hidden at once. */
  replaced: QualifiedName.optional(),
  /** The proposal made to hide the existing item when the person may not hide it themselves (`use_new`). */
  proposal: z.string().optional(),
  /** Anything the person should know (the existing item stayed, and why). */
  note: z.string().optional(),
});
export type PlanApproveApplied = z.infer<typeof PlanApproveApplied>;

/** One staged item that was checked again before it was applied: whether its source changed, how, and its class now. */
export const PlanRechecked = z.object({
  name: QualifiedName,
  changed: z.boolean(),
  diff: z.string().max(10_000).optional(),
  /** Its class after the check, when it changed. */
  class: StagedClass.optional(),
  /** Whether it was applied anyway (unchanged, or confirmed). */
  applied: z.boolean(),
});
export type PlanRechecked = z.infer<typeof PlanRechecked>;

/** What approving did. */
export const PlanApproveResult = z.object({
  run: RunId,
  applied: z.array(PlanApproveApplied),
  /** Items added that wait for a manager of the target group (its rules). */
  pending: z.array(QualifiedName),
  rechecked: z.array(PlanRechecked),
  /** Items not decided, with why (not staged by this plan, already decided, hidden by a person). */
  skipped: z.array(z.object({ name: QualifiedName, reason: z.string() })),
  /** Plan questions answered by the context added (questions for research). */
  answered: z.array(QualifiedName),
  /** The plan's summary item (`hub/plan.p-…`): what was decided and found, linked to all of it. */
  planItem: QualifiedName,
  /** Every item linked to the plan now, with its role. */
  links: z.array(z.object({ item: QualifiedName, role: PlanLinkRole })),
});
export type PlanApproveResult = z.infer<typeof PlanApproveResult>;

/**
 * How an approval is undone: its run (the context history puts each item back), and what it changed in the plan itself
 * (each staged item's state, each plan link's role, the questions it answered, the approved mark before it).
 */
export const PlanApproveUndo = z.object({
  run: RunId,
  plan: RunId,
  states: z.array(z.object({ name: QualifiedName, state: PlanStagedState })).max(1000),
  links: z.array(z.object({ item: QualifiedName, role: PlanLinkRole.optional() })).max(5000),
  answered: z.array(QualifiedName).max(1000),
  approved: z.object({ at: Timestamp, by: ActorId, item: QualifiedName }).optional(),
});
export type PlanApproveUndo = z.infer<typeof PlanApproveUndo>;
