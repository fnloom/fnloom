/**
 * The plan viewer's quick knobs (`hub/ctx_plan_knob`), on one open question of a plan, as the person:
 *
 * - `more_options`: the Plan role's model writes options the question doesn't offer yet; they are appended (`oN+1`…),
 *   each with the questions it would raise waiting in its `later` until it is picked (planning deeper adds them).
 * - `condense`: shorter words and fewer options, alike ones merged. Each new option takes the place of old ones
 *   (`from`): it raises what they raised, the questions under them move to it, and their pros and cons join. The item
 *   gets the new words and keeps its name.
 * - `break_up`: two to four plainer questions take its place, matched with context and given their options like any
 *   question the plan adds (`ContextPlans.addQuestions`), under the same options and first-question place it had. The
 *   question stays in the plan, ruled out while they stand (`brokenInto`, "Broken up into: …").
 * - `reword`: simpler words, the options' too when asked.
 * - `research`: nothing changes; the answer carries the args to research just this question with (the plan's last
 *   research, focused on it), which the viewer's Research form starts.
 * - `park`: no model; Not now / I don't know. It stays open, out of the decisions to make now (`PlanQuestion.parked`,
 *   with who and their note in the notes).
 * - `recommend`: the model reads the answers above, each option's pros and cons and the context the plan's research
 *   found, and writes which options and why into the notes; it never picks.
 *
 * Every knob but `research` keeps a `KnobUse` in the question's people-only notes with the question as it was (its
 * words, options and notes, and for a break-up the places its parts were put), so `undo` puts back the last one. Knobs
 * refuse a question that is answered, answered in context already, ruled out or broken up; undoing a knob that changed
 * the options refuses an answered question (clear the answer first).
 *
 * The notes are the person's: this module and the plan agent's tools are the only model-facing readers of them, and
 * only `recommend` passes any (the options' pros and cons) to a model.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  ContextNotes, fenceUntrusted, KNOB_USES_MAX, PlanKnobResult, PlanResearchArgs, planAnswered, QuestionNotes, settlePlan,
  type ActorId, type ContextPlan, type ContextRecord, type KnobPart, type KnobUse, type LlmMessage, type PlanEdge, type PlanKnobArgs, type PlanKnob, type PlanNotesView,
  type PlanOption, type PlanQuestion, type QualifiedName, type QuestionNotesBase, type ResolvedRole, type RunId,
} from '@fnloom/core';
import type { LlmGateway, RunService } from '../execution/index.ts';
import type { StructuredAnswer } from '../models/structured.ts';
import type { HubStore } from '../store/index.ts';
import {
  BREAK_UP_INSTRUCTIONS, Condensed, CONDENSE_INSTRUCTIONS, knobPrompt, MORE_OPTIONS_INSTRUCTIONS, Options, Parts, PLAN_KNOB_PURPOSE, PLAN_MAX_OPTIONS, PLAN_MAX_PARTS, PLAN_MAX_RAISED, PLAN_MIN_PARTS,
  RECOMMEND_INSTRUCTIONS, Recommended, Reworded, REWORD_INSTRUCTIONS, type AncestorLine, type KnobOptionLine,
} from './plan-prompts.ts';
import { planMade } from './planner.ts';
import { dropOrphans, type ContextPlans, type PlanAsker, type PlanRunCtx } from './plans.ts';
import { UNTRUSTED_SOURCE_TAG } from '../contextor/render.ts';

/** The most options a question may have after more options. */
export const PLAN_KNOB_MAX_OPTIONS = PLAN_MAX_OPTIONS * 2;

/** How many staged items a recommendation reads, and how much of each. */
const FOUND_ITEMS = 8;
const FOUND_CHARS = 600;

/** What the knobs need. */
export interface PlanKnobsDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  readonly plans: () => Pick<ContextPlans, 'read' | 'change' | 'reword' | 'model' | 'addQuestions'>;
  readonly llm: () => Pick<LlmGateway, 'chat'>;
  /** Runs, to read the args of the plan's last research. */
  readonly runs: () => Pick<RunService, 'get'>;
  /** Whether the person may see an item (the notes view shows only matched items they may). */
  readonly sees: (record: ContextRecord, who: { readonly actor: ActorId }) => Promise<boolean>;
}

/** What a knob changed, before its use is kept: the question's new notes, the questions it touched, its message. */
interface Applied {
  readonly notes: QuestionNotesBase;
  readonly changed: readonly QualifiedName[];
  readonly message: string;
  readonly parts?: readonly KnobPart[];
}

/** The plan viewer's knobs, and what it reads of a plan's notes. */
export class PlanKnobs {
  readonly #deps: PlanKnobsDeps;

  constructor(deps: PlanKnobsDeps) {
    this.#deps = deps;
  }

  /** `hub/ctx_plan_knob`: one knob (or undo) on one question, as the person. */
  async use(args: PlanKnobArgs, who: PlanAsker, ctx: PlanRunCtx): Promise<PlanKnobResult> {
    const { plan } = await this.#deps.plans().read(args.run);
    const question = plan.questions.find((one) => one.name === args.question);
    if (question === undefined) throw reject(404, 'NO_QUESTION', `${args.question} is not a question of this plan`);
    const notes = await this.#notes(question.name);
    if (args.knob === 'undo') return this.#undo(args, question, notes, who);
    this.#refuse(plan, question, args.knob);
    if (args.knob === 'research') {
      const research = await this.lastResearch(plan, question.name);
      return PlanKnobResult.parse({
        run: args.run, question: question.name, knob: 'research', plan, notes, changed: [], cost: 0,
        message: research === undefined ? 'This plan has not been researched yet: start research on it with the systems to read with.' : 'Research this question with the plan\'s last research settings, or change them first.',
        ...(research === undefined ? {} : { research }),
      });
    }
    const before: KnobUse['before'] = { question: question.question, options: question.options.map((option) => ({ ...option, raises: [...option.raises] })), notes: baseOf(notes) };
    const started: Spent = { cost: 0, model: undefined };
    let applied: Applied;
    switch (args.knob) {
      case 'park': applied = await this.#park(args, question, notes, who); break;
      case 'more_options': applied = await this.#more(args, plan, question, notes, who, ctx, started); break;
      case 'condense': applied = await this.#condense(args, plan, question, notes, who, ctx, started); break;
      case 'reword': applied = await this.#reword(args, plan, question, notes, who, ctx, started); break;
      case 'break_up': applied = await this.#breakUp(args, plan, question, notes, who, ctx, started); break;
      case 'recommend': applied = await this.#recommend(args, plan, question, notes, ctx, started); break;
    }
    const use: KnobUse = {
      knob: args.knob, by: who.actor, at: this.#deps.clock(), ...(started.model === undefined ? {} : { model: started.model }), cost: started.cost, before,
      ...(applied.parts === undefined ? {} : { parts: [...applied.parts] }),
    };
    const kept = await this.#keep(question.name, args.run, { ...applied.notes, knobs: [...notes.knobs, use].slice(-KNOB_USES_MAX) }, who.actor);
    const { plan: now } = await this.#deps.plans().read(args.run);
    this.#deps.log.info('context.plan.knob', { run: args.run, question: question.name, knob: args.knob, cost: started.cost, by: who.actor });
    return PlanKnobResult.parse({ run: args.run, question: question.name, knob: args.knob, plan: now, notes: kept, changed: [...applied.changed], cost: started.cost, message: applied.message });
  }

  /** What the plan viewer reads beside the plan: questions' notes, staged items' words, notes and the matches the person may see, and the last research. */
  async notesView(id: RunId, who: { readonly actor: ActorId }): Promise<PlanNotesView> {
    const { plan } = await this.#deps.plans().read(id);
    const table = this.#deps.store.table('contextNotes');
    const questions: PlanNotesView['questions'] = [];
    for (const question of plan.questions) {
      const row = await table.get(question.name);
      if (row?.notes.question !== undefined) questions.push({ question: question.name, notes: row.notes.question });
    }
    const staged: PlanNotesView['staged'] = [];
    for (const entry of plan.staged) {
      const record = await this.#deps.store.table('context').get(entry.name);
      if (record === undefined || !(await this.#deps.sees(record, who))) continue;
      const row = await table.get(entry.name);
      const matched: PlanNotesView['staged'][number]['matched'] = [];
      for (const match of entry.matches) {
        const other = await this.#deps.store.table('context').get(match.name);
        if (other === undefined || !(await this.#deps.sees(other, who))) continue;
        matched.push({ name: other.name, title: other.decl.title ?? other.name, ...(other.decl.question === undefined ? {} : { question: other.decl.question }), text: other.decl.content ?? '' });
      }
      staged.push({
        name: entry.name, text: record.decl.content ?? '', ...(record.decl.question === undefined ? {} : { question: record.decl.question }),
        ...(row?.notes.staged === undefined ? {} : { notes: row.notes.staged }), matched,
      });
    }
    const research = await this.lastResearch(plan, undefined);
    return { run: id, questions, staged, ...(research === undefined ? {} : { research }) };
  }

  /** The args of the plan's last research, focused on a question (or on none); undefined when it has none to read. */
  async lastResearch(plan: Pick<ContextPlan, 'research'>, focus: QualifiedName | undefined): Promise<PlanResearchArgs | undefined> {
    for (const entry of [...plan.research].reverse()) {
      const run = await this.#deps.runs().get(entry.run);
      const parsed = PlanResearchArgs.safeParse(run?.args);
      if (!parsed.success) continue;
      const { focus: _focus, ...rest } = parsed.data;
      return { ...rest, ...(focus === undefined ? {} : { focus }) };
    }
    return undefined;
  }

  /** Refuse a knob on a question it can't change. */
  #refuse(plan: ContextPlan, question: PlanQuestion, knob: PlanKnob): void {
    if (question.known === true) throw reject(409, 'KNOWN', 'that question was answered in context before this plan: change it on its context page');
    if (question.brokenInto !== undefined) throw reject(409, 'BROKEN_UP', 'that question was broken up: undo that first');
    if (settlePlan(plan).get(question.name)?.live !== true) throw reject(409, 'RULED_OUT', 'that question is ruled out: knobs work on open questions');
    if (planAnswered(question)) throw reject(409, 'ANSWERED', 'that question is answered: clear its answer to change it');
    if (knob !== 'park' && knob !== 'research' && knob !== 'recommend' && !planMade(question.name)) throw reject(409, 'NOT_THE_PLANS', 'only questions the plan made can be changed');
  }

  /** Park: Not now / I don't know, or take a park back. */
  async #park(args: PlanKnobArgs, question: PlanQuestion, notes: QuestionNotesBase, who: PlanAsker): Promise<Applied> {
    const kind = args.park ?? 'not_now';
    await this.#deps.plans().change(args.run, who.actor, (plan) => withQuestion(plan, question.name, (one) => {
      if (kind === 'none') { const { parked: _gone, ...rest } = one; return rest; }
      return { ...one, parked: kind };
    }));
    const { parked: _was, ...rest } = notes;
    const next: QuestionNotesBase = kind === 'none' ? rest : { ...rest, parked: { kind, by: who.actor, at: this.#deps.clock(), ...(args.text === undefined || args.text === '' ? {} : { note: args.text }) } };
    return { notes: next, changed: [question.name], message: kind === 'none' ? 'Back among the decisions to make.' : kind === 'not_now' ? 'Parked for now: it stays open, out of the decisions to make now.' : 'Parked as not known yet: it stays open, out of the decisions to make now.' };
  }

  /** More options: appended, each with what it would raise waiting in `later`. */
  async #more(args: PlanKnobArgs, plan: ContextPlan, question: PlanQuestion, notes: QuestionNotesBase, who: PlanAsker, ctx: PlanRunCtx, spent: Spent): Promise<Applied> {
    if (question.options.length >= PLAN_KNOB_MAX_OPTIONS) throw reject(409, 'TOO_MANY_OPTIONS', `it has ${String(question.options.length)} options already: condense it first`);
    const answer = await this.#ask(Options, MORE_OPTIONS_INSTRUCTIONS, this.#prompt(plan, question, notes, args.text), spent, ctx);
    const known = new Set(question.options.map((option) => option.label.trim().toLowerCase()));
    const written = (answer?.options ?? [])
      .filter((option) => option.label.trim() !== '' && !known.has(option.label.trim().toLowerCase()))
      .slice(0, Math.min(PLAN_MAX_OPTIONS, PLAN_KNOB_MAX_OPTIONS - question.options.length));
    if (written.length === 0) throw reject(422, 'NO_OPTIONS', 'the plan model found no other options for it');
    let added: PlanOption[] = [];
    await this.#deps.plans().change(args.run, who.actor, (current) => withQuestion(current, question.name, (one) => {
      let next = nextOptionNumber(one.options);
      added = written.map((option): PlanOption => {
        const later = option.raises.map((raised) => raised.question.trim().slice(0, 500)).filter((words) => words !== '').slice(0, PLAN_MAX_RAISED);
        return { id: `o${String(next++)}`, label: option.label.trim().slice(0, 200), ...(option.detail.trim() === '' ? {} : { detail: option.detail.trim().slice(0, 1000) }), raises: [], ...(later.length === 0 ? {} : { later }) };
      });
      return { ...one, options: [...one.options, ...added], planned: true };
    }));
    return { notes, changed: [question.name], message: `${String(added.length)} more option${added.length === 1 ? '' : 's'}: ${added.map((option) => option.label).join(', ')}.` };
  }

  /** Condense: fewer words and options; each new option raises what the old ones it replaces raised. */
  async #condense(args: PlanKnobArgs, plan: ContextPlan, question: PlanQuestion, notes: QuestionNotesBase, who: PlanAsker, ctx: PlanRunCtx, spent: Spent): Promise<Applied> {
    const answer = await this.#ask(Condensed, CONDENSE_INSTRUCTIONS, this.#prompt(plan, question, notes, args.text), spent, ctx);
    const words = answer?.question.trim() ?? '';
    if (answer === undefined || words === '' || answer.options.length === 0) throw reject(422, 'NOT_CONDENSED', 'the plan model could not condense it');
    const ids = new Set(question.options.map((option) => option.id));
    const taken = new Set<string>();
    // each old option goes to the first new option naming it; one no new option names stays as it was
    const groups = answer.options.filter((option) => option.label.trim() !== '').slice(0, PLAN_MAX_OPTIONS).map((option) => {
      const from = option.from.filter((id) => ids.has(id) && !taken.has(id));
      for (const id of from) taken.add(id);
      return { label: option.label.trim().slice(0, 200), detail: option.detail.trim().slice(0, 1000), from };
    });
    for (const option of question.options) if (!taken.has(option.id)) groups.push({ label: option.label, detail: option.detail ?? '', from: [option.id] });
    const map = new Map<string, string>();
    const options: PlanOption[] = groups.map((group, index) => {
      const id = `o${String(index + 1)}`;
      for (const old of group.from) map.set(old, id);
      const olds = question.options.filter((option) => group.from.includes(option.id));
      const later = [...new Set(olds.flatMap((option) => option.later ?? []))];
      return { id, label: group.label, ...(group.detail === '' ? {} : { detail: group.detail }), raises: [...new Set(olds.flatMap((option) => option.raises))], ...(later.length === 0 ? {} : { later }) };
    });
    await this.#deps.plans().reword(question.name, words);
    await this.#deps.plans().change(args.run, who.actor, (current) => {
      const next = withQuestion(current, question.name, (one) => ({ ...one, question: words, options }));
      return { ...next, questions: next.questions.map((one) => ({ ...one, parents: dedupeEdges(one.parents.map((edge) => (edge.question === question.name ? { ...edge, option: map.get(edge.option) ?? edge.option } : edge))) })) };
    });
    // the pros and cons of the old options join on the option that takes their place
    const optionNotes = options.flatMap((option) => {
      const olds = notes.options.filter((one) => map.get(one.option) === option.id);
      if (olds.length === 0) return [];
      return [{
        option: option.id, pros: olds.flatMap((one) => one.pros).slice(0, 20), cons: olds.flatMap((one) => one.cons).slice(0, 20),
        repercussions: olds.flatMap((one) => one.repercussions).slice(0, 20), attachments: olds.flatMap((one) => one.attachments).slice(0, 20),
        ...(olds[0]?.compare === undefined ? {} : { compare: olds[0].compare }),
      }];
    });
    return { notes: { ...notes, options: optionNotes }, changed: [question.name], message: `Condensed to ${String(options.length)} option${options.length === 1 ? '' : 's'}.` };
  }

  /** Reword: simpler words, the options' too when asked. */
  async #reword(args: PlanKnobArgs, plan: ContextPlan, question: PlanQuestion, notes: QuestionNotesBase, who: PlanAsker, ctx: PlanRunCtx, spent: Spent): Promise<Applied> {
    const both = args.options === true;
    const answer = await this.#ask(Reworded, REWORD_INSTRUCTIONS, this.#prompt(plan, question, notes, args.text, { rewordOptions: both }), spent, ctx);
    const words = answer?.question.trim() ?? '';
    if (answer === undefined || words === '') throw reject(422, 'NOT_REWORDED', 'the plan model could not reword it');
    const byId = new Map(answer.options.map((option) => [option.id, option]));
    await this.#deps.plans().reword(question.name, words);
    await this.#deps.plans().change(args.run, who.actor, (current) => withQuestion(current, question.name, (one) => ({
      ...one, question: words,
      options: both ? one.options.map((option) => {
        const simpler = byId.get(option.id);
        if (simpler === undefined || simpler.label.trim() === '') return option;
        return { ...option, label: simpler.label.trim().slice(0, 200), ...(simpler.detail.trim() === '' ? {} : { detail: simpler.detail.trim().slice(0, 1000) }) };
      }) : one.options,
    })));
    return { notes, changed: [question.name], message: both ? 'Reworded, with its options.' : 'Reworded.' };
  }

  /** Break it up: its parts take its place under the same options (and first-question place); it is ruled out while they stand. */
  async #breakUp(args: PlanKnobArgs, plan: ContextPlan, question: PlanQuestion, notes: QuestionNotesBase, who: PlanAsker, ctx: PlanRunCtx, spent: Spent): Promise<Applied> {
    const answer = await this.#ask(Parts, BREAK_UP_INSTRUCTIONS, this.#prompt(plan, question, notes, args.text), spent, ctx);
    const parts = (answer?.questions ?? []).filter((part) => part.question.trim() !== '').slice(0, PLAN_MAX_PARTS);
    if (parts.length < PLAN_MIN_PARTS) throw reject(422, 'NOT_BROKEN_UP', 'the plan model could not break it into smaller questions');
    const root = plan.roots.includes(question.name);
    const places: Array<PlanEdge | undefined> = [...(root ? [undefined] : []), ...question.parents];
    const add = places.flatMap((under) => parts.map((part) => ({ question: part.question.trim(), askedBy: part.askedBy, ...(under === undefined ? {} : { under }) })));
    const result = await this.#deps.plans().addQuestions({ run: args.run, add }, who, ctx);
    const before = new Map(plan.questions.map((one) => [one.name, one]));
    const names = result.added.filter((name) => name !== question.name);
    if (names.length === 0) throw reject(422, 'NOT_BROKEN_UP', 'its parts are the question itself');
    const now = new Map(result.plan.questions.map((one) => [one.name, one]));
    const kept: KnobPart[] = names.map((name) => {
      const was = before.get(name);
      const part = now.get(name);
      const edges = (part?.parents ?? []).filter((edge) => !(was?.parents ?? []).some((old) => old.question === edge.question && old.option === edge.option));
      return { name, existed: was !== undefined, edges, root: result.plan.roots.includes(name) && !plan.roots.includes(name) };
    });
    await this.#deps.plans().change(args.run, who.actor, (current) => withQuestion(current, question.name, (one) => ({ ...one, brokenInto: names })));
    const titles = names.map((name) => `'${now.get(name)?.question ?? name}'`);
    return { notes, changed: [question.name, ...names], message: `Broken up into ${titles.join(', ')}.`, parts: kept };
  }

  /** Recommend: which options and why, from the answers above, the options' pros and cons and what research found. */
  async #recommend(args: PlanKnobArgs, plan: ContextPlan, question: PlanQuestion, notes: QuestionNotesBase, ctx: PlanRunCtx, spent: Spent): Promise<Applied> {
    if (question.options.length === 0) throw reject(409, 'NO_OPTIONS', 'it has no options to recommend yet: write its options first');
    const found = await this.#found(plan, question.name);
    const answer = await this.#ask(Recommended, RECOMMEND_INSTRUCTIONS, this.#prompt(plan, question, notes, args.text, { found }), spent, ctx);
    const ids = new Set(question.options.map((option) => option.id));
    const options = [...new Set((answer?.options ?? []).filter((id) => ids.has(id)))];
    const reasons = (answer?.reasons ?? []).map((reason) => reason.trim().slice(0, 1000)).filter((reason) => reason !== '').slice(0, 10);
    if (reasons.length === 0) throw reject(422, 'NO_RECOMMENDATION', 'the plan model gave no reasons, so there is no recommendation');
    const labels = question.options.filter((option) => options.includes(option.id)).map((option) => option.label);
    return {
      notes: { ...notes, recommendation: { options, reasons, model: spent.model ?? '', at: this.#deps.clock() } }, changed: [question.name],
      message: labels.length === 0 ? 'No option stands out: it depends on what you say.' : `Recommended: ${labels.join(', ')}.`,
    };
  }

  /** Undo: the question as it was before its last knob. */
  async #undo(args: PlanKnobArgs, question: PlanQuestion, notes: QuestionNotesBase & { readonly knobs: readonly KnobUse[] }, who: PlanAsker): Promise<PlanKnobResult> {
    const last = notes.knobs.at(-1);
    if (last === undefined) throw reject(409, 'NOTHING_TO_UNDO', 'no knob was used on that question');
    const touchesOptions = last.knob !== 'park' && last.knob !== 'recommend';
    if (touchesOptions && planAnswered(question)) throw reject(409, 'ANSWERED', 'that question is answered: clear its answer to undo the knob');
    const restored = last.before.notes ?? baseOf(QuestionNotes.parse({}));
    if (last.knob === 'condense' || last.knob === 'reword') await this.#deps.plans().reword(question.name, last.before.question);
    await this.#deps.plans().change(args.run, who.actor, (current) => {
      let next = withQuestion(current, question.name, (one) => {
        const { parked: _parked, brokenInto: _broken, ...rest } = one;
        return {
          ...rest, ...(restored.parked === undefined ? {} : { parked: restored.parked.kind }),
          ...(touchesOptions ? { question: last.before.question, options: last.before.options, planned: one.planned || last.before.options.length > 0 } : {}),
          ...(last.knob === 'break_up' || one.brokenInto === undefined ? {} : { brokenInto: one.brokenInto }),
        };
      });
      if (touchesOptions) next = relink(next, question.name, last.before.options);
      if (last.knob === 'break_up') next = unplace(next, last.parts ?? []);
      return next;
    });
    const kept = await this.#keep(question.name, args.run, { ...restored, knobs: notes.knobs.slice(0, -1) }, who.actor);
    const { plan: now } = await this.#deps.plans().read(args.run);
    this.#deps.log.info('context.plan.knob-undone', { run: args.run, question: question.name, knob: last.knob, by: who.actor });
    return PlanKnobResult.parse({
      run: args.run, question: question.name, knob: 'undo', plan: now, notes: kept, changed: [question.name, ...(last.parts ?? []).map((part) => part.name)], cost: 0,
      message: `Undid ${KNOB_WORDS[last.knob]}.`,
    });
  }

  /** A knob's prompt for a question: the request, the questions above, its options (with pros and cons), and what the person asks. */
  #prompt(plan: ContextPlan, question: PlanQuestion, notes: QuestionNotesBase, asked: string | undefined, extra: { readonly found?: readonly string[]; readonly rewordOptions?: boolean } = {}): string {
    const options: KnobOptionLine[] = question.options.map((option) => {
      const own = notes.options.find((one) => one.option === option.id);
      return { id: option.id, label: option.label, detail: option.detail, ...(own === undefined ? {} : { pros: own.pros, cons: own.cons }) };
    });
    return knobPrompt({ description: plan.description, ancestors: ancestorsOf(plan, question), question: question.question, options, asked, ...extra });
  }

  /** What the plan's research staged that bears on a question (else on the plan), each as one fenced line. */
  async #found(plan: ContextPlan, name: QualifiedName): Promise<string[]> {
    const live = plan.staged.filter((entry) => entry.state !== 'discarded' && entry.state !== 'kept_old');
    const near = live.filter((entry) => entry.informs.includes(name));
    const lines: string[] = [];
    for (const entry of (near.length > 0 ? near : live).slice(0, FOUND_ITEMS)) {
      const record = await this.#deps.store.table('context').get(entry.name);
      if (record === undefined) continue;
      const text = `${entry.title}: ${(record.decl.content ?? '').slice(0, FOUND_CHARS)}`;
      lines.push(record.decl.tags.includes(UNTRUSTED_SOURCE_TAG) ? fenceUntrusted(text, { what: 'web page found by research', id: entry.name }) : text);
    }
    return lines;
  }

  /** One structured call to the plan model (the Plan role's), its cost and model counted. */
  async #ask<T>(answer: StructuredAnswer<T>, system: string, user: string, spent: Spent, ctx: PlanRunCtx): Promise<T | undefined> {
    const model: ResolvedRole = await this.#deps.plans().model();
    const messages: LlmMessage[] = [{ role: 'system', content: system }, { role: 'user', content: user }];
    const out = await this.#deps.llm().chat(
      { request: { messages, responseFormat: answer.responseFormat }, model: { model: model.model }, provider: model.provider },
      { purpose: PLAN_KNOB_PURPOSE, run: ctx.run }, ctx.signal,
    );
    spent.cost += out.cost;
    spent.model = out.model;
    return answer.read(out.value);
  }

  /** A question's notes (empty ones when it has none). */
  async #notes(name: QualifiedName): Promise<QuestionNotes> {
    const row = await this.#deps.store.table('contextNotes').get(name);
    return QuestionNotes.parse(row?.notes.question ?? {});
  }

  /** Keep a question's notes, its oldest knob uses dropped when the notes would weigh too much. */
  async #keep(name: QualifiedName, plan: RunId, next: QuestionNotes, by: ActorId): Promise<QuestionNotes> {
    const table = this.#deps.store.table('contextNotes');
    const row = await table.get(name);
    const at = this.#deps.clock();
    let question = QuestionNotes.parse(next);
    for (;;) {
      const parsed = ContextNotes.safeParse({ ...(row?.notes ?? {}), v: 1, question, updatedAt: at, by });
      if (parsed.success) {
        await table.put({ name, plan: row?.plan ?? plan, notes: parsed.data, updatedAt: at });
        return question;
      }
      if (question.knobs.length === 0) throw reject(422, 'NOTES_TOO_BIG', 'the question\'s notes are too big to keep');
      question = { ...question, knobs: question.knobs.slice(1) };
    }
  }
}

/** A knob's spend so far: its cost and the model that answered. */
interface Spent {
  cost: number;
  model: string | undefined;
}

/** Each knob in words, for "Undid …". */
const KNOB_WORDS: Readonly<Record<PlanKnob, string>> = {
  more_options: 'more options', condense: 'condense', break_up: 'break it up', reword: 'reword', research: 'research', park: 'park', recommend: 'the recommendation',
};

/** A question's notes without its knob uses (what a knob use keeps of them). */
function baseOf(notes: QuestionNotes): QuestionNotesBase {
  const { knobs: _knobs, ...base } = notes;
  return base;
}

/** The plan with one question changed. */
function withQuestion(plan: ContextPlan, name: QualifiedName, change: (question: PlanQuestion) => PlanQuestion): ContextPlan {
  return { ...plan, questions: plan.questions.map((question) => (question.name === name ? change(question) : question)) };
}

/** The number after a question's highest option id. */
function nextOptionNumber(options: readonly PlanOption[]): number {
  return Math.max(0, ...options.map((option) => Number(option.id.slice(1)))) + 1;
}

/** Edges without repeats. */
function dedupeEdges(edges: readonly PlanEdge[]): PlanEdge[] {
  const seen = new Set<string>();
  return edges.filter((edge) => { const key = `${edge.question}#${edge.option}`; if (seen.has(key)) return false; seen.add(key); return true; });
}

/**
 * The questions under one put back as its options say: every edge to it replaced by the edges its options' `raises`
 * give (for questions still in the plan), then what no longer sits anywhere dropped.
 */
function relink(plan: ContextPlan, name: QualifiedName, options: readonly PlanOption[]): ContextPlan {
  const named = new Set(plan.questions.map((question) => question.name));
  const next: ContextPlan = {
    ...plan,
    questions: plan.questions.map((question) => {
      if (question.name === name) return { ...question, options: question.options.map((option) => ({ ...option, raises: option.raises.filter((child) => named.has(child)) })) };
      const kept = question.parents.filter((edge) => edge.question !== name);
      const back = options.filter((option) => option.raises.includes(question.name)).map((option): PlanEdge => ({ question: name, option: option.id }));
      return { ...question, parents: dedupeEdges([...kept, ...back]) };
    }),
  };
  dropOrphans(next);
  return next;
}

/** A break-up's parts taken back out of the places it put them, then what no longer sits anywhere dropped. */
function unplace(plan: ContextPlan, parts: readonly KnobPart[]): ContextPlan {
  const byName = new Map(parts.map((part) => [part.name, part]));
  const next: ContextPlan = {
    ...plan,
    roots: plan.roots.filter((name) => byName.get(name)?.root !== true),
    questions: plan.questions.map((question) => {
      const own = byName.get(question.name);
      const parents = own === undefined ? question.parents : question.parents.filter((edge) => !own.edges.some((added) => added.question === edge.question && added.option === edge.option));
      return {
        ...question, parents,
        options: question.options.map((option) => ({
          ...option, raises: option.raises.filter((child) => byName.get(child)?.edges.some((edge) => edge.question === question.name && edge.option === option.id) !== true),
        })),
      };
    }),
  };
  dropOrphans(next);
  return next;
}

/** The questions above one, along its first parents from the top, with their picks or the option this branch is for. */
export function ancestorsOf(plan: Pick<ContextPlan, 'questions'>, question: PlanQuestion): AncestorLine[] {
  const byName = new Map(plan.questions.map((one) => [one.name, one]));
  const lines: AncestorLine[] = [];
  const seen = new Set<QualifiedName>([question.name]);
  let at: PlanQuestion = question;
  while (lines.length < 12) {
    const edge: PlanEdge | undefined = at.parents[0];
    const parent: PlanQuestion | undefined = edge === undefined ? undefined : byName.get(edge.question);
    if (edge === undefined || parent === undefined || seen.has(parent.name)) break;
    seen.add(parent.name);
    const picked = parent.options.filter((option) => parent.picked.includes(option.id)).map((option) => option.label);
    const via = parent.options.find((option) => option.id === edge.option)?.label;
    lines.unshift({
      question: parent.question, offered: parent.options.map((option) => option.label),
      ...(picked.length > 0 ? { picked } : {}), ...(parent.text === undefined || parent.text === '' ? {} : { text: parent.text }), ...(via === undefined ? {} : { via }),
    });
    at = parent;
  }
  return lines;
}
