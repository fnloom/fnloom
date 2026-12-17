/**
 * The plan agent's own tools (hub natives, never offered to chats): `hub/plan_read` reads the plan it researches with
 * its questions' people-only notes and its staged items with their checks (the only model-facing reader of notes);
 * `hub/plan_questions` adds questions to the plan through today's planner; `hub/plan_annotate` writes a question's
 * notes (why it matters, repercussions, each option's pros and cons, pictures and comparisons); `hub/plan_stage` and
 * `hub/plan_unstage` stage and withdraw context (`plan-research.ts`). Each works on the plan of the research run it is
 * called in, never on one it names.
 */
import { z } from 'zod';
import { ContextAskedBy } from './context-questions.ts';
import { ContextPlan, PlanEdge, PlanStaged } from './context-plan.ts';
import { NoteAttachment, NoteCompare, OptionNotes, QuestionNotes, StagedNotes } from './context-notes.ts';
import { QualifiedName, RunId } from './primitives.ts';

/** `hub/plan_read`: the plan being researched, or just one question of it. */
export const PlanReadArgs = z.object({
  focus: QualifiedName.optional().describe('One question to read, by its context name, with the questions above it; leave out for the whole plan.'),
});
export type PlanReadArgs = z.infer<typeof PlanReadArgs>;

/** A staged item as the plan agent reads it back: its place in the plan, its words and sources, its notes. */
export const PlanReadStaged = PlanStaged.extend({
  question: z.string().optional(),
  text: z.string(),
  notes: StagedNotes.optional(),
});
export type PlanReadStaged = z.infer<typeof PlanReadStaged>;

/** What `hub/plan_read` gives: the plan, each question's notes, and the staged items. */
export const PlanReadView = z.object({
  run: RunId,
  plan: ContextPlan,
  notes: z.array(z.object({ question: QualifiedName, notes: QuestionNotes })),
  staged: z.array(PlanReadStaged),
});
export type PlanReadView = z.infer<typeof PlanReadView>;

/** One question the agent adds: its words, who would answer it, and where it sits (none: a first question). */
export const PlanQuestionAdd = z.object({
  question: z.string().trim().min(1).max(500).describe('The question, in plain words.'),
  askedBy: ContextAskedBy.describe('Who would answer it: `person` (their own choices), `system` (how software should be set up), `research` (facts that can be looked up).'),
  under: PlanEdge.optional().describe('The option it sits under (`question` and `option` id); leave out for a first question of the plan.'),
});
export type PlanQuestionAdd = z.infer<typeof PlanQuestionAdd>;

/** `hub/plan_questions`: add questions to the plan, and plan deeper (write options for questions without them). */
export const PlanQuestionsArgs = z.object({
  add: z.array(PlanQuestionAdd).min(1).max(20).optional(),
  deepen: z.object({
    under: QualifiedName.optional().describe('The question to plan deeper under; leave out for the whole plan.'),
    depth: z.number().int().min(1).max(4).optional().describe('How many levels deeper (default 1).'),
  }).optional(),
});
export type PlanQuestionsArgs = z.infer<typeof PlanQuestionsArgs>;

/** What `hub/plan_questions` did: the questions added (new or already in the plan), the ones kept out by a limit, and the counts now. */
export const PlanQuestionsResult = z.object({
  added: z.array(QualifiedName),
  kept: z.array(z.string()),
  skipped: z.array(z.object({ question: z.string(), reason: z.string() })),
  plan: ContextPlan,
});
export type PlanQuestionsResult = z.infer<typeof PlanQuestionsResult>;

/** The parts of a question's notes the agent writes (a recommendation, a park and the knobs are the person's). */
export const QuestionNotesPatch = z.object({
  why: z.string().max(2000).optional().describe('Why the question matters, in a sentence or two.'),
  repercussions: z.array(z.string().min(1).max(500)).max(20).optional().describe('What follows from answering it one way or another.'),
  options: z.array(OptionNotes).max(20).optional().describe('Per option (by id): pros, cons, repercussions, pictures, and a before/after comparison.'),
  attachments: z.array(NoteAttachment).max(20).optional().describe('Pictures, files and links for the question: each a hub resource, or a web page one of your cited reads fetched.'),
  compares: z.array(NoteCompare).max(10).optional().describe('Before/after pictures to compare with a slider (hub resources).'),
});
export type QuestionNotesPatch = z.infer<typeof QuestionNotesPatch>;

/** `hub/plan_annotate`: write notes on one question of the plan (each field given replaces the one there). */
export const PlanAnnotateArgs = z.object({
  question: QualifiedName.describe('The question, by its context name.'),
  notes: QuestionNotesPatch,
});
export type PlanAnnotateArgs = z.infer<typeof PlanAnnotateArgs>;

/** What `hub/plan_annotate` stored. */
export const PlanAnnotateResult = z.object({ question: QualifiedName, notes: QuestionNotes });
export type PlanAnnotateResult = z.infer<typeof PlanAnnotateResult>;

/**
 * The tag of the plan agent's own tools (`hub/plan_read`, `hub/plan_questions`, `hub/plan_annotate`, `hub/plan_stage`,
 * `hub/plan_unstage`): they write only staged context and people-only notes, which nothing outside the plan sees, so a
 * research session that may only read can still use them.
 */
export const PLAN_AGENT_TAG = 'plan-agent';

/** The fn a plan's research runs as (`hub/ctx_plan_research`): the plan agent's tools find their plan through it. */
export const PLAN_RESEARCH_FN = 'hub/ctx_plan_research';
