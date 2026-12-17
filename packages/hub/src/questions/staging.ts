/**
 * Staged context: what a plan's research found and cited, written as real context items with status `staged` in the
 * plan's target group, and the plan agent's own tools over its plan (`hub/plan_stage`, `hub/plan_unstage`,
 * `hub/plan_read`, `hub/plan_annotate`). The work is the hub's, not the agent's:
 *
 * 1. **Validate**: each item has a title, question, when, text and at least one source; the questions it `informs` are
 *    questions of the plan.
 * 2. **Verify provenance**: each cited run must be a finished (done) run under this research run (its `parent` chain),
 *    of a fn whose mode is `read`, and must fit the source: a web page's run read that URL (in its args or result), a
 *    file's run is of that system and instance, a fn's run is of that fn. A cited context item must be one the person
 *    sees; a person cited must be the plan's person. An unverifiable item is refused with the reason, so the agent cites
 *    again.
 * 3. **Name** it `hub/plan.s-<hash of plan, question and text>`, so staging the same again is the same item.
 * 4. **Check** every item of the call against context in one batch (`uniqueness.ts`) before anything is written, so a
 *    check that can't run leaves nothing half staged.
 * 5. **Write** it through context owners (`placeNew` refuses a target the person can't add to; `persist` keeps history
 *    and undo, the change under the research run): owner the person, origin `plan` with the sources, asked by research,
 *    tagged `untrusted-source` when a source is a web page; keep the check in its people-only notes (`contextNotes`,
 *    with the quotes), link it to the plan (`planLinks`, role `staged`) and record it in the plan (`plan.staged`).
 * 6. **Answer** the agent with each item's class and matches.
 *
 * Withdrawing (`unstage`) hides an item ("Withdrawn by the plan agent") and marks it discarded in the plan.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  ContextDecl, ContextNotes, contextAnswered, HUB_RESOURCE_ROOT, provenanceRun, QuestionNotes, splitName, withStatus,
  type ActorId, type Json, type PlanScope, type SessionId, type QualifiedName, type ContextGroupId, type ContextPlan, type ContextRecord, type PlanAgentDef, type PlanAnnotateArgs, type PlanAnnotateResult, type PlanReadArgs,
  type PlanReadView, type PlanStaged, type PlanStageResult, type PlanUnstageArgs, type PlanUnstageResult, type Provenance, type Run, type RunId, type StageItem, type StagedCheck,
  type StagedNotes,
} from '@fnloom/core';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { UNTRUSTED_SOURCE_TAG } from '../contextor/render.ts';
import type { ContextOwnership } from '../context-owners/service.ts';
import type { Asking } from '../resources/index.ts';
import { estimateTokens } from '../resources/rules.ts';
import type { HubStore } from '../store/index.ts';
import { metadataHash } from './pending.ts';
import { PLAN_TAG, planStagedName } from './planner.ts';
import type { ContextPlans } from './plans.ts';
import type { StagedUniqueness } from './uniqueness.ts';
import { newStatusReason } from './setting.ts';

/** The tag staged context carries when a source is a web page (its text came from outside: fenced when rendered). */
export { UNTRUSTED_SOURCE_TAG };

/** The tag every staged item carries, beside the plans' own. */
export const STAGED_TAG = 'staged';

/** How far up a cited run's parents the check looks for the research run. */
const MAX_DEPTH = 32;

/** The reason a withdrawn item is hidden with. */
export const WITHDRAWN_REASON = 'Withdrawn by the plan agent';

/** The plan a stage works on: the plan run, the research run that stages, and the group it stages into (`Session.plan`). */
export type StagingScope = Pick<PlanScope, 'plan' | 'research' | 'target'>;

/** What staging needs. */
export interface StagedContextDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  readonly owners: () => Pick<ContextOwnership, 'placeNew' | 'persist' | 'sees'>;
  readonly plans: () => Pick<ContextPlans, 'read' | 'updatePlan'>;
  readonly uniqueness: () => Pick<StagedUniqueness, 'check'>;
  /** The plan agent's settings now (the admin's stored definition with its defaults). */
  readonly def: () => Promise<PlanAgentDef>;
}

/** How a stage call runs: its signal, and the most items this research may stage in all (its limits). */
export interface StageOptions {
  readonly signal: AbortSignal;
  readonly most?: number | undefined;
  readonly onCost?: (cost: number) => void;
}

/** Why an item can't be staged, said to the agent. */
class Refused extends Error {}

/** Whether a JSON value holds a text anywhere in it (a URL a web read was given or gave back). */
function holds(value: Json | undefined, text: string): boolean {
  return value !== undefined && JSON.stringify(value).includes(text);
}

/** A staged item's notes as stored, with what was there before kept (a question's notes, the person's choice). */
function notesWith(before: ContextNotes | undefined, staged: StagedNotes, by: ActorId, at: number): ContextNotes {
  return ContextNotes.parse({ ...(before ?? {}), v: 1, staged: { ...staged, ...(before?.staged?.choice === undefined ? {} : { choice: before.staged.choice }) }, updatedAt: at, by });
}

/** Staged context and the plan agent's tools over its plan. */
export class StagedContext {
  readonly #deps: StagedContextDeps;

  constructor(deps: StagedContextDeps) {
    this.#deps = deps;
  }

  /**
   * The plan a plan agent's tool works on, from the chat it is called in: the plan agent's own chat names it
   * (`Session.plan`, set when its research started it). Refused anywhere else, a chat that only names a research run
   * included: the scope is the hub's, never the model's.
   */
  async scopeOf(session: SessionId | undefined): Promise<PlanScope> {
    const plan = session === undefined ? undefined : (await this.#deps.store.table('sessions').get(session))?.plan;
    if (plan === undefined) throw reject(403, 'NOT_RESEARCH', 'the plan agent\'s tools work only inside a plan\'s research (hub/ctx_plan_research)');
    return plan;
  }

  /**
   * How many questions the research may still add (its `questions` limit less those it added), or undefined with no
   * limit; and the record of the ones added, kept on its research entry in the plan.
   */
  async questionsLeft(scope: Pick<PlanScope, 'plan' | 'research' | 'questions'>): Promise<number | undefined> {
    if (scope.questions === undefined) return undefined;
    const { plan } = await this.#deps.plans().read(scope.plan);
    const added = plan.research.find((entry) => entry.run === scope.research)?.questions.length ?? 0;
    return Math.max(0, scope.questions - added);
  }

  /** Record the questions a research added on its entry in the plan (what its `questions` limit counts). */
  async addedQuestions(scope: Pick<PlanScope, 'plan' | 'research'>, names: readonly QualifiedName[], by: ActorId): Promise<void> {
    if (names.length === 0) return;
    await this.#deps.plans().updatePlan(scope.plan, by, (current) => ({
      ...current,
      research: current.research.map((entry) => (entry.run === scope.research ? { ...entry, questions: [...new Set([...entry.questions, ...names])] } : entry)),
    }));
  }

  /** Stage items into the plan: each verified, written, checked against context and recorded, or refused with why. */
  async stage(scope: StagingScope, items: readonly StageItem[], who: Asking, options: StageOptions): Promise<PlanStageResult> {
    const def = await this.#deps.def();
    if (items.length > def.maxStagedPerCall) throw reject(422, 'TOO_MANY', `stage at most ${def.maxStagedPerCall} items in one call`);
    const { plan } = await this.#deps.plans().read(scope.plan);
    const questions = new Set(plan.questions.map((question) => question.name));
    const result: PlanStageResult = { staged: [], refused: [] };
    // a target the person can't add to refuses the whole call
    const place = await this.#deps.owners().placeNew({ group: scope.target }, who);
    let room = options.most === undefined ? Number.POSITIVE_INFINITY : options.most - plan.staged.filter((one) => one.research === scope.research && one.state === 'staged').length;
    // each item is built and verified first, checked against context in one batch, and only then written: a check that
    // can't run (no decision model) leaves nothing half staged
    const built: Array<{ readonly record: ContextRecord; readonly existing: ContextRecord | undefined; readonly item: StageItem; readonly restaged: boolean }> = [];
    for (const [index, item] of items.entries()) {
      try {
        const unknown = (item.informs ?? []).filter((name) => !questions.has(name));
        if (unknown.length > 0) throw new Refused(`it informs ${unknown.join(', ')}, which ${unknown.length === 1 ? 'is not a question' : 'are not questions'} of this plan`);
        for (const source of item.sources) await this.#verify(source, scope, who);
        const name = planStagedName(scope.plan, item.question, item.text);
        const existing = await this.#deps.store.table('context').get(name);
        if (existing !== undefined && existing.status !== 'staged' && existing.status !== 'hidden') throw new Refused(`it is in context already as ${name} (${existing.status})`);
        // withdrawn by the agent it may come back; hidden by a person it stays hidden
        if (existing?.status === 'hidden' && !(existing.statusReason ?? '').startsWith(WITHDRAWN_REASON)) throw new Refused(`a person hid ${name}; it stays out of the plan`);
        const restaged = existing !== undefined;
        if (!restaged && room <= 0) throw new Refused('this research has staged as many items as its limits allow');
        if (!restaged) room -= 1;
        built.push({ record: this.#build(scope, item, name, existing, place, who), existing, item, restaged });
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        result.refused.push({ index, title: item.title, reason: error.message });
      }
    }
    if (built.length === 0) return result;
    const checks = await this.#deps.uniqueness().check(built.map((one) => one.record), who, {
      check: def.check, nearest: def.nearest, signal: options.signal, run: scope.research, ...(options.onCost === undefined ? {} : { onCost: options.onCost }),
    });
    const at = this.#deps.clock();
    const entries: PlanStaged[] = [];
    for (const { record: draft, existing, item, restaged } of built) {
      const record = await this.#deps.owners().persist(draft, existing === undefined ? 'create' : 'edit', { by: who.actor, run: scope.research, reason: `Staged by plan ${scope.plan}` }, existing);
      const check: StagedCheck = checks.get(record.name) ?? { class: 'new', matches: [], by: def.check.by, model: 'none', at, contentHash: metadataHash(record) };
      await this.#keepNotes(record.name, scope.plan, { quotes: item.quotes ?? [], attachments: [], check }, who.actor, at);
      await this.#deps.store.table('planLinks').put({ plan: scope.plan, item: record.name, role: 'staged', at, by: who.actor });
      entries.push({
        name: record.name, title: item.title, class: check.class, matches: check.matches, informs: item.informs ?? [], state: 'staged', stagedAt: at, research: scope.research,
        sources: item.sources,
      });
      result.staged.push({ name: record.name, title: item.title, class: check.class, matches: check.matches, restaged });
    }
    await this.#deps.plans().updatePlan(scope.plan, who.actor, (current) => {
      const names = new Set(entries.map((entry) => entry.name));
      return { ...current, target: current.target ?? scope.target, staged: [...current.staged.filter((one) => !names.has(one.name)), ...entries] };
    });
    this.#deps.log.info('context.plan.staged', { plan: scope.plan, research: scope.research, staged: result.staged.length, refused: result.refused.length, by: who.actor });
    return result;
  }

  /** Withdraw staged items of the plan: each hidden ("Withdrawn by the plan agent") and marked discarded. */
  async unstage(scope: StagingScope, args: PlanUnstageArgs, who: Asking): Promise<PlanUnstageResult> {
    const result: PlanUnstageResult = { withdrawn: [], skipped: [] };
    const at = this.#deps.clock();
    const reason = args.reason === undefined ? WITHDRAWN_REASON : `${WITHDRAWN_REASON}: ${args.reason}`;
    for (const name of new Set(args.names)) {
      const record = await this.#deps.store.table('context').get(name);
      if (record?.origin?.type !== 'plan' || record.origin.plan !== scope.plan) { result.skipped.push({ name, reason: 'it is not context this plan staged' }); continue; }
      if (record.status !== 'staged') { result.skipped.push({ name, reason: `it is ${record.status}, not staged` }); continue; }
      await this.#deps.owners().persist({ ...withStatus(record, 'hidden', { by: who.actor, reason, at }), updatedAt: at }, 'status', { by: who.actor, run: scope.research, reason }, record);
      await this.#deps.store.table('planLinks').put({ plan: scope.plan, item: name, role: 'discarded', at, by: who.actor });
      result.withdrawn.push(name);
    }
    if (result.withdrawn.length > 0) {
      const gone = new Set<QualifiedName>(result.withdrawn);
      await this.#deps.plans().updatePlan(scope.plan, who.actor, (current) => ({ ...current, staged: current.staged.map((one) => (gone.has(one.name) ? { ...one, state: 'discarded' as const } : one)) }));
    }
    return result;
  }

  /** `hub/plan_read`: the plan with its questions' notes and its staged items (with their words, sources and checks). */
  async read(scope: Pick<StagingScope, 'plan'>, args: PlanReadArgs): Promise<PlanReadView> {
    const { run, plan } = await this.#deps.plans().read(scope.plan);
    const focused = args.focus === undefined ? plan : focusOn(plan, args.focus);
    const notes: PlanReadView['notes'] = [];
    for (const question of focused.questions) {
      const row = await this.#deps.store.table('contextNotes').get(question.name);
      if (row?.notes.question !== undefined) notes.push({ question: question.name, notes: row.notes.question });
    }
    const staged: PlanReadView['staged'] = [];
    for (const entry of focused.staged) {
      const record = await this.#deps.store.table('context').get(entry.name);
      if (record === undefined) continue;
      const row = await this.#deps.store.table('contextNotes').get(entry.name);
      staged.push({
        ...entry, text: record.decl.content ?? '', ...(record.decl.question === undefined ? {} : { question: record.decl.question }),
        sources: record.origin?.type === 'plan' ? record.origin.sources : entry.sources, ...(row?.notes.staged === undefined ? {} : { notes: row.notes.staged }),
      });
    }
    return { run: run.id, plan: focused, notes, staged };
  }

  /**
   * `hub/plan_annotate`: write notes on a question of the plan; each field given replaces the one there. Options must be
   * the question's own; every picture, file or link must be a hub resource or a web page a staged item of this plan cites.
   */
  async annotate(scope: Pick<StagingScope, 'plan'>, args: PlanAnnotateArgs, who: Asking): Promise<PlanAnnotateResult> {
    const { plan } = await this.#deps.plans().read(scope.plan);
    const question = plan.questions.find((one) => one.name === args.question);
    if (question === undefined) throw reject(404, 'NO_QUESTION', `${args.question} is not a question of this plan`);
    const options = new Set(question.options.map((option) => option.id));
    const wrong = (args.notes.options ?? []).filter((one) => !options.has(one.option)).map((one) => one.option);
    if (wrong.length > 0) throw reject(422, 'NO_OPTION', `the question has no option ${wrong.join(', ')}`);
    const cited = new Set(citedUrls(plan));
    const uris = [
      ...(args.notes.attachments ?? []).map((one) => one.uri),
      ...(args.notes.options ?? []).flatMap((one) => one.attachments.map((attachment) => attachment.uri)),
    ];
    const unknown = uris.filter((uri) => !uri.startsWith(HUB_RESOURCE_ROOT) && !cited.has(uri));
    if (unknown.length > 0) throw reject(422, 'NOT_CITED', `attach only hub resources or web pages a staged item of this plan cites; not ${unknown.join(', ')}`);
    const pictures = [...(args.notes.compares ?? []), ...(args.notes.options ?? []).flatMap((one) => (one.compare === undefined ? [] : [one.compare]))].flatMap((one) => [one.before, one.after]);
    const outside = pictures.filter((uri) => !uri.startsWith(HUB_RESOURCE_ROOT));
    if (outside.length > 0) throw reject(422, 'NOT_HUB', `compare only pictures kept as hub resources; not ${outside.join(', ')}`);
    const at = this.#deps.clock();
    const row = await this.#deps.store.table('contextNotes').get(args.question);
    const before = QuestionNotes.parse(row?.notes.question ?? {});
    const patch = Object.fromEntries(Object.entries(args.notes).filter(([, value]) => value !== undefined));
    const next = QuestionNotes.parse({ ...before, ...patch });
    const notes = ContextNotes.parse({ ...(row?.notes ?? {}), v: 1, question: next, updatedAt: at, by: who.actor });
    await this.#deps.store.table('contextNotes').put({ name: args.question, plan: row?.plan ?? scope.plan, notes, updatedAt: at });
    return { question: args.question, notes: next };
  }

  /** One staged item's record (new, or the same item staged again), as the person's, not written yet. */
  #build(scope: StagingScope, item: StageItem, name: QualifiedName, existing: ContextRecord | undefined, place: { readonly group: ContextGroupId; readonly owner: ActorId }, who: Asking): ContextRecord {
    const at = this.#deps.clock();
    const tags = [PLAN_TAG, STAGED_TAG, ...(item.sources.some((source) => source.type === 'url') ? [UNTRUSTED_SOURCE_TAG] : [])];
    const decl = ContextDecl.parse({
      name: splitName(name).local, title: item.title, description: item.title, summary: item.title, content: item.text, question: item.question, when: item.when,
      imports: [], fns: [], suggestFns: [], suggest: 'none', visible: 'both', tags,
    });
    const origin = { type: 'plan' as const, plan: scope.plan, research: scope.research, sources: [...item.sources] };
    const reason = newStatusReason('staged');
    const base: ContextRecord = {
      ...(existing ?? {}), name, system: HUB_SYSTEM, owner: place.owner, group: place.group, createdBy: who.actor, origin, declaredBy: 'runtime', decl,
      status: existing?.status ?? 'staged', askedBy: 'research', lastModified: at, mentions: existing?.mentions ?? { context: [], fns: [] }, stale: false, updatedAt: at,
      tokens: { full: estimateTokens(item.text), summary: estimateTokens(item.title) },
      // its question and when are the agent's own: the metadata job leaves them
      metadata: { model: 'plan-agent', at, contentHash: metadataHash({ decl }), fields: ['question', 'when', 'askedBy'] },
    };
    return base.status === 'staged' ? { ...base, ...(reason === undefined ? {} : { statusReason: reason }) } : withStatus(base, 'staged', { by: who.actor, reason, at });
  }

  /** Keep a staged item's notes (its quotes and check), with the person's choice and any question notes kept. */
  async #keepNotes(name: QualifiedName, plan: RunId, staged: StagedNotes, by: ActorId, at: number): Promise<void> {
    const table = this.#deps.store.table('contextNotes');
    const before = await table.get(name);
    await table.put({ name, plan, notes: notesWith(before?.notes, staged, by, at), updatedAt: at });
  }

  /** Check one source: a cited run is a finished read under this research and fits the source; else refused with why. */
  async #verify(source: Provenance, scope: StagingScope, who: Asking): Promise<void> {
    const { store } = this.#deps;
    if (source.type === 'context') {
      const record = await store.table('context').get(source.name);
      if (record === undefined || !(await this.#deps.owners().sees(record, who)) || !contextAnswered(record)) throw new Refused(`it cites ${source.name}, which is not context the person can read`);
      return;
    }
    if (source.type === 'person') {
      if (source.by !== who.actor) throw new Refused('a person cited as a source must be the plan\'s own person');
      return;
    }
    const id = provenanceRun(source);
    const run = id === undefined ? undefined : await store.table('runs').get(id);
    if (run === undefined) throw new Refused(`it cites run ${id ?? '(none)'}, which does not exist`);
    if (run.status !== 'done' || run.outcome?.status !== 'done') throw new Refused(`it cites run ${run.id}, which did not finish (${run.status})`);
    if (!(await this.#under(run, scope.research))) throw new Refused(`it cites run ${run.id}, which is not a read of this research`);
    const facts = await store.table('fnFacts').get(run.fn);
    if (facts?.mode !== 'read') throw new Refused(`it cites run ${run.id} of ${run.fn}, which is not a read`);
    const result = run.outcome.result;
    switch (source.type) {
      case 'url':
        if (!holds(run.args, source.url) && !holds(result, source.url)) throw new Refused(`run ${run.id} did not read ${source.url}`);
        return;
      case 'file':
        if (run.system !== source.system || (source.instance !== undefined && run.instance !== source.instance)) {
          throw new Refused(`run ${run.id} is of ${run.system}${run.instance === undefined ? '' : ` on ${run.instance}`}, not of ${source.system}${source.instance === undefined ? '' : ` on ${source.instance}`}`);
        }
        return;
      case 'fn':
        if (run.fn !== source.fn) throw new Refused(`run ${run.id} is of ${run.fn}, not of ${source.fn}`);
        return;
    }
  }

  /** Whether a run sits under the research run (its parent chain reaches it). */
  async #under(run: Run, research: RunId): Promise<boolean> {
    let at: Run | undefined = run;
    for (let depth = 0; at !== undefined && depth < MAX_DEPTH; depth += 1) {
      if (at.parent === undefined) return false;
      if (at.parent === research) return true;
      at = await this.#deps.store.table('runs').get(at.parent);
    }
    return false;
  }
}

/** A plan narrowed to one question: it, the questions above it (along every parent), what it raises, and the staged items informing it. */
function focusOn(plan: ContextPlan, focus: QualifiedName): ContextPlan {
  const byName = new Map(plan.questions.map((question) => [question.name, question]));
  if (!byName.has(focus)) throw reject(404, 'NO_QUESTION', `${focus} is not a question of this plan`);
  const keep = new Set<QualifiedName>([focus]);
  const up = [focus];
  for (let name = up.shift(); name !== undefined; name = up.shift()) {
    for (const edge of byName.get(name)?.parents ?? []) if (!keep.has(edge.question)) { keep.add(edge.question); up.push(edge.question); }
  }
  for (const option of byName.get(focus)?.options ?? []) for (const child of option.raises) keep.add(child);
  return {
    ...plan, roots: plan.roots.filter((name) => keep.has(name)), questions: plan.questions.filter((question) => keep.has(question.name)),
    staged: plan.staged.filter((entry) => entry.informs.includes(focus)),
  };
}

/** The URLs the plan's staged items cite (what an attachment may link to besides hub resources). */
function citedUrls(plan: Pick<ContextPlan, 'staged'>): string[] {
  return plan.staged.flatMap((entry) => entry.sources.flatMap((source) => (source.type === 'url' ? [source.url] : [])));
}
