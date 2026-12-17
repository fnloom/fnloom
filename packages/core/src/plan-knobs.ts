/**
 * The plan viewer's quick knobs (`hub/ctx_plan_knob`) and what the viewer reads of a plan's people-only notes.
 *
 * - **Knobs** on one open question: `more_options` (more options, appended), `condense` (shorter words, fewer merged
 *   options), `break_up` (two to four questions take its place), `reword` (simpler words, its options too when asked),
 *   `research` (gives the args to research just this question with, from the plan's last research), `park` (Not now /
 *   I don't know: it stays open, out of the decisions to make now), `recommend` (which options and why; it never picks).
 *   Every knob but `research` keeps a `KnobUse` with the question as it was, so `undo` puts back the last one.
 * - **The notes view** (`PlanNotesView`): each question's notes and each staged item's text, notes and the items it
 *   matched, read by the plan viewer for the person (never by a model).
 *
 * Its own module because it names the plan (`context-plan.ts`), the notes (`context-notes.ts`) and research's args
 * (`plan-research.ts`), which import each other's parts.
 */
import { z } from 'zod';
import { ContextPlan } from './context-plan.ts';
import { QuestionNotes, StagedNotes } from './context-notes.ts';
import { PLAN_KNOBS, PlanResearchArgs } from './plan-research.ts';
import { QualifiedName, RunId, Usd } from './primitives.ts';

/** What `hub/ctx_plan_knob` may do: a knob, or `undo` (put back the question as it was before its last knob). */
export const PLAN_KNOB_ACTIONS = [...PLAN_KNOBS, 'undo'] as const;
export const PlanKnobAction = z.enum(PLAN_KNOB_ACTIONS);
export type PlanKnobAction = z.infer<typeof PlanKnobAction>;

/** How a question is parked: not now, or the person doesn't know yet; `none` takes it back. */
export const PLAN_PARK_KINDS = ['not_now', 'dont_know', 'none'] as const;
export const PlanParkKind = z.enum(PLAN_PARK_KINDS);
export type PlanParkKind = z.infer<typeof PlanParkKind>;

/** `hub/ctx_plan_knob`: use one knob on one open question of a plan. */
export const PlanKnobArgs = z.object({
  run: RunId.describe('The plan: the id of the hub/ctx_plan run that made it.'),
  question: QualifiedName.describe('The question, by its context name as the plan gives it.'),
  knob: PlanKnobAction.describe('`more_options`, `condense`, `break_up`, `reword`, `research`, `park`, `recommend`, or `undo` (put back the question as it was before its last knob).'),
  text: z.string().trim().max(1000).optional().describe('What the person wants from it, in their words ("options that cost nothing"); with `park`, their note.'),
  park: PlanParkKind.optional().describe('With `park`: `not_now`, `dont_know`, or `none` to take a park back. Default `not_now`.'),
  options: z.boolean().optional().describe('With `reword`: reword the options too (else only the question).'),
});
export type PlanKnobArgs = z.infer<typeof PlanKnobArgs>;

/** What a knob did: the plan now, the question's notes now, the questions it touched, its cost, and what it did in words. */
export const PlanKnobResult = z.object({
  run: RunId,
  question: QualifiedName,
  knob: PlanKnobAction,
  plan: ContextPlan,
  notes: QuestionNotes,
  /** The questions it added or changed (the parts of a broken-up question, the question itself). */
  changed: z.array(QualifiedName),
  cost: Usd,
  message: z.string(),
  /** `research`: the args to research just this question with (the plan's last research, focused on it); absent when the plan has none. */
  research: PlanResearchArgs.optional(),
});
export type PlanKnobResult = z.infer<typeof PlanKnobResult>;

/** An item a staged one matched, as the person may read it (only items they may see). */
export const PlanNotesMatch = z.object({
  name: QualifiedName,
  title: z.string(),
  question: z.string().optional(),
  text: z.string(),
});
export type PlanNotesMatch = z.infer<typeof PlanNotesMatch>;

/** One staged item as the plan viewer reads it: its words, its notes, and the items it matched. */
export const PlanNotesStaged = z.object({
  name: QualifiedName,
  question: z.string().optional(),
  text: z.string(),
  notes: StagedNotes.optional(),
  matched: z.array(PlanNotesMatch),
});
export type PlanNotesStaged = z.infer<typeof PlanNotesStaged>;

/**
 * What the plan viewer reads beside the plan (people only, never a model): each question's notes, each staged item's
 * words, notes and matched items, and the args of the plan's last research (to start research again from).
 */
export const PlanNotesView = z.object({
  run: RunId,
  questions: z.array(z.object({ question: QualifiedName, notes: QuestionNotes })),
  staged: z.array(PlanNotesStaged),
  research: PlanResearchArgs.optional(),
});
export type PlanNotesView = z.infer<typeof PlanNotesView>;
