/**
 * The plan agent's settings as the admin's form edits them (Admin › Fns › hub/plan_agent › Plan agent settings): every
 * number a text field, the instructions blank (or the built-in ones) for the built-in ones, the model blank for the
 * Plan agent role's, and per-source caps as rows (the most calls and US dollars research may spend on one system, or
 * one system on one instance, in each run). Read from the hub's settings and written back as a `PlanAgentDef`, with
 * the first problem in words. Pure, so it is tested alone.
 */
import { PlanAgentDef, type ModelChoice, type PlanCheckBy, type PlanResearchLimits, type PlanSourceCap } from '@fnloom/core';

/** One set of research limits as the form edits them. */
export interface LimitsDraft {
  minutes: string;
  cost: string;
  staged: string;
  questions: string;
}

/** One per-source cap row: the source (`web`, `fs/laptop`), its most calls and US dollars. */
export interface SourceCapDraft {
  source: string;
  calls: string;
  cost: string;
}

/** The form's fields. */
export interface PlanAgentDraft {
  instructions: string;
  model: string;
  maxIterations: string;
  defaults: LimitsDraft;
  ceilings: LimitsDraft;
  caps: SourceCapDraft[];
  check: PlanCheckBy['by'];
  checkModel: string;
  nearest: string;
  recheckDays: string;
  maxStagedPerCall: string;
}

/** The fields of one set of limits, in the form's order, with their words. */
export const LIMIT_FIELDS = [
  { key: 'minutes', label: 'Minutes', noun: 'minutes' },
  { key: 'cost', label: 'US dollars', noun: 'cost' },
  { key: 'staged', label: 'Items staged', noun: 'items staged' },
  { key: 'questions', label: 'New questions', noun: 'new questions' },
] as const satisfies ReadonlyArray<{ readonly key: keyof LimitsDraft; readonly label: string; readonly noun: string }>;

const text = (value: number | undefined): string => (value === undefined ? '' : String(value));

/** A model choice as the form's text: a model's id, a category's name, or blank for the role's. */
function modelText(model: ModelChoice | undefined): string {
  if (model === undefined) return '';
  if ('model' in model) return model.model;
  return 'category' in model ? model.category : '';
}

/** The form's fields for a set of limits. */
function limitsDraft(limits: PlanResearchLimits): LimitsDraft {
  return { minutes: text(limits.minutes), cost: text(limits.cost), staged: text(limits.staged), questions: text(limits.questions) };
}

/** The form's fields for the settings now (`base`: the built-in instructions, shown when none are set). */
export function draftOf(def: PlanAgentDef, base: string): PlanAgentDraft {
  return {
    instructions: def.instructions ?? base,
    model: modelText(def.model),
    maxIterations: text(def.maxIterations),
    defaults: limitsDraft(def.defaults),
    ceilings: limitsDraft(def.ceilings),
    caps: Object.entries(def.ceilings.perSource ?? {}).map(([source, cap]) => ({ source, calls: text(cap.calls), cost: text(cap.cost) })),
    check: def.check.by,
    checkModel: def.check.by === 'llm' ? modelText(def.check.model) : '',
    nearest: text(def.nearest),
    recheckDays: text(def.recheckDays),
    maxStagedPerCall: text(def.maxStagedPerCall),
  };
}

/** A text field as a number: undefined when blank, NaN when it isn't one. */
function numberOf(value: string): number | undefined {
  const trimmed = value.trim();
  return trimmed === '' ? undefined : Number(trimmed);
}

/** The settings the form says, or its first problem in words. */
export function defOf(draft: PlanAgentDraft, base: string): { readonly ok: true; readonly def: PlanAgentDef } | { readonly ok: false; readonly problem: string } {
  const problems: string[] = [];
  const num = (value: string, label: string, whole = false): number | undefined => {
    const read = numberOf(value);
    if (read !== undefined && (!Number.isFinite(read) || read < 0 || (whole && !Number.isInteger(read)))) problems.push(`${label} must be ${whole ? 'a whole number' : 'a number'} of 0 or more.`);
    return read === undefined || Number.isNaN(read) ? undefined : read;
  };
  const limits = (draft: LimitsDraft, which: string): PlanResearchLimits => {
    const out: PlanResearchLimits = {};
    for (const field of LIMIT_FIELDS) {
      const value = num(draft[field.key], `${which} ${field.noun}`, field.key === 'staged' || field.key === 'questions');
      if (value !== undefined) out[field.key] = value;
    }
    return out;
  };
  const caps: Record<string, PlanSourceCap> = {};
  for (const row of draft.caps) {
    const source = row.source.trim();
    if (source === '') continue;
    const calls = num(row.calls, `${source}'s calls`, true);
    const cost = num(row.cost, `${source}'s dollars`);
    caps[source] = { ...(calls === undefined ? {} : { calls }), ...(cost === undefined ? {} : { cost }) };
  }
  const instructions = draft.instructions.trim();
  const model = draft.model.trim();
  const checkModel = draft.checkModel.trim();
  const ceilings = limits(draft.ceilings, 'Ceiling');
  const input = {
    ...(instructions === '' || instructions === base.trim() ? {} : { instructions }),
    ...(model === '' ? {} : { model: { model } }),
    maxIterations: num(draft.maxIterations, 'Steps', true),
    defaults: limits(draft.defaults, 'Default'),
    ceilings: { ...ceilings, ...(Object.keys(caps).length === 0 ? {} : { perSource: caps }) },
    check: draft.check === 'llm' ? { by: 'llm' as const, ...(checkModel === '' ? {} : { model: { model: checkModel } }) } : { by: 'decide' as const },
    nearest: num(draft.nearest, 'Nearest items', true),
    recheckDays: num(draft.recheckDays, 'Re-check days'),
    maxStagedPerCall: num(draft.maxStagedPerCall, 'Items per stage call', true),
  };
  const [first] = problems;
  if (first !== undefined) return { ok: false, problem: first };
  for (const field of LIMIT_FIELDS) {
    const fallback = input.defaults[field.key];
    const ceiling = ceilings[field.key];
    if (fallback !== undefined && ceiling !== undefined && fallback > ceiling) return { ok: false, problem: `The default ${field.noun} (${String(fallback)}) is over its ceiling (${String(ceiling)}).` };
  }
  const parsed = PlanAgentDef.safeParse(Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)));
  if (!parsed.success) return { ok: false, problem: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)[0] ?? 'These settings don\'t fit.' };
  return { ok: true, def: parsed.data };
}
