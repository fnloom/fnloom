/**
 * A plan's research (`hub/ctx_plan_research`) as its form and its approval card edit it: which context it searches (all,
 * some groups, none), what it reads with (every system with read fns, or chosen ones, each on all its instances or
 * some), the group it stages into, the model the plan agent uses (blank: its settings', else the Plan agent role's), the
 * person's guidance, and its limits (blank: the plan agent's defaults). Read from
 * a call's args, and written back as args, with the first problem in words. Pure, so it is tested alone.
 */
import { PlanResearchArgs, type ContextGroupId, type PlanResearchChoices, type PlanResearchLimits, type QualifiedName, type RunId } from '@fnloom/core';

/** One system as the form has it: chosen or not, and the instances chosen (none: all of them). */
export interface SystemDraft {
  on: boolean;
  instances: string[];
}

/** The form's fields. */
export interface ResearchDraft {
  sources: 'all' | 'groups' | 'none';
  groups: string[];
  systems: 'all' | 'chosen';
  chosen: Record<string, SystemDraft>;
  target: string;
  /** The model's name as the hub lists it (`pickedName`), or '' for the plan agent's own. */
  model: string;
  guidance: string;
  minutes: string;
  cost: string;
  staged: string;
  questions: string;
}

/** The limits the form edits, with their words. */
export const RESEARCH_LIMITS = [
  { key: 'minutes', label: 'Minutes' },
  { key: 'cost', label: 'US dollars' },
  { key: 'staged', label: 'Items staged' },
  { key: 'questions', label: 'New questions' },
] as const satisfies ReadonlyArray<{ readonly key: keyof PlanResearchLimits & keyof ResearchDraft; readonly label: string }>;

const text = (value: number | undefined): string => (value === undefined ? '' : String(value));

/** The form for a call's args (a card being approved), or a new research of a plan into the person's own group. */
export function researchDraft(choices: Pick<PlanResearchChoices, 'systems'>, args: PlanResearchArgs | undefined, target: ContextGroupId): ResearchDraft {
  const chosen: Record<string, SystemDraft> = {};
  for (const one of choices.systems) chosen[one.system] = { on: false, instances: [] };
  if (args !== undefined && args.systems !== 'all') {
    for (const one of args.systems) chosen[one.system] = { on: true, instances: [...(one.instances ?? [])] };
  }
  const sources = args === undefined ? 'all' : 'groups' in args.sources ? 'groups' : args.sources.context;
  return {
    sources, groups: args !== undefined && 'groups' in args.sources ? [...args.sources.groups] : [],
    systems: args === undefined || args.systems === 'all' ? 'all' : 'chosen', chosen,
    target: args?.target ?? target, model: args?.model ?? '', guidance: args?.guidance ?? '',
    minutes: text(args?.limits?.minutes), cost: text(args?.limits?.cost), staged: text(args?.limits?.staged), questions: text(args?.limits?.questions),
  };
}

/** The call the form says, for a plan (and the question it focuses on), or its first problem in words. */
export function researchArgs(draft: ResearchDraft, at: { readonly run: RunId; readonly focus?: QualifiedName | undefined; readonly limits?: PlanResearchLimits | undefined }): { readonly ok: true; readonly args: PlanResearchArgs } | { readonly ok: false; readonly problem: string } {
  if (draft.sources === 'groups' && draft.groups.length === 0) return { ok: false, problem: 'Pick at least one group to search, or search all context.' };
  const systems = Object.entries(draft.chosen).filter(([, one]) => one.on).map(([system, one]) => ({ system, ...(one.instances.length === 0 ? {} : { instances: [...one.instances] }) }));
  if (draft.systems === 'chosen' && systems.length === 0) return { ok: false, problem: 'Pick at least one system to read with.' };
  if (draft.target.trim() === '') return { ok: false, problem: 'Pick the group what it finds is staged into.' };
  // the limits the card had that the form doesn't edit (per-source caps) stay
  const limits: PlanResearchLimits = { ...(at.limits?.perSource === undefined ? {} : { perSource: at.limits.perSource }) };
  for (const field of RESEARCH_LIMITS) {
    const raw = draft[field.key].trim();
    if (raw === '') continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) return { ok: false, problem: `${field.label} must be a number of 0 or more.` };
    limits[field.key] = value;
  }
  const guidance = draft.guidance.trim();
  const model = draft.model.trim();
  const parsed = PlanResearchArgs.safeParse({
    run: at.run, ...(at.focus === undefined ? {} : { focus: at.focus }), ...(guidance === '' ? {} : { guidance }), ...(model === '' ? {} : { model }),
    sources: draft.sources === 'groups' ? { groups: draft.groups } : { context: draft.sources },
    systems: draft.systems === 'all' ? 'all' : systems, target: draft.target.trim(),
    ...(Object.keys(limits).length === 0 ? {} : { limits }),
  });
  if (!parsed.success) return { ok: false, problem: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'args'}: ${issue.message}`)[0] ?? 'These choices don\'t fit.' };
  return { ok: true, args: parsed.data };
}
