/**
 * The context sweep: a pass over groups that compares
 * items by meaning and proposes what to do. Nothing it finds applies by itself: every finding is a proposal whoever
 * decides it accepts whole, field by field, or edited first.
 *
 * **What it starts from**: the items of the groups asked for (and their sub-groups) that the person running it owns or
 * manages, changed since the group's last sweep (or in the last days asked for, or all), at most `max`.
 *
 * **What it compares each with**: its nearest items by meaning (`nearest`), that the person running it may see, by
 * the comparisons asked for: items of one owner, items of one group, a person's own items against shared ones, and
 * (only when asked) items across groups the person manages. Two people's personal items are never compared, and a
 * finding about a person's own item and a shared one touches only their own item: no finding ever shows one person's
 * private item to another (whoever may see a proposal must see every item it touches).
 *
 * **What it asks** (the sweep checks role, a decision model: fast typed yes/no answers; it falls back to the
 * Decisions role): per pair, the same question? answers that can't both be true? would a reader of one want the
 * other? Per item: does it answer several separate questions? would it fit better in a nearby group?
 *
 * **What it proposes**: `merge` (the sweep writing role, else the metadata role's model, writes one combined text
 * from both; the person sees both and the combined one and can edit it), `contradiction` or `supersede` (hide the
 * older), `link` (related), `split` (the writing model's parts), `move` (misfiled), `recheck` (its answer is due).
 *
 * **Too small to be useful** (no model needed, so every sweep looks): an item that is only a title or
 * heading, or has less real text than `FNLOOM_CONTEXT_MIN_CHARS` (`contextFit`), is proposed for merging into its nearest
 * neighbour it may be compared with (one made from the same resource first, then one whose words the hub may change):
 * its text added to the neighbour's when the neighbour's words can change, and it hidden. Never against a shared item
 * from a person's own (that would show one to the other's managers).
 *
 * A scheduled sweep (a group's `sweep.every`) runs for the group's managers: it compares only items inside the group.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  contextFit, crawlBatchSize, DEFAULT_CONTEXT_MIN_CHARS, defaultGroup, joinThinPieces, groupLineage, lastModifiedOf, levelReaches, liveStatus, QualifiedName, SWEEP_DEFAULT_COMPARISONS, SWEEP_FINDINGS, yesProbability,
  type ContextGroupId, type ContextGroupRecord, type ContextProposalRecord, type ContextRecord, type ContextSweepArgs, type DecisionQuestion, type LlmMessage, type ResolvedRole,
  type RoleModel, type SweepComparison, type SweepFinding, type SweepOptions, type SweepSummary,
  itemAttribution, itemShare, switchedOff,
} from '@fnloom/core';
import type { LlmGateway } from '../execution/index.ts';
import type { Search } from '../index/index.ts';
import type { Decider, DecisionModel } from '../models/index.ts';
import { itemForDecision, olderFirst } from '../questions/duplicates.ts';
import type { MetadataExtractor } from '../questions/metadata.ts';
import type { Asking } from '../resources/index.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { manages, maySee, ownGroup, owns, placed, textEditable, type OwnerAsker } from './rights.ts';
import { beforeOf, type ContextOwnership } from './service.ts';

/** The purpose the sweep's model calls are recorded with. */
export const SWEEP_PURPOSE = 'context-sweep';
/** One day. */
const DAY = 86_400_000;
/** How long a scheduled sweep may take, in all (ms). */
const SCHEDULED_WAIT = 30 * 60_000;
/** How often the schedule is looked at (ms). */
const SCHEDULE_TICK = 60 * 60_000;
/** The most nearby groups one item is asked about. */
const MOVE_CANDIDATES = 2;
/** A related link's weight. */
const RELATED_WEIGHT = 0.5;

/** What the sweep needs. */
export interface SweepDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  readonly owners: () => ContextOwnership;
  readonly search: () => Pick<Search, 'search'>;
  readonly decider: () => Pick<Decider, 'model' | 'ask'>;
  /** The sweep checks role's own model, when one is set (else the Decisions role's decides). */
  readonly checkChoice: () => Promise<RoleModel | undefined>;
  /** The sweep writing role's model (it falls back to the metadata role's), or undefined while there is none. */
  readonly writeModel: () => Promise<ResolvedRole | undefined>;
  readonly llm: () => Pick<LlmGateway, 'chat'>;
  /** The metadata extractor run with the writing model, for splits. */
  readonly splitter: () => Pick<MetadataExtractor, 'extract'>;
  readonly settings: { readonly nearest: number; readonly max: number; readonly minChars?: number };
}

/** A proposal offered, and whether it is new. */
type Offered = Awaited<ReturnType<ContextOwnership['offer']>>;

/** One pair compared: the two items, how, and how close. */
interface Pair {
  readonly a: ContextRecord;
  readonly b: ContextRecord;
  readonly how: SweepComparison;
  readonly similarity?: number;
}

/**
 * What the writing model is told for a merge. It reads nothing but this call, so it is told what the items are and
 * what a good combined text keeps. General on purpose: no subject matter.
 */
export const MERGE_INSTRUCTIONS = [
  'You combine two items of knowledge an AI agent harness keeps into one item.',
  '',
  'Each item is a short text that answers one question. Agents (models that can only call fns, the harness\'s word for its actions and lookups) read the items later to do their work; they never see this conversation. The two items you get were judged to answer the same question, so one combined item will replace both.',
  '',
  'Write the combined text:',
  '- Keep every fact, rule, number, name and date from both texts. Losing something either text says is the worst mistake.',
  '- Say each thing once: drop repeated words and sentences.',
  '- Never add facts, advice or opinions that are in neither text.',
  '- If the two texts disagree on something, keep both versions and say which text says which (the first text is older, the second newer).',
  '- Write plainly, in the language and voice the texts use, as short as keeping everything allows.',
  '',
  'Answer with the combined text alone: no title, no preface, no notes about what you did.',
].join('\n');

/** The two texts as the writing model reads them. */
export function mergePrompt(older: Pick<ContextRecord, 'decl'>, newer: Pick<ContextRecord, 'decl'>): string {
  const one = (record: Pick<ContextRecord, 'decl'>, label: string): string => [
    `${label} (title: ${record.decl.description}${record.decl.question === undefined ? '' : `; question: ${record.decl.question}`})`, record.decl.content ?? '',
  ].join('\n');
  return [one(older, 'First text, older'), '', one(newer, 'Second text, newer')].join('\n');
}

/** The pair questions the sweep asks. */
export function sweepPairQuestions(other: Pick<ContextRecord, 'name' | 'decl'>): { same: DecisionQuestion; disagree: DecisionQuestion; related: DecisionQuestion } {
  const b = `Item B:\n${itemForDecision(other)}`;
  return {
    same: { type: 'predicate', instructions: `${b}\n\nDo item A and item B answer the same question, so that one combined item would be enough (the same subject and the same need, even if worded differently)?` },
    disagree: { type: 'predicate', instructions: `${b}

Do item A and item B give different answers to the same question, so that they cannot both be true (one says X and the other says not X)? Answer no when they only add different details that can both hold.` },
    related: { type: 'predicate', instructions: `${b}

Are item A and item B about different questions that are closely related (the same subject, one detail adding to the other), so that someone reading item A would usually want item B as well?` },
  };
}

/** The per-item question: does it hold several separate questions? */
export const SPLIT_QUESTION: DecisionQuestion = {
  type: 'predicate',
  instructions: 'Does item A hold several separate pieces of knowledge that someone would look for separately, each making sense on its own (not one explanation, one list or one sequence of steps)?',
};

/** The per-item question for a nearby group. */
export function moveQuestion(home: Pick<ContextGroupRecord, 'name' | 'about'>, other: Pick<ContextGroupRecord, 'name' | 'about'>): DecisionQuestion {
  const words = (group: Pick<ContextGroupRecord, 'name' | 'about'>): string => `"${group.name}"${group.about === undefined ? '' : ` (${group.about})`}`;
  return { type: 'predicate', instructions: `Item A is kept in the group ${words(home)}. Would it clearly fit better in the group ${words(other)}?` };
}

/** The sweep's input: item A. */
function sweepInput(record: Pick<ContextRecord, 'name' | 'decl'>): string {
  return ['You look after the items of knowledge an AI assistant keeps. Each item answers one question. The questions ask about item A, and some compare it with another item B.', '', 'Item A:', itemForDecision(record)].join('\n');
}

/** The sweep. */
export class ContextSweeper {
  readonly #deps: SweepDeps;
  #timer: NodeJS.Timeout | undefined;
  #running = false;

  constructor(deps: SweepDeps) {
    this.#deps = deps;
  }

  /** Look at group schedules every hour. Returns the function that stops. */
  start(): () => void {
    this.#timer = setInterval(() => { void this.scheduled(AbortSignal.timeout(SCHEDULED_WAIT)).catch(() => undefined); }, SCHEDULE_TICK);
    this.#timer.unref();
    return () => { if (this.#timer !== undefined) clearInterval(this.#timer); this.#timer = undefined; };
  }

  /** Sweep every group whose schedule is due, for its managers (inside the group only). Returns how many ran. */
  async scheduled(signal: AbortSignal): Promise<number> {
    if (this.#running) return 0;
    this.#running = true;
    try {
      const now = this.#deps.clock();
      let ran = 0;
      for (const group of await allRows(this.#deps.store.table('contextGroups'))) {
        const every = group.sweep?.every;
        if (every === undefined || (group.sweep?.lastAt ?? 0) + every * DAY > now) continue;
        const owners = this.#deps.owners();
        await this.sweep({ groups: [group.id], ...group.sweep?.options }, { actor: owners.hubActor, admin: true }, signal, { inside: true })
          .catch((error: unknown) => { this.#deps.log.warn('context.sweep.failed', { group: group.id, error: error instanceof Error ? error.message : String(error) }); });
        ran += 1;
      }
      return ran;
    } finally {
      this.#running = false;
    }
  }

  /** `hub/ctx_sweep`: sweep groups now, as this person (or, `inside`, for a group's managers: inside it only). */
  async sweep(args: ContextSweepArgs, who: Asking, signal: AbortSignal, mode: { readonly inside?: boolean } = {}): Promise<SweepSummary> {
    const { clock, log } = this.#deps;
    const owners = this.#deps.owners();
    const asker = await owners.asker(who);
    const rows = await owners.rows();
    const groupOf = (id: ContextGroupId): ContextGroupRecord | undefined => rows.get(id) ?? defaultGroup(id, owners.hubActor);
    for (const id of args.groups) {
      if (groupOf(id) === undefined || asker.level(id) === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${id}`);
      if (!levelReaches(asker.level(id), 'manage') && !ownGroup(id, asker)) throw reject(403, 'NO_MANAGE', `only a manager of ${groupOf(id)?.name ?? id} can sweep it`);
    }
    const options = withDefaults(args, args.groups.length === 1 ? groupOf(args.groups[0] ?? '')?.sweep?.options : undefined, this.#deps.settings);
    const at = clock();
    const summary: { items: number; compared: number; proposed: Record<string, number>; proposals: ContextProposalRecord[]; cost: number; problem?: string } = { items: 0, compared: 0, proposed: {}, proposals: [], cost: 0 };
    // the groups swept, their sub-groups too
    const swept = new Set<ContextGroupId>();
    for (const row of [...rows.values()]) if (groupLineage(row.id, groupOf).some((id) => args.groups.includes(id))) swept.add(row.id);
    for (const id of args.groups) swept.add(id);
    const candidates = await this.#candidates([...swept], options, asker, (id) => rows.get(id)?.sweep?.lastAt, at);
    summary.items = candidates.length;
    const model = await this.#model();
    if ('problem' in model) summary.problem = model.problem;
    const seen = new Set<string>();
    const findings = new Set(options.findings);
    for (const record of candidates) {
      if (signal.aborted) { summary.problem = 'The sweep was stopped before it went through every item.'; break; }
      // due: no model needed
      if (findings.has('due') && record.validUntil !== undefined && record.validUntil < at) {
        await this.#keep(summary, await owners.offer({
          kind: 'recheck', about: [record], changes: [{ name: record.name, patch: { validUntil: null }, before: beforeOf(record, { validUntil: null }, owners.hubActor) }], by: asker.actor, sweep: true,
          reason: `Its answer was due to be checked again on ${new Date(record.validUntil).toISOString().slice(0, 10)}: confirm it (clears the date), edit it, or hide it.`,
        }, { quiet: true }));
      }
      // only a title, or too small to be useful: merge it into a neighbour (no model needed)
      await this.#keep(summary, await this.#thin(record, options, asker, mode.inside === true ? swept : undefined));
      if ('problem' in model) continue;
      const pairs = (await this.#pairs(record, options, asker, mode.inside === true ? swept : undefined)).filter((pair) => {
        const key = [pair.a.name, pair.b.name].sort().join('|');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      const moves = findings.has('misfiled') ? await this.#nearbyGroups(record, pairs, asker, groupOf) : [];
      const questions: Record<string, DecisionQuestion> = {};
      pairs.forEach((pair, index) => {
        const asked = sweepPairQuestions(pair.b);
        if (findings.has('duplicate')) questions[`same_${String(index)}`] = asked.same;
        if (findings.has('contradiction')) questions[`disagree_${String(index)}`] = asked.disagree;
        if (findings.has('related')) questions[`related_${String(index)}`] = asked.related;
      });
      if (findings.has('split') && textEditable(record) && record.split?.into === undefined) questions['split'] = SPLIT_QUESTION;
      const home = groupOf(placed(record, owners.hubActor).group);
      moves.forEach((group, index) => { if (home !== undefined) questions[`move_${String(index)}`] = moveQuestion(home, group); });
      if (Object.keys(questions).length === 0) continue;
      summary.compared += pairs.length;
      const decided = await this.#deps.decider().ask({
        input: sweepInput(record), questions, model: { ...model, maxQuestions: crawlBatchSize(model.maxQuestions) }, site: { purpose: SWEEP_PURPOSE, attribution: itemAttribution(record, 'sweep-check', { actor: asker.actor }) }, signal,
      });
      summary.cost += decided.cost;
      const yes = (key: string): number => yesProbability(decided.answers[key]);
      for (const [index, pair] of pairs.entries()) {
        const same = yes(`same_${String(index)}`);
        const disagree = yes(`disagree_${String(index)}`);
        const related = yes(`related_${String(index)}`);
        const evidence = { ...(pair.similarity === undefined ? {} : { similarity: pair.similarity }), answers: { same, disagree, related }, model: model.model };
        // answers that can't both be true are never merged into one text: settling which holds comes first
        if (disagree >= model.threshold) await this.#keep(summary, await this.#contradiction(pair, evidence, asker));
        // the same question, or only related: whichever the model is surer of
        else if (same >= model.threshold && same >= related) await this.#keep(summary, await this.#merge(pair, evidence, asker, signal, summary));
        else if (related >= model.threshold) await this.#keep(summary, await this.#link(pair, evidence, asker));
      }
      if (yes('split') >= model.threshold) await this.#keep(summary, await this.#split(record, asker, signal, summary));
      for (const [index, group] of moves.entries()) {
        const fit = yes(`move_${String(index)}`);
        if (fit < model.threshold) continue;
        await this.#keep(summary, await owners.offer({
          kind: 'move', about: [record], changes: [{ name: record.name, patch: { group: group.id }, before: beforeOf(record, { group: group.id }, owners.hubActor) }], by: asker.actor, sweep: true,
          reason: `It reads as if it belongs in "${group.name}" rather than "${home?.name ?? ''}".`, evidence: { answers: { fit }, model: model.model },
        }, { quiet: true }));
        break;
      }
    }
    await owners.tellDeciders(summary.proposals);
    const result: SweepSummary = {
      at, by: who.actor, groups: [...args.groups], items: summary.items, compared: summary.compared, proposed: summary.proposed,
      proposals: summary.proposals.map((one) => one.id), cost: summary.cost, ...(summary.problem === undefined ? {} : { problem: summary.problem }),
    };
    for (const id of args.groups) {
      const group = groupOf(id);
      await owners.recordSweep(id, { ...(group?.sweep ?? { options: {} }), lastAt: at, last: result });
    }
    log.info('context.sweep.done', { groups: args.groups.length, items: result.items, compared: result.compared, proposals: result.proposals.length, cost: result.cost, by: who.actor });
    return result;
  }

  /** The sweep's decision model: the sweep checks role's, else the Decisions role's. */
  async #model(): Promise<DecisionModel | { readonly problem: string }> {
    const choice = await this.#deps.checkChoice();
    const model = await this.#deps.decider().model(choice);
    return 'problem' in model ? { problem: `No decision model can be used for the sweep: ${model.problem}` } : model;
  }

  /** Count a proposal made now (one given back as made before is not counted). */
  async #keep(summary: { proposed: Record<string, number>; proposals: ContextProposalRecord[] }, offered: Offered | undefined): Promise<void> {
    if (offered?.made !== true || summary.proposals.some((one) => one.id === offered.proposal.id)) return Promise.resolve();
    summary.proposals.push(offered.proposal);
    summary.proposed[offered.proposal.kind] = (summary.proposed[offered.proposal.kind] ?? 0) + 1;
    return Promise.resolve();
  }

  /** The items a sweep starts from: in the groups, owned or managed by the person, in use, changed in the window. */
  async #candidates(groups: readonly ContextGroupId[], options: Pick<FullSweepOptions, 'since' | 'max'>, asker: OwnerAsker, lastAt: (id: ContextGroupId) => number | undefined, now: number): Promise<ContextRecord[]> {
    const out: ContextRecord[] = [];
    for (const group of groups) {
      const since = options.since === 'all' ? 0 : options.since === 'last' ? lastAt(group) ?? 0 : now - options.since.days * DAY;
      for (const record of await allRows(this.#deps.store.table('context'), { where: { group } })) {
        if (switchedOff(record) || !(liveStatus(record.status) || record.status === 'pending_approval')) continue;
        if (!maySee(record, asker) || !(owns(record, asker) || manages(record, asker))) continue;
        if (Math.max(lastModifiedOf(record), record.updatedAt) < since) continue;
        out.push(record);
      }
    }
    return out.sort((a, b) => lastModifiedOf(b) - lastModifiedOf(a)).slice(0, options.max);
  }

  /** One item's nearest items it may be compared with, and how. */
  async #pairs(record: ContextRecord, options: Pick<FullSweepOptions, 'compare' | 'nearest'>, asker: OwnerAsker, inside: ReadonlySet<ContextGroupId> | undefined): Promise<Pair[]> {
    const { store } = this.#deps;
    const owners = this.#deps.owners();
    const rows = await owners.rows();
    const text = record.decl.question ?? `${record.decl.description}\n${record.decl.content ?? ''}`.slice(0, 2_000);
    const pairs: Pair[] = [];
    const compare = new Set(options.compare);
    await this.#deps.search().search({
      text, kinds: ['context'], limit: options.nearest, match: 'semantic', lane: 'background',
      keep: async (hit) => {
        const name = QualifiedName.safeParse(hit.key);
        if (!name.success || name.data === record.name) return false;
        const other = await store.table('context').get(name.data);
        if (other === undefined || switchedOff(other) || !(liveStatus(other.status) || other.status === 'pending_approval')) return false;
        if (other.split?.from === record.name || record.split?.from === other.name || (record.notDuplicates ?? []).includes(other.name)) return false;
        // what the person running it may see, and (for a group's own sweep) inside the group only
        if (!maySee(other, asker) || (inside !== undefined && !inside.has(placed(other, owners.hubActor).group))) return false;
        const how = comparison(record, other, owners, rows, asker, compare);
        if (how === undefined) return false;
        pairs.push({ a: record, b: other, how, ...(hit.similarity === undefined ? {} : { similarity: Math.max(0, Math.min(1, hit.similarity)) }) });
        return true;
      },
    });
    return pairs;
  }

  /** A proposal to merge an item that is only a title or too small to be useful into a neighbour, or undefined when it fits. */
  async #thin(record: ContextRecord, options: Pick<FullSweepOptions, 'compare' | 'nearest'>, asker: OwnerAsker, inside: ReadonlySet<ContextGroupId> | undefined): Promise<Offered | undefined> {
    // an item with no text of its own (dynamic context, or one not filled yet) is not judged by its text
    if (record.decl.content === undefined) return undefined;
    const fit = contextFit({ title: record.decl.description, question: record.decl.question, content: record.decl.content, source: record.name }, { minChars: this.#deps.settings.minChars ?? DEFAULT_CONTEXT_MIN_CHARS });
    if (fit.fits || !fit.problems.some((problem) => problem === 'empty' || problem === 'title-only' || problem === 'too-small')) return undefined;
    const pairs = (await this.#pairs(record, options, asker, inside)).filter((pair) => pair.how !== 'own_vs_shared');
    const fromResource = (other: ContextRecord): boolean => record.origin?.type === 'resource' && other.origin?.type === 'resource' && other.origin.uri === record.origin.uri;
    const pair = pairs.find((one) => fromResource(one.b)) ?? pairs.find((one) => textEditable(one.b)) ?? pairs[0];
    if (pair === undefined) return undefined;
    const owners = this.#deps.owners();
    const hub = owners.hubActor;
    const keep = pair.b;
    const words = (record.decl.content ?? '').trim();
    const text = textEditable(keep) && fit.problems.includes('too-small') && words !== '' ? `${(keep.decl.content ?? '').trimEnd()}\n\n${words}` : undefined;
    const changes = [
      ...(text === undefined ? [] : [{ name: keep.name, patch: { text }, before: beforeOf(keep, { text }, hub) }]),
      { name: record.name, patch: { status: 'hidden' as const }, before: beforeOf(record, { status: 'hidden' }, hub) },
    ];
    const remake = keep.origin?.type === 'resource' ? ` Making context from ${keep.origin.uri} again joins small sections to their neighbours.` : '';
    return owners.offer({
      kind: 'merge', about: [record, keep], changes, merge: { keep: keep.name, drop: record.name }, by: asker.actor, sweep: true,
      evidence: pair.similarity === undefined ? {} : { similarity: pair.similarity },
      reason: `${fit.reason} Merge it into "${keep.decl.description}"${text === undefined ? '' : ' (its text added at the end)'} and hide it.${remake}`,
    }, { quiet: true });
  }

  /** The groups an item's neighbours live in that its owner could move it to (not its own), at most two. */
  async #nearbyGroups(record: ContextRecord, pairs: readonly Pair[], asker: OwnerAsker, groupOf: (id: ContextGroupId) => ContextGroupRecord | undefined): Promise<ContextGroupRecord[]> {
    const owners = this.#deps.owners();
    const home = placed(record, owners.hubActor).group;
    const out: ContextGroupRecord[] = [];
    for (const pair of pairs) {
      const id = placed(pair.b, owners.hubActor).group;
      const group = groupOf(id);
      if (id === home || group === undefined || out.some((one) => one.id === id) || id.startsWith('systems')) continue;
      if (!(asker.admin || levelReaches(asker.level(id), 'add') || ownGroup(id, asker))) continue;
      out.push(group);
      if (out.length >= MOVE_CANDIDATES) break;
    }
    return Promise.resolve(out);
  }

  /**
   * A duplicate: one combined text for the newer item, the older hidden (links move on accepting). Against a shared
   * item, only the person's own goes (hidden), and the shared one keeps its words.
   */
  async #merge(pair: Pair, evidence: ContextProposalRecord['evidence'], asker: OwnerAsker, signal: AbortSignal, summary: { cost: number }): Promise<Offered> {
    const owners = this.#deps.owners();
    const rows = await owners.rows();
    const hub = owners.hubActor;
    if (pair.how === 'own_vs_shared') {
      const own = owners.personalOf(pair.a, rows) !== undefined ? pair.a : pair.b;
      const shared = own === pair.a ? pair.b : pair.a;
      return owners.offer({
        kind: 'merge', about: [own], changes: [{ name: own.name, patch: { status: 'hidden' }, before: beforeOf(own, { status: 'hidden' }, hub) }],
        merge: { keep: shared.name, drop: own.name }, by: asker.actor, sweep: true, evidence: evidence ?? {},
        reason: `Your item "${own.decl.description}" says the same as the shared "${shared.decl.description}": hide yours and use the shared one.`,
      }, { quiet: true });
    }
    const [older, newer] = olderFirst(pair.a, pair.b);
    const combined = textEditable(newer) ? await this.#combine(older, newer, signal, summary) : undefined;
    const changes = [
      ...(combined === undefined ? [] : [{ name: newer.name, patch: { text: combined }, before: beforeOf(newer, { text: combined }, hub) }]),
      { name: older.name, patch: { status: 'hidden' as const }, before: beforeOf(older, { status: 'hidden' }, hub) },
    ];
    return owners.offer({
      kind: 'merge', about: [newer, older], changes, merge: { keep: newer.name, drop: older.name }, by: asker.actor, sweep: true, evidence: evidence ?? {},
      reason: combined === undefined
        ? `"${older.decl.description}" says the same as "${newer.decl.description}": hide the older one.`
        : `"${older.decl.description}" and "${newer.decl.description}" answer the same question: one combined text, the older one hidden.`,
    }, { quiet: true });
  }

  /** The writing model's one text from two (undefined without a writing model, or when it gives nothing). */
  async #combine(older: ContextRecord, newer: ContextRecord, signal: AbortSignal, summary: { cost: number }): Promise<string | undefined> {
    const model = await this.#deps.writeModel();
    if (model === undefined) return undefined;
    const messages: LlmMessage[] = [{ role: 'system', content: MERGE_INSTRUCTIONS }, { role: 'user', content: mergePrompt(older, newer) }];
    try {
      const site = { purpose: SWEEP_PURPOSE, attribution: itemAttribution(newer, 'sweep-write'), shares: [itemShare(older, older.decl.content?.length ?? 1), itemShare(newer, newer.decl.content?.length ?? 1)] };
      const answer = await this.#deps.llm().chat({ request: { messages }, model: { model: model.model }, provider: model.provider }, site, signal);
      summary.cost += answer.cost;
      const text = answer.value.trim();
      return text === '' ? undefined : text;
    } catch (error) {
      this.#deps.log.warn('context.sweep.merge-text-failed', { a: older.name, b: newer.name, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  /** Two answers that can't both be true: hide the older (one person's: it replaces; against shared: only theirs). */
  async #contradiction(pair: Pair, evidence: ContextProposalRecord['evidence'], asker: OwnerAsker): Promise<Offered> {
    const owners = this.#deps.owners();
    const rows = await owners.rows();
    const hub = owners.hubActor;
    if (pair.how === 'own_vs_shared') {
      const own = owners.personalOf(pair.a, rows) !== undefined ? pair.a : pair.b;
      const shared = own === pair.a ? pair.b : pair.a;
      return owners.offer({
        kind: 'contradiction', about: [own], changes: [{ name: own.name, patch: { status: 'hidden' }, before: beforeOf(own, { status: 'hidden' }, hub) }],
        by: asker.actor, sweep: true, evidence: evidence ?? {},
        reason: `Your item "${own.decl.description}" differs from the shared "${shared.decl.description}": hide yours, edit it, or reject to keep both.`,
      }, { quiet: true });
    }
    const [older, newer] = olderFirst(pair.a, pair.b);
    const personal = owners.personalOf(older, rows);
    const kind = personal !== undefined && personal === owners.personalOf(newer, rows) ? 'supersede' : 'contradiction';
    return owners.offer({
      kind, about: [older, newer], changes: [{ name: older.name, patch: { status: 'hidden' }, before: beforeOf(older, { status: 'hidden' }, hub) }],
      by: asker.actor, sweep: true, evidence: evidence ?? {},
      reason: `"${older.decl.description}" and the newer "${newer.decl.description}" can't both be true: hide the older, edit one of them, or reject to keep both.`,
    }, { quiet: true });
  }

  /** Related, not the same: a related link from the item (from a person's own item to the shared one). */
  async #link(pair: Pair, evidence: ContextProposalRecord['evidence'], asker: OwnerAsker): Promise<Offered> {
    const owners = this.#deps.owners();
    const rows = await owners.rows();
    const from = pair.how === 'own_vs_shared' && owners.personalOf(pair.a, rows) === undefined ? pair.b : pair.a;
    const to = from === pair.a ? pair.b : pair.a;
    const patch = { link: { to: to.name, relation: 'related' as const, weight: RELATED_WEIGHT } };
    return owners.offer({
      kind: 'link', about: [from], changes: [{ name: from.name, patch, before: {} }], by: asker.actor, sweep: true, evidence: evidence ?? {},
      reason: `Someone reading "${from.decl.description}" would usually want "${to.decl.description}" as well.`,
    }, { quiet: true });
  }

  /** Several questions in one item: the writing model's parts, as a split. */
  async #split(record: ContextRecord, asker: OwnerAsker, signal: AbortSignal, _summary: { cost: number }): Promise<Offered | undefined> {
    try {
      const extraction = await this.#deps.splitter().extract(record, signal);
      if (extraction.questions.length < 2) return undefined;
      const found = extraction.questions.map((one) => ({ title: one.question, text: one.answer === '' ? (record.decl.content ?? '') : one.answer, question: one.question, when: one.when }));
      // a part too small to stand alone joins its neighbour; one part left is no split
      const minChars = this.#deps.settings.minChars ?? DEFAULT_CONTEXT_MIN_CHARS;
      const parts = joinThinPieces(found, (part) => contextFit({ title: part.title, question: part.question, content: part.text, source: record.name }, { minChars }).fits,
        (kept, thin, after) => ({ ...kept, text: after ? `${kept.text.trimEnd()}\n\n${thin.text}` : `${thin.text.trimEnd()}\n\n${kept.text}` }));
      if (parts.length < 2) return undefined;
      return await this.#deps.owners().offerSplit(record, parts, extraction.model, { sweep: true, by: asker.actor });
    } catch (error) {
      this.#deps.log.warn('context.sweep.split-failed', { name: record.name, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }
}

/** A sweep's options with every gap filled. */
export interface FullSweepOptions {
  readonly compare: readonly SweepComparison[];
  readonly findings: readonly SweepFinding[];
  readonly since: NonNullable<SweepOptions['since']>;
  readonly nearest: number;
  readonly max: number;
}

/** A sweep's options with every gap filled: the run's, else the group's, else the defaults. */
export function withDefaults(args: SweepOptions, group: SweepOptions | undefined, settings: { readonly nearest: number; readonly max: number }): FullSweepOptions {
  return {
    compare: args.compare ?? group?.compare ?? [...SWEEP_DEFAULT_COMPARISONS],
    findings: args.findings ?? group?.findings ?? [...SWEEP_FINDINGS],
    since: args.since ?? group?.since ?? 'last',
    nearest: args.nearest ?? group?.nearest ?? settings.nearest,
    max: args.max ?? group?.max ?? settings.max,
  };
}

/**
 * How two items may be compared, by the comparisons allowed, or undefined: never two people's personal items; one
 * person's own items (`same_owner`); one group's (`same_group`); a person's own against a shared one
 * (`own_vs_shared`); else items of two groups the person manages (`across_groups`).
 */
export function comparison(a: ContextRecord, b: ContextRecord, owners: Pick<ContextOwnership, 'personalOf' | 'hubActor'>, rows: ReadonlyMap<ContextGroupId, ContextGroupRecord>, asker: OwnerAsker, allowed: ReadonlySet<SweepComparison>): SweepComparison | undefined {
  const pa = owners.personalOf(a, rows);
  const pb = owners.personalOf(b, rows);
  if (pa !== undefined && pb !== undefined && pa !== pb) return undefined;
  const placeA = placed(a, owners.hubActor);
  const placeB = placed(b, owners.hubActor);
  if (allowed.has('same_owner') && placeA.owner === placeB.owner && placeA.owner !== owners.hubActor) return 'same_owner';
  if (allowed.has('same_group') && placeA.group === placeB.group) return 'same_group';
  if ((pa === undefined) !== (pb === undefined)) return allowed.has('own_vs_shared') ? 'own_vs_shared' : undefined;
  if (allowed.has('across_groups') && manages(a, asker) && manages(b, asker)) return 'across_groups';
  return undefined;
}

export type { SweepFinding };
