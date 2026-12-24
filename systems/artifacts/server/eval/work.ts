/**
 * One eval from its items to its answers: the model that answers them, the person asked first when it costs more than
 * the admin's limit, what is remembered, the engine, and the stronger model asked again about what the decision model
 * was unsure of. The fns make the items and put the answers where they go (`sheet.ts`, `pages.ts`).
 */
import { formatCost, type ApprovalPreview, type Json } from '@fnloom/core';
import type { FnCtx, FnTypes, Proposals } from '@fnloom/sdk';
import type { HarnessAi } from '@fnloom/sdk/server';
import type { ArtifactsConfigValue } from '../../shared/config.ts';
import type { WaitingValue } from '../../shared/index.ts';
import { costWords, type SpendApprovals } from '../import/spend.ts';
import { ask, type AskedOf } from './engine.ts';
import { hashOf, type EvalMemory } from './memory.ts';
import { EVAL_ROLES, modelFor, type EvalModel, type EvalRole } from './models.ts';
import { decidable, decideStep, taskText, writtenStep } from './steps.ts';
import { summaryCost, sumUp } from './summary.ts';
import type { Answer, Asked, Item, Step, Unanswered } from './types.ts';

/** Under this likelihood a decision model's pick is asked again of the model that writes. */
export const UNSURE = 0.6;
/** The part of the items expected to be asked again, for the estimate. */
const AGAIN = 0.1;
/** Changed when what is asked of a model changes, so older answers aren't used for it. */
const VERSION = 1;

/** What an eval needs of a run. */
export type EvalCtx = Pick<FnCtx<FnTypes>, 'signal' | 'run' | 'log'> & Proposals & { readonly ai: () => Promise<HarnessAi>; readonly progress: { set(part: number, message?: string): void } };

export interface EvalSetup {
  readonly spend: SpendApprovals;
  readonly memory: EvalMemory;
  /** The cost over which the person is asked first, in US dollars. */
  readonly askOver: number;
  readonly models: ArtifactsConfigValue['evalModels'];
}

export interface EvalWork {
  readonly artifact: string;
  readonly asked: Asked;
  readonly items: readonly Item[];
  /** How many of them have nothing in them; they aren't asked about. */
  readonly blank: number;
  readonly pictures: boolean;
  /** Only this many, to see how the answers look. */
  readonly sample?: number | undefined;
  readonly fresh?: boolean | undefined;
  /** What one text over all the answers should say. */
  readonly summary?: string | undefined;
  /** Another way to answer than a decision or a packed answer (a rewrite), by the text model. */
  readonly by?: ((ai: HarnessAi, model: EvalModel) => Step) | undefined;
  /** The fn and the args a run of it is proposed with, when the person has to agree to the cost. */
  readonly fn: string;
  readonly args: Json;
  /** The work in words that go on "with <model>": "Answer 300 rows". */
  readonly title: string;
}

/** What an eval gave. */
export interface EvalDone {
  readonly answers: ReadonlyMap<Item, Answer>;
  readonly failed: ReadonlyMap<Item, Unanswered>;
  readonly left: ReadonlySet<Item>;
  readonly stopped?: AskedOf['stopped'];
  readonly asked: readonly Item[];
  readonly remembered: number;
  /** How many the stronger model was asked again. */
  readonly rechecked: number;
  readonly cost: number;
  readonly models: readonly string[];
  /** What the decision model could not do and the model that writes did instead, with why. */
  readonly passedOn?: { readonly items: number; readonly from: string; readonly to: string; readonly why: string };
  /** After a sample: how many items are left and what they should cost. */
  readonly rest?: { readonly items: number; readonly cost?: number };
  readonly waiting?: WaitingValue;
  /** Its items could call fns, so nothing of it is kept for another call. */
  readonly fns?: true;
  /** One text over all the answers, or why there is none though it was asked for. */
  readonly summary?: { readonly text: string } | { readonly problem: string };
}

/** The items' unique contents. */
const unique = (items: readonly Item[]): Item[] => [...new Map(items.map((item) => [item.key, item])).values()];

/** What asking about some items should cost, or undefined when a price isn't known. */
function estimate(items: readonly Item[], step: Step, stronger: Step | undefined): number | undefined {
  const of = (some: readonly Item[], by: Step): number | undefined => by.packs(some).reduce<number | undefined>((sum, pack) => {
    const cost = by.cost(pack);
    return sum === undefined || cost === undefined ? undefined : sum + cost;
  }, 0);
  const once = of(items, step);
  const again = stronger === undefined ? 0 : of(items, stronger);
  return once === undefined || again === undefined ? undefined : once + again * AGAIN;
}

/** The card that asks for the cost of an eval. */
export function evalPreview(what: string, model: string, cost: number | undefined, limit: number, cap: number, calls = false, unpriced?: string): ApprovalPreview {
  const over = cost === undefined ? '' : `, over the ${formatCost(limit)} an admin set for asking first`;
  const stops = !Number.isFinite(cap) ? '' : calls ? ` It starts no more once it has cost ${formatCost(cap)}, and asks again.` : ` It stops and asks again before it costs more than ${formatCost(cap)}.`;
  const more = calls ? 'That is a rough guess: it depends on how much each one needs. This agrees to the cost only: what it calls still asks you as it would in the chat.' : 'Answers it already has are kept and not paid for twice.';
  return {
    title: `${what}: ${cost === undefined ? 'cost not known' : `about ${formatCost(cost)}`}`,
    parts: [{ type: 'text', text: `**${what}** with ${model} **${costWords(cost, unpriced)}**${over}.${stops} ${more}` }],
    irreversible: false,
  };
}

/** Propose the run that does the work once the person agrees to its cost. */
export async function propose(ctx: EvalCtx, setup: EvalSetup, work: Pick<EvalWork, 'fn' | 'args'>, ask: { readonly what: string; readonly model: string; readonly cost: number | undefined; readonly cap: number; readonly calls?: boolean; readonly unpriced?: string | undefined; readonly says: string }): Promise<WaitingValue> {
  const { cost } = ask;
  const proposed = await ctx.propose(work.fn, again(work.args), { preview: evalPreview(ask.what, ask.model, cost, setup.askOver, ask.cap, ask.calls, ask.unpriced), approver: 'person', ...(ctx.run.session === undefined ? {} : { chat: ctx.run.session }) });
  setup.spend.proposed(proposed.run, cost ?? 0);
  ctx.log.info('artifacts.spend.asked', { run: proposed.run, fn: work.fn, cost: cost ?? null, limit: setup.askOver });
  return { run: proposed.run, ...(cost === undefined ? {} : { cost }), says: ask.says };
}

/** The most a run may cost: what the person agreed to with as much again, else the limit asking starts at. */
function capOf(agreed: number | undefined, limit: number): number {
  if (agreed === undefined) { return limit; }
  return agreed === 0 ? Number.POSITIVE_INFINITY : Math.max(limit, agreed * 2);
}

/** Why there is no model for some work, with what an admin can do. */
export function noModel(role: EvalRole): string {
  const uses = role === 'vision' ? 'a model for "Describe images"' : 'a chat model';
  return `No model is set for this: an admin picks one as "${EVAL_ROLES[role]}" on the artifacts system's settings page, or sets ${uses} in Settings, Models.`;
}

/** The model that writes, behind a decision model: `unsure` when it also settles the picks that one is unsure of. */
interface Strong { readonly step: Step; readonly model: EvalModel; readonly unsure: boolean }

/** The models and steps for what is asked: decisions when every answer is picked, with the model that writes to fall back on. */
function stepsFor(ai: HarnessAi, asked: Asked, pictures: boolean, set: EvalSetup['models']): { step: Step; model: EvalModel; stronger?: Strong } | { missing: string } {
  const decides = decidable(asked) ? modelFor(ai, 'decisions', set) : undefined;
  const role = pictures ? 'vision' as const : 'text' as const;
  const writes = modelFor(ai, role, set);
  const written = writes === undefined ? undefined : { step: writtenStep(ai, writes, asked, pictures), model: writes };
  if (decides !== undefined && (!pictures || decides.sees)) {
    // a scale's middle is an answer like any other: only picks are asked again, or a ranking would mix two judges
    const picks = asked.fields.some((field) => field.options !== undefined);
    const other = written !== undefined && written.model.id !== decides.id;
    return { step: decideStep(ai, decides, asked, pictures), model: decides, ...(other ? { stronger: { ...written, unsure: picks } } : {}) };
  }
  return written ?? { missing: noModel(role) };
}

/** The text model with a step of its own. */
function writtenBy(ai: HarnessAi, by: NonNullable<EvalWork['by']>, set: EvalSetup['models']): { step: Step; model: EvalModel; stronger?: undefined } | { missing: string } {
  const model = modelFor(ai, 'text', set);
  return model === undefined ? { missing: noModel('text') } : { step: by(ai, model), model };
}

/** What summing up should cost; 0 when it isn't asked for. */
export function summing(ai: HarnessAi, set: EvalSetup['models'], work: Pick<EvalWork, 'summary' | 'items' | 'sample'>): number | undefined {
  const model = work.summary === undefined || work.sample !== undefined ? undefined : modelFor(ai, 'text', set);
  return model === undefined ? 0 : summaryCost(model, work.items.length);
}

/** An eval with its answers summed up, when that was asked for and everything it can have is there. */
export async function summed(ctx: EvalCtx, setup: EvalSetup, work: EvalWork, done: EvalDone): Promise<EvalDone> {
  if (work.summary === undefined || work.sample !== undefined || done.waiting !== undefined || ctx.signal.aborted || done.answers.size === 0) { return done; }
  const ai = await ctx.ai();
  const model = modelFor(ai, 'text', setup.models);
  if (model === undefined) { return { ...done, summary: { problem: noModel('text') } }; }
  ctx.progress.set(1, 'Summing up');
  try {
    const { text, cost } = await sumUp(ai, model, work.asked, work.summary, done, ctx.signal);
    return { ...done, cost: done.cost + cost, models: [...new Set([...done.models, model.name])], summary: text === '' ? { problem: 'the model wrote nothing' } : { text } };
  } catch (error) {
    ctx.signal.throwIfAborted();
    return { ...done, summary: { problem: error instanceof Error ? error.message : String(error) } };
  }
}

/** Whether an answer has a pick the model was unsure of. */
const unsure = (asked: Asked, answer: Answer): boolean => asked.fields.some((field) => field.options !== undefined && (answer.sure?.[field.name] ?? 1) < UNSURE);

/** The stronger model's answer in place of the unsure picks. */
function settled(asked: Asked, first: Answer, second: Answer): Answer {
  const values: Record<string, string | number> = { ...first.values };
  const sure: Record<string, number> = { ...first.sure };
  for (const field of asked.fields) {
    const value = second.values[field.name];
    if (field.options === undefined || value === undefined || (sure[field.name] ?? 1) >= UNSURE) { continue; }
    values[field.name] = value;
    Reflect.deleteProperty(sure, field.name);
  }
  return { values, sure };
}

/** Do an eval, or say why it can't be done; over the admin's limit the person is asked first. */
export async function evaluate(ctx: EvalCtx, setup: EvalSetup, work: EvalWork): Promise<EvalDone | { missing: string }> {
  const ai = await ctx.ai();
  const { asked } = work;
  const steps = work.by === undefined ? stepsFor(ai, asked, work.pictures, setup.models) : writtenBy(ai, work.by, setup.models);
  if ('missing' in steps) { return steps; }
  const { step, model, stronger: behind } = steps;
  const stronger = behind?.unsure === true ? behind : undefined;
  const some = work.sample === undefined ? work.items : work.items.slice(0, work.sample);
  const question = hashOf(String(VERSION), ctx.run.user.id, asked.what, taskText(asked), String(work.pictures), model.id, model.name, stronger?.model.id ?? '', stronger?.model.name ?? '');
  const memory = setup.memory.of(work.artifact, question, work.fresh === true);
  const answers = new Map<Item, Answer>();
  for (const item of some) { const had = memory.get(item); if (had !== undefined) { answers.set(item, had); } }
  const remembered = answers.size;
  const open = some.filter((item) => !answers.has(item));
  const names = [model.name];
  const base = { asked: some, remembered, rechecked: 0, failed: new Map<Item, Unanswered>(), left: new Set<Item>(), cost: 0, models: names };
  const later = work.items.slice(some.length).filter((item) => memory.get(item) === undefined);
  const rest = work.sample === undefined || later.length === 0 ? {} : restOf(later, step, stronger?.step);
  const limit = setup.askOver;
  const after = summing(ai, setup.models, work);
  if (open.length === 0 && after !== undefined && (after === 0 || after <= limit)) { return { ...base, answers, ...rest }; }

  const agreed = setup.spend.agreed(ctx.run.id);
  const asking = estimate(unique(open), step, stronger?.step);
  const cost = asking === undefined || after === undefined ? undefined : asking + after;
  // what makes a cost unknown may be a model beside the one that does most of it
  const unpriced = [model, ...(stronger === undefined ? [] : [stronger.model]), ...(work.summary === undefined ? [] : [modelFor(ai, 'text', setup.models)])].find((one) => one !== undefined && one.price === undefined)?.name;
  const wait = (what: string, price: number | undefined, says: string): Promise<WaitingValue> => propose(ctx, setup, work, { what, model: model.name, cost: price, cap: capOf(price ?? 0, limit), unpriced, says });
  if (agreed === undefined && !(limit > 0 && cost !== undefined && cost <= limit)) {
    const waiting = await wait(work.title, cost, `${work.title} with ${model.name} ${costWords(cost, unpriced)}${cost === undefined ? '' : `, over the ${formatCost(limit)} an admin set for asking first`}, so it waits for the person to agree. Nothing was asked of a model yet. Tell them what it will cost and end your turn; once they agree it runs.`);
    return { ...base, answers, left: new Set(open), waiting };
  }

  const cap = capOf(agreed, limit);
  const many = some.length;
  const progress = (part: number, whole: number, words: string) => (done: number, of: number) => { ctx.progress.set(part + (done / Math.max(1, of)) * whole, `${words} ${String(done + remembered)} of ${String(many)}`); };
  const first = await ask(open, {
    step, signal: ctx.signal, cap, progress: progress(0, stronger === undefined ? 1 : 0.85, 'Answered'),
    answered: (item, answer) => { if (stronger === undefined || !unsure(asked, answer)) { memory.keep(item, answer); } },
  });
  first.answers.forEach((answer, item) => answers.set(item, answer));
  // what the decision model could not do (it can't take the call, or it declined) the model that writes does; a ranking
  // only as a whole, so one judge scores every item
  const undone: readonly Item[] = behind === undefined || ctx.signal.aborted || first.stopped === 'cost' || (!behind.unsure && first.answers.size > 0) ? [] : [...first.failed.keys()];
  const doubtful = [...(stronger === undefined || first.stopped !== undefined ? [] : [...first.answers].filter(([, answer]) => unsure(asked, answer)).map(([item]) => item)), ...undone];
  let [spent, rechecked] = [first.cost, 0];
  let passedOn: EvalDone['passedOn'];
  if (behind !== undefined && doubtful.length > 0) {
    const why = [...first.failed.values()][0]?.why ?? '';
    if (undone.length > 0) { ctx.log.warn('artifacts.eval.passed-on', { items: undone.length, from: model.name, to: behind.model.name, problem: why }); }
    const second = await ask(doubtful, { step: behind.step, signal: ctx.signal, cap: cap - spent, progress: progress(0.85, 0.15, 'Checked again') });
    spent += second.cost;
    rechecked = [...second.answers.keys()].filter((item) => answers.has(item)).length;
    const did = undone.filter((item) => second.answers.has(item)).length;
    if (did > 0) { passedOn = { items: did, from: model.name, to: behind.model.name, why }; }
    if (second.answers.size > 0) {
      if (answers.size === remembered) { names.pop(); }
      names.push(behind.model.name);
    }
    const written = new Set<string>();
    for (const item of doubtful) {
      const [was, now] = [answers.get(item), second.answers.get(item)];
      if (now === undefined) {
        const why = first.failed.get(item);
        if (why !== undefined) { first.failed.set(item, second.failed.get(item) ?? { ...why, why: `${why.why}; ${behind.model.name} was not asked about it, as that would pass the cost limit` }); }
        continue;
      }
      const answer = was === undefined ? now : settled(asked, was, now);
      first.failed.delete(item);
      answers.set(item, answer);
      if (!written.has(item.key)) { written.add(item.key); memory.keep(item, answer); }
    }
  }
  // it stopped as nothing worked: not so when the other model did it
  const stopped = first.stopped === 'error' && first.failed.size === 0 ? undefined : first.stopped;
  ctx.log.info('artifacts.eval', { fn: work.fn, items: open.length, cost: spent, rechecked, failed: first.failed.size, stopped: stopped ?? null });
  const done: EvalDone = { ...base, answers, failed: first.failed, left: first.left, rechecked, cost: spent, ...(passedOn === undefined ? {} : { passedOn }), ...(stopped === undefined ? {} : { stopped }), ...rest };
  if (first.stopped !== 'cost') { return done; }
  const left = estimate(unique([...first.left]), step, stronger?.step);
  const what = `${work.title}: the ${String(first.left.size)} left`;
  return { ...done, waiting: await wait(what, left, `It reached ${formatCost(cap)}, the most it may cost without asking: ${String(answers.size)} of ${String(many)} are answered and kept, and going on ${costWords(left, unpriced)}. It waits for the person to agree. Tell them and end your turn; once they agree it goes on with the rest.`) };
}

/** What is left after a sample, and what it should cost. */
function restOf(items: readonly Item[], step: Step, stronger: Step | undefined): { rest: { items: number; cost?: number } } {
  const cost = estimate(unique(items), step, stronger);
  return { rest: { items: items.length, ...(cost === undefined ? {} : { cost }) } };
}

/** The args of the run that goes on: its answers so far are used, so it isn't `fresh` again. */
function again(args: Json): Json {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) { return args; }
  const { fresh: _fresh, ...rest } = args;
  return rest;
}
