/**
 * Approving a plan (`hub/ctx_plan_approve`): what its research staged becomes context, the plan's other implied changes
 * are made, and everything is linked to the plan, so carrying the plan out (or trying again) reads the same context.
 * It runs as the person, in one run, and every write to context goes through context owners (`persist`, with the run),
 * so undoing the run puts every item back; the plan's own changes are put back by `undo` (`PlanApproveUndo`).
 *
 * 1. **Select**: `all: 'new'` takes every new item, `all: 'all'` every staged item with its choice (its notes', else
 *    `defaultApproveChoice`), `items` each with its own. An item already decided, or no longer staged, is skipped.
 * 2. **Re-check** an item staged longer ago than the plan agent's `recheckDays`: each web page or file it cites is read
 *    again as the person (quietly: a read that would need an approval counts as changed), and the item is checked
 *    against context again. One whose source or class changed waits (`rechecked`, with the diff kept in its notes)
 *    until the person confirms it (`confirm`), which skips the re-check.
 * 3. **Apply** each choice:
 *    - `add`: staged → `active`; when the target group's rules make the person's call wait (a model's call outside the
 *      person's own groups) it is `pending_approval` and the group's managers are told.
 *    - `keep_both`: added, with a `related` link to the item it matched.
 *    - `use_new`: added, and the item it matched is hidden ("Replaced by …"), or a proposal to hide it is made when the
 *      person may not hide it themselves.
 *    - `keep_old` / `discard`: the staged item is hidden with why.
 *    Every existing item it matched that the person can see is linked to the plan as `existing`.
 * 4. **Implied changes**: a question for research (`askedBy: research`) an added item informs is answered ("Found: …");
 *    answered questions are linked (`question`); the plan's summary item `hub/plan.p-<hash of the run>` is written in
 *    the target group (what was decided and ruled out, the context found and relied on, the sources), linking to and
 *    offering every item of the plan (`decl.links`, `decl.choices`, so `hub/ctx_crawl` walks from it); `plan.approved`
 *    is set.
 */
import type { Logger } from '@ayepi/log';
import {
  ContextDecl, ContextNotes, contextAnswered, DAY_MS, defaultApproveChoice, planAnswered, planMarkdown, PLAN_SEARCH_ROLES, qualify, splitName, withStatus,
  type ActorId, type ContextPlan, type Json, type ContextRecord, type PlanAgentDef, type PlanApproveApplied, type PlanApproveArgs, type PlanApproveChoice, type PlanApproveResult,
  type PlanApproveUndo, type PlanLinkRole, type PlanRechecked, type PlanStaged, type PlanStagedState, type Provenance, type QualifiedName, type Run, type RunId, type StagedCheck,
  type UndoOutcome,
} from '@fnloom/core';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import type { ContextOwnership } from '../context-owners/service.ts';
import { sha256Hex } from '../link/keys.ts';
import type { Asking } from '../resources/index.ts';
import { estimateTokens } from '../resources/rules.ts';
import { allRows } from '../store/rows.ts';
import type { HubStore } from '../store/index.ts';
import { metadataHash } from './pending.ts';
import { PLAN_TAG } from './planner.ts';
import type { ContextPlans } from './plans.ts';
import { STAGED_TAG } from './staging.ts';
import { UniquenessUnavailable, type StagedUniqueness } from './uniqueness.ts';

/** The local-name prefix of a plan's summary item (`hub/plan.p-1a2b3c4d`). */
export const PLAN_SUMMARY_PREFIX = 'plan.p-';

/** The tag a plan's summary item carries beside the plans' own. */
export const PLAN_SUMMARY_TAG = 'plan-summary';

/** The metadata model a plan's summary item is said to be written by (the metadata job leaves its question and when). */
const SUMMARY_WRITER = 'plan-approve';

/** The roles a plan's summary item links to: those a search within the plan finds. */
const SUMMARY_ROLES: ReadonlySet<PlanLinkRole> = new Set(PLAN_SEARCH_ROLES);

/** The most characters of a re-check's diff. */
const DIFF_MAX = 10_000;

/** The most lines the diff compares line by line (beyond, each side's lines missing from the other). */
const DIFF_LINES = 2_000;

/** A plan's summary item: named from its plan run, so approving again rewrites the same item. */
export function planSummaryName(plan: RunId): QualifiedName {
  return qualify('hub', `${PLAN_SUMMARY_PREFIX}${sha256Hex(plan).slice(0, 8)}`);
}

/** Whether an item is a plan's summary item. */
export function planSummary(name: QualifiedName): boolean {
  const { system, local } = splitName(name);
  return system === 'hub' && local.startsWith(PLAN_SUMMARY_PREFIX);
}

/** Read a cited run's fn again with the same args, as the person, quietly (refused when it would need an approval). */
export type Reread = (run: Run, signal: AbortSignal) => Promise<Json>;

/** What approving needs. */
export interface PlanApprovalDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  readonly owners: () => Pick<ContextOwnership, 'persist' | 'placeNew' | 'hideOrPropose' | 'tellManagers' | 'sees'>;
  readonly plans: () => Pick<ContextPlans, 'read' | 'updatePlan' | 'answer'>;
  readonly uniqueness: () => Pick<StagedUniqueness, 'check'>;
  /** The plan agent's settings now (its `recheckDays`, and how the check rates). */
  readonly def: () => Promise<PlanAgentDef>;
}

/** How one approval runs: its run (every change is filed under it), its signal, and how cited sources are read again. */
export interface ApproveOptions {
  readonly run: RunId;
  readonly signal: AbortSignal;
  readonly reread?: Reread | undefined;
  readonly onCost?: (cost: number) => void;
}

/** One item to decide: its plan entry, its record now, and its choice. */
interface Selected {
  readonly entry: PlanStaged;
  readonly record: ContextRecord;
  choice: PlanApproveChoice;
  /** Whether the person gave the choice (else it follows the class, which a re-check may change). */
  readonly given: boolean;
}

/** What a re-check found for one item. */
interface Recheck {
  readonly changed: boolean;
  readonly diff?: string | undefined;
  readonly check?: StagedCheck | undefined;
}

/** A run's text to compare: a string result as it is, the text field of an object, else its JSON; a file's cited lines only. */
export function sourceText(result: Json | undefined, lines?: readonly [number, number]): string {
  const text = textOf(result);
  if (lines === undefined) return text;
  return text.split('\n').slice(Math.max(0, lines[0] - 1), lines[1]).join('\n');
}

function textOf(result: Json | undefined): string {
  if (result === undefined || result === null) return '';
  if (typeof result === 'string') return result;
  if (typeof result === 'object' && !Array.isArray(result)) {
    for (const field of ['text', 'content', 'markdown', 'body']) {
      const value = result[field];
      if (typeof value === 'string') return value;
    }
  }
  return JSON.stringify(result);
}

/** The lines that differ between two texts, `- ` removed and `+ ` added, in order (at most `DIFF_MAX` characters). */
export function lineDiff(before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  const out: string[] = [];
  if (a.length > DIFF_LINES || b.length > DIFF_LINES) {
    const inB = new Set(b);
    const inA = new Set(a);
    out.push(...a.filter((line) => !inB.has(line)).map((line) => `- ${line}`), ...b.filter((line) => !inA.has(line)).map((line) => `+ ${line}`));
  } else {
    // longest common subsequence, then walk it
    const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i -= 1) {
      const row = table[i] ?? [];
      const next = table[i + 1] ?? [];
      for (let j = b.length - 1; j >= 0; j -= 1) row[j] = a[i] === b[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0);
    }
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { i += 1; j += 1; continue; }
      if (j < b.length && (i >= a.length || (table[i]?.[j + 1] ?? 0) >= (table[i + 1]?.[j] ?? 0))) { out.push(`+ ${b[j] ?? ''}`); j += 1; continue; }
      out.push(`- ${a[i] ?? ''}`);
      i += 1;
    }
  }
  const text = out.join('\n');
  return text.length > DIFF_MAX ? `${text.slice(0, DIFF_MAX - 1)}…` : text;
}

/** Plan approval and its undo. */
export class PlanApproval {
  readonly #deps: PlanApprovalDeps;

  constructor(deps: PlanApprovalDeps) {
    this.#deps = deps;
  }

  /**
   * Approve a plan's staged context. `who` holds the rights the writes go with (a person's own call has no run there; a
   * model's call carries its run, so its adds outside the person's own groups wait for a manager); `options.run` files
   * every change. Gives the result, and how to undo it.
   */
  async approve(args: PlanApproveArgs, who: Asking, options: ApproveOptions): Promise<{ readonly result: PlanApproveResult; readonly undo: PlanApproveUndo }> {
    const { store, clock } = this.#deps;
    const owners = this.#deps.owners();
    const { plan } = await this.#deps.plans().read(args.run);
    const def = await this.#deps.def();
    const result: PlanApproveResult = { run: args.run, applied: [], pending: [], rechecked: [], skipped: [], answered: [], planItem: planSummaryName(args.run), links: [] };
    const undo: PlanApproveUndo = { run: options.run, plan: args.run, states: [], links: [], answered: [], ...(plan.approved === undefined ? {} : { approved: plan.approved }) };
    const linksBefore = new Map<QualifiedName, PlanLinkRole | undefined>();
    const at = clock();

    // 1. select
    const selected = await this.#select(plan, args, result);
    // the target group's rules first: a group the person can't add to refuses before anything is written
    const target = selected[0]?.record.group ?? plan.target;
    const place = await owners.placeNew({ group: target }, who);

    // 2. re-check stale items (not those the person confirms)
    const confirm = new Set(args.confirm ?? []);
    const stale = selected.filter((one) => !confirm.has(one.entry.name) && at - one.entry.stagedAt > def.recheckDays * DAY_MS);
    const checks = await this.#recheck(stale, who, def, options);
    const changed = new Map<QualifiedName, Partial<PlanStaged>>();
    const ready: Selected[] = [];
    for (const one of selected) {
      const found = checks.get(one.entry.name);
      if (found === undefined) { ready.push(one); continue; }
      const kind = found.check?.class ?? one.entry.class;
      const moved = kind !== one.entry.class;
      const anything = found.changed || moved;
      await this.#keepRecheck(one.entry.name, args.run, found, anything, who.actor, at);
      changed.set(one.entry.name, { recheck: { at, changed: anything }, ...(found.check === undefined ? {} : { class: found.check.class, matches: found.check.matches }) });
      const line: PlanRechecked = { name: one.entry.name, changed: anything, ...(found.diff === undefined ? {} : { diff: found.diff }), ...(moved ? { class: kind } : {}), applied: !anything };
      result.rechecked.push(line);
      if (anything) continue;
      ready.push(one);
    }

    // 3. apply
    const link = async (item: QualifiedName, role: PlanLinkRole): Promise<void> => {
      const table = store.table('planLinks');
      const before = await table.get({ plan: args.run, item });
      if (!linksBefore.has(item)) linksBefore.set(item, before?.role);
      // an item replaced stays replaced when another staged item only relies on it
      if (before?.role === 'replaced' && role === 'existing') return;
      await table.put({ plan: args.run, item, role, at, by: who.actor });
    };
    for (const one of ready) {
      const entryNow = { ...one.entry, ...(changed.get(one.entry.name) ?? {}) };
      const choice = one.given ? one.choice : defaultApproveChoice(entryNow.class);
      const applied = await this.#apply({ ...one, entry: entryNow, choice }, place.pending, who, options.run, args.run, link);
      result.applied.push(applied);
      if (applied.state === 'pending_group') result.pending.push(applied.name);
      undo.states.push({ name: one.entry.name, state: one.entry.state });
      changed.set(one.entry.name, { ...(changed.get(one.entry.name) ?? {}), state: applied.state });
    }
    // re-checked items keep their new class and the check's flag
    await this.#deps.plans().updatePlan(args.run, who.actor, (current) => ({
      ...current, staged: current.staged.map((entry) => { const patch = changed.get(entry.name); return patch === undefined ? entry : { ...entry, ...patch }; }),
    }));

    // 4. implied changes: research questions answered by what was added
    const answers = this.#answers(plan, result.applied);
    if (answers.length > 0) {
      const answered = await this.#deps.plans().answer({ run: args.run, answers }, { actor: who.actor });
      const done = new Set(answered.skipped.map((one) => one.question));
      for (const answer of answers) if (!done.has(answer.question)) { result.answered.push(answer.question); undo.answered.push(answer.question); }
    }
    const { plan: now } = await this.#deps.plans().read(args.run);
    for (const question of now.questions) if (planAnswered(question) && question.status === 'active') await link(question.name, 'question');
    const summary = await this.#summary(now, args.run, plan.target ?? target, who, options.run);
    await link(summary.name, 'summary');
    await this.#deps.plans().updatePlan(args.run, who.actor, (current) => ({ ...current, approved: { at, by: who.actor, item: summary.name } }));

    const links = await allRows(store.table('planLinks'), { where: { plan: args.run } });
    result.links = links.map((row) => ({ item: row.item, role: row.role }));
    undo.links = [...linksBefore].map(([item, role]) => ({ item, ...(role === undefined ? {} : { role }) }));
    this.#deps.log.info('context.plan.approved', {
      plan: args.run, run: options.run, applied: result.applied.length, pending: result.pending.length, rechecked: result.rechecked.length, skipped: result.skipped.length, by: who.actor,
    });
    return { result, undo };
  }

  /** Undo an approval: the context history puts every item back (`undoRun`, by the caller), then the plan's own changes go back here. */
  async undo(payload: PlanApproveUndo, by: ActorId): Promise<UndoOutcome> {
    const table = this.#deps.store.table('planLinks');
    const at = this.#deps.clock();
    for (const one of payload.links) {
      if (one.role === undefined) await table.remove({ plan: payload.plan, item: one.item });
      else await table.put({ plan: payload.plan, item: one.item, role: one.role, at, by });
    }
    if (payload.answered.length > 0) {
      await this.#deps.plans().answer({ run: payload.plan, answers: payload.answered.map((question) => ({ question, picked: [] })) }, { actor: by });
    }
    const states = new Map(payload.states.map((one) => [one.name, one.state]));
    await this.#deps.plans().updatePlan(payload.plan, by, (current) => {
      const { approved: _approved, ...rest } = current;
      return {
        ...rest, ...(payload.approved === undefined ? {} : { approved: payload.approved }),
        staged: current.staged.map((entry) => { const state = states.get(entry.name); return state === undefined ? entry : { ...entry, state }; }),
      };
    });
    return { status: 'undone', summary: `Plan approval undone: ${String(payload.states.length)} staged ${payload.states.length === 1 ? 'item' : 'items'} back to waiting` };
  }

  /** The items to decide, each with its choice; what can't be decided goes to `skipped`. */
  async #select(plan: ContextPlan, args: PlanApproveArgs, result: PlanApproveResult): Promise<Selected[]> {
    const byName = new Map(plan.staged.map((entry) => [entry.name, entry]));
    const wanted = new Map<QualifiedName, { readonly choice?: PlanApproveChoice | undefined }>();
    if (args.all !== undefined) {
      for (const entry of plan.staged) if (entry.state === 'staged' && (args.all === 'all' || entry.class === 'new')) wanted.set(entry.name, {});
    }
    for (const item of args.items ?? []) wanted.set(item.name, { choice: item.choice });
    const out: Selected[] = [];
    for (const [name, { choice }] of wanted) {
      const entry = byName.get(name);
      if (entry === undefined) { result.skipped.push({ name, reason: 'it is not context this plan staged' }); continue; }
      if (entry.state !== 'staged') { result.skipped.push({ name, reason: `it was decided already (${entry.state})` }); continue; }
      const record = await this.#deps.store.table('context').get(name);
      if (record === undefined) { result.skipped.push({ name, reason: 'it is gone' }); continue; }
      if (record.status !== 'staged') { result.skipped.push({ name, reason: record.status === 'hidden' ? 'a person hid it' : `it is ${record.status}, not staged` }); continue; }
      const noted = (await this.#deps.store.table('contextNotes').get(name))?.notes.staged?.choice;
      const given = choice ?? noted;
      out.push({ entry, record, choice: given ?? defaultApproveChoice(entry.class), given: given !== undefined });
    }
    return out;
  }

  /** Read each stale item's web pages and files again and check it against context again. */
  async #recheck(items: readonly Selected[], who: Asking, def: PlanAgentDef, options: ApproveOptions): Promise<Map<QualifiedName, Recheck>> {
    const out = new Map<QualifiedName, Recheck>();
    if (items.length === 0) return out;
    let checks = new Map<QualifiedName, StagedCheck>();
    try {
      checks = await this.#deps.uniqueness().check(items.map((one) => one.record), who, {
        check: def.check, nearest: def.nearest, signal: options.signal, run: options.run, ...(options.onCost === undefined ? {} : { onCost: options.onCost }),
      });
    } catch (error) {
      // with no model to check with, the class stays as it was; the sources are still read again
      if (!(error instanceof UniquenessUnavailable)) throw error;
    }
    for (const one of items) {
      const diffs: string[] = [];
      const sources = one.record.origin?.type === 'plan' ? one.record.origin.sources : one.entry.sources;
      for (const source of sources) {
        const diff = await this.#reread(source, options);
        if (diff !== undefined) diffs.push(diff);
      }
      out.set(one.entry.name, { changed: diffs.length > 0, ...(diffs.length === 0 ? {} : { diff: lineDiffCap(diffs.join('\n\n')) }), check: checks.get(one.entry.name) });
    }
    return out;
  }

  /** One source read again: undefined when it reads the same, else what changed (or why it couldn't be read). */
  async #reread(source: Provenance, options: ApproveOptions): Promise<string | undefined> {
    if (source.type !== 'url' && source.type !== 'file') return undefined;
    const label = source.type === 'url' ? source.url : `${source.path}${source.lines === undefined ? '' : `#L${String(source.lines[0])}-${String(source.lines[1])}`}`;
    const run = await this.#deps.store.table('runs').get(source.run);
    if (run?.outcome?.status !== 'done') return `${label}: its read is gone, so it couldn't be read again`;
    if (options.reread === undefined) return `${label}: it couldn't be read again here`;
    const lines = source.type === 'file' ? source.lines : undefined;
    try {
      const before = sourceText(run.outcome.result, lines);
      const after = sourceText(await options.reread(run, options.signal), lines);
      if (sha256Hex(before) === sha256Hex(after)) return undefined;
      return `${label}:\n${lineDiff(before, after)}`;
    } catch (error) {
      return `${label}: couldn't be read again (${error instanceof Error ? error.message : String(error)})`;
    }
  }

  /** Keep a re-check in the item's notes (with its new check when the class was checked again). */
  async #keepRecheck(name: QualifiedName, plan: RunId, found: Recheck, changed: boolean, by: ActorId, at: number): Promise<void> {
    const table = this.#deps.store.table('contextNotes');
    const row = await table.get(name);
    const staged = row?.notes.staged;
    const check = found.check ?? staged?.check;
    if (check === undefined) return;
    const notes = ContextNotes.parse({
      ...(row?.notes ?? {}), v: 1, updatedAt: at, by,
      staged: { ...(staged ?? {}), check, recheck: { at, changed, ...(found.diff === undefined ? {} : { diff: found.diff }) } },
    });
    await table.put({ name, plan: row?.plan ?? plan, notes, updatedAt: at });
  }

  /** Apply one item's choice. */
  async #apply(
    one: Selected, pending: boolean, who: Asking, run: RunId, plan: RunId, link: (item: QualifiedName, role: PlanLinkRole) => Promise<void>,
  ): Promise<PlanApproveApplied> {
    const owners = this.#deps.owners();
    const { entry, record } = one;
    const at = this.#deps.clock();
    // the items it matched that the person can see and that are in context (not another plan's staged item)
    const matched: ContextRecord[] = [];
    for (const match of entry.matches) {
      const other = await this.#deps.store.table('context').get(match.name);
      if (other !== undefined && other.status !== 'staged' && contextAnswered(other) && await owners.sees(other, who)) matched.push(other);
    }
    const primaryName = entry.matches.find((match) => match.class === entry.class && matched.some((other) => other.name === match.name))?.name ?? matched[0]?.name;
    const primary = matched.find((other) => other.name === primaryName);
    // a choice about an existing item, with none to choose about: add, or drop
    let choice = one.choice;
    if (primary === undefined && (choice === 'keep_both' || choice === 'use_new')) choice = 'add';
    if (primary === undefined && choice === 'keep_old') choice = 'discard';
    const base: Pick<PlanApproveApplied, 'name' | 'title' | 'choice'> = { name: entry.name, title: entry.title, choice: one.choice };
    const relied = async (except?: QualifiedName): Promise<void> => {
      for (const other of matched) if (other.name !== except) await link(other.name, 'existing');
    };

    if (choice === 'keep_old' || choice === 'discard') {
      const reason = choice === 'keep_old' && primary !== undefined
        ? `Kept the existing item ${primary.decl.title ?? primary.name} when plan ${plan} was approved`
        : `Discarded when plan ${plan} was approved`;
      await owners.persist({ ...withStatus(record, 'hidden', { by: who.actor, reason, at }), updatedAt: at }, 'status', { by: who.actor, run, reason }, record);
      await link(entry.name, 'discarded');
      await relied();
      return { ...base, state: choice === 'keep_old' ? 'kept_old' : 'discarded' };
    }

    // add, keep both, use new: the staged item goes into context
    const links = choice === 'keep_both' && primary !== undefined
      ? [...(record.decl.links ?? []).filter((one) => !(one.to.kind === 'context' && one.to.name === primary.name)), { to: { kind: 'context' as const, name: primary.name }, relation: 'related' as const, weight: 0.5 }]
      : record.decl.links;
    const decl: ContextDecl = { ...record.decl, tags: record.decl.tags.filter((tag) => tag !== STAGED_TAG), ...(links === undefined ? {} : { links }) };
    const status = pending ? 'pending_approval' : 'active';
    const reason = pending ? `Approved with plan ${plan}; waits for a manager of its group` : undefined;
    const written = await owners.persist(
      { ...withStatus({ ...record, decl }, status, { by: who.actor, reason, at }), updatedAt: at },
      'status', { by: who.actor, run, reason: reason ?? `Approved with plan ${plan}` }, record,
    );
    if (pending) await owners.tellManagers(written);
    await link(entry.name, 'added');
    if (choice !== 'use_new' || primary === undefined) {
      await relied();
      const state: PlanStagedState = pending ? 'pending_group' : choice === 'keep_both' ? 'kept_both' : 'added';
      return { ...base, state };
    }
    // use new: the existing item goes (or a proposal to hide it is made), unless the new one still waits for a manager
    await relied(primary.name);
    if (pending) {
      await link(primary.name, 'existing');
      return { ...base, state: 'pending_group', note: `${primary.decl.title ?? primary.name} stays until a manager approves the new item` };
    }
    try {
      const hidden = await owners.hideOrPropose(primary, who, `Replaced by ${entry.title} (${entry.name}), plan ${plan}`, { run });
      if (hidden.proposal !== undefined) {
        await link(primary.name, 'existing');
        return { ...base, state: 'replaced_old', proposal: hidden.proposal, note: `Hiding ${primary.decl.title ?? primary.name} was proposed to whoever decides for it` };
      }
      await link(primary.name, 'replaced');
      return { ...base, state: 'replaced_old', replaced: primary.name };
    } catch (error) {
      await link(primary.name, 'existing');
      return { ...base, state: 'kept_both', note: `${primary.decl.title ?? primary.name} stayed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** The answers to research questions that added items inform ("Found: <title> (<name>)"), for questions still open. */
  #answers(plan: ContextPlan, applied: readonly PlanApproveApplied[]): Array<{ question: QualifiedName; picked: string[]; text: string }> {
    const added = new Set(applied.filter((one) => one.state === 'added' || one.state === 'kept_both' || one.state === 'replaced_old').map((one) => one.name));
    const found = new Map<QualifiedName, string[]>();
    for (const entry of plan.staged) {
      if (!added.has(entry.name)) continue;
      for (const question of entry.informs) found.set(question, [...(found.get(question) ?? []), `${entry.title} (${entry.name})`]);
    }
    return plan.questions
      .filter((question) => question.askedBy === 'research' && found.has(question.name) && !planAnswered(question) && question.status === 'pending_plan')
      .map((question) => ({ question: question.name, picked: [], text: `Found: ${(found.get(question.name) ?? []).join('; ')}`.slice(0, 4000) }));
  }

  /** Write the plan's summary item: what was decided and found, linked to and offering every item of the plan. */
  async #summary(plan: ContextPlan, run: RunId, group: ContextRecord['group'], who: Asking, changeRun: RunId): Promise<ContextRecord> {
    const { store, clock } = this.#deps;
    const owners = this.#deps.owners();
    const name = planSummaryName(run);
    const at = clock();
    const existing = await store.table('context').get(name);
    const place = existing?.group === undefined || existing.owner === undefined
      ? await owners.placeNew({ group }, who)
      : { group: existing.group, owner: existing.owner, pending: (await owners.placeNew({ group: existing.group }, who)).pending };
    // every item of the plan a search within it finds, but its staged items still waiting and the summary itself
    const rows = (await allRows(store.table('planLinks'), { where: { plan: run } }))
      .filter((row) => row.item !== name && row.role !== 'staged' && SUMMARY_ROLES.has(row.role));
    const items: Array<{ readonly record: ContextRecord; readonly role: PlanLinkRole }> = [];
    for (const row of rows) {
      const record = await store.table('context').get(row.item);
      if (record !== undefined && contextAnswered(record)) items.push({ record, role: row.role });
    }
    const first = plan.description.split('\n')[0]?.trim() ?? 'a plan';
    const existingLines = items.filter((one) => one.role === 'existing').map((one) => `- ${one.record.decl.title ?? one.record.decl.description} (${one.record.name})`);
    const content = [planMarkdown(plan).trimEnd(), ...(existingLines.length === 0 ? [] : ['', '## Existing context relied on', '', ...existingLines])].join('\n');
    const words = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most - 1)}…` : text);
    const decl = ContextDecl.parse({
      name: splitName(name).local, title: words(`Plan: ${first}`, 200), description: words(`What was decided and found for the plan: ${first}`, 500), summary: words(`Plan: ${first}`, 200),
      content, question: words(`What was decided and found for ${first}?`, 500), when: words(`When carrying out, checking or retrying the plan: ${first}`, 500),
      imports: [], fns: [], suggestFns: [], suggest: 'none', visible: 'both', tags: [PLAN_TAG, PLAN_SUMMARY_TAG], askedBy: 'person',
      links: items.map((one) => ({ to: { kind: 'context', name: one.record.name }, relation: 'related', weight: 0.5 })),
      choices: items.map((one) => ({ to: one.record.name, when: words(`When you need: ${one.record.decl.title ?? one.record.decl.description}`, 200) })),
    });
    const status = place.pending ? 'pending_approval' : 'active';
    const base: ContextRecord = {
      ...(existing ?? {}), name, system: HUB_SYSTEM, owner: place.owner, group: place.group, createdBy: existing?.createdBy ?? who.actor, declaredBy: 'runtime', decl,
      status: existing?.status ?? status, askedBy: 'person', lastModified: at, mentions: existing?.mentions ?? { context: [], fns: [] }, stale: false, updatedAt: at,
      tokens: { full: estimateTokens(content), summary: estimateTokens(decl.title ?? '') },
      metadata: { model: SUMMARY_WRITER, at, contentHash: metadataHash({ decl }), fields: ['question', 'when', 'askedBy'] },
    };
    const reason = place.pending ? `The summary of plan ${run}; waits for a manager of its group` : undefined;
    const record = withStatus(base, status, { by: who.actor, reason, at });
    const written = await owners.persist(record, existing === undefined ? 'create' : 'edit', { by: who.actor, run: changeRun, reason: `Plan ${run} approved` }, existing);
    if (place.pending) await owners.tellManagers(written);
    return written;
  }
}

/** A joined diff, capped. */
function lineDiffCap(text: string): string {
  return text.length > DIFF_MAX ? `${text.slice(0, DIFF_MAX - 1)}…` : text;
}
