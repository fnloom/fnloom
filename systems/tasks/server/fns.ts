/**
 * The task fns (group `tasks`), over the records, the store's index and relations (`store.ts`), and the cached graph
 * (`graph.ts`):
 *
 * - **create** makes a plan all or nothing: every key, board, type, category and link is checked, and every new
 *   ordering link is checked for a loop against the graph as it would be, before anything is saved; a save that fails
 *   part-way removes the records already made.
 * - **update**, **relate**, **unrelate** change tasks and relations (record refs on the task that holds each,
 *   `links.ts`, indexed in the store); **related** walks the relations a level at a time; **search**, **ready**,
 *   **levels** and **critical_path** read the index and its cached graph columns.
 * - **claim**, **renew**, **release** hold a task under a lease (one update, so two claimers never both win);
 *   **start**, **complete**, **fail**, **cancel** and **set_state** move it along the allowed transitions, with the
 *   type's done checks and review, a parent's open children, its runs' spend, the estimate history, and the
 *   assignees told when a cancelled task unblocks theirs.
 * - **comment**, **comments**, **attach**; **estimate** suggests from the history.
 *
 * Agents' changes are capped per run and per day (`Session.spend`); people's never are.
 */
import { Filter } from '@fnloom/core';
import type { SystemImpl } from '@fnloom/sdk';
import { z } from 'zod';
import { stored, tasks, type TasksContract } from '../shared/index.ts';
import { suggest, type Draft } from '../shared/estimates.ts';
import { normalRelation, TaskGraph, type GraphTask, type Relation, type RelationKind } from '../shared/graph.ts';
import { canMove, CLOSED_STATES, isClosed, moveProblem, TASK_STATES, type TaskState } from '../shared/states.ts';
import { RELATION_WORDS } from '../shared/graph.ts';
import { defaultSubStatus, isListedSubStatus, matchSubStatus, subStatusKey, subStatusProblem } from '../shared/styles.ts';
import type { CLEARABLE, Amounts, Assignee, Direction, NewTask, TaskBrief, TaskTypeValue, TaskValue } from '../shared/types.ts';
import { refreshGraph, graphTaskOf, loadGraph } from './graph.ts';
import { afterDone, repeatGate, repeatMade } from './exec/series.ts';
import type { SeriesRow } from './exec/store.ts';
import { holderOf, idsIn, LINK_FIELDS, mapLinks, withLink, withoutLink } from './links.ts';
import { assigneeKey, indexTask } from './records.ts';
import { saveTaskRecord } from './typerefs.ts';
import { assigned, clip, emit } from './events.ts';
import { briefOf, fieldProblems, invalid, Refused, refused, Session, type ServiceDeps, type TaskCtx, type TaskRecord } from './service.ts';
import type { IndexRow, TasksDb } from './store.ts';

/** The stored types, as `ctx.data` takes them. */
const { Attachment, Comment, Task } = stored;

type Impl = SystemImpl<TasksContract['defs'], TasksDb>;
export type TaskFns = Impl['fns'];
type ArgsOf<K extends keyof TaskFns> = Parameters<TaskFns[K]['run']>[0];

/** How a run of one of the fns ends when it throws a refusal, as the outcome helpers say it. */
interface Outcomes<R> {
  invalid(problems: string | ReadonlyArray<{ path: string; message: string }>): R;
  fail(cls: 'caller', message: string, extra?: { code?: string }): R;
}

/** Run a fn's work, turning a refusal into its outcome. */
export async function guard<R>(ctx: Outcomes<R>, work: () => Promise<R>): Promise<R> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Refused) {
      if (error.kind === 'invalid') { return ctx.invalid(error.problems.length > 0 ? [{ path: '', message: error.message }, ...error.problems] : error.message); }
      return ctx.fail('caller', error.message, error.code === undefined ? {} : { code: error.code });
    }
    throw error;
  }
}

const RunCost = z.object({ totalCost: z.number() });

/** What one run of `hub/run_get` says a run has spent so far (0 when it can't be read). */
export async function spentBy(runGet: (args: { run: string }) => PromiseLike<unknown>, run: string): Promise<number> {
  try {
    const parsed = RunCost.safeParse(await runGet({ run }));
    return parsed.success ? parsed.data.totalCost : 0;
  } catch {
    return 0;
  }
}

/** Amounts as a measure → number map, for the history. */
function measuresOf(amounts: Amounts | undefined, extraCost = 0): Record<string, number> {
  const out: Record<string, number> = {};
  if (amounts?.time !== undefined) { out['time'] = amounts.time; }
  const cost = (amounts?.cost ?? 0) + extraCost;
  if (amounts?.cost !== undefined || extraCost > 0) { out['cost'] = cost; }
  for (const custom of amounts?.custom ?? []) { out[custom.measure] = custom.amount; }
  return out;
}

/** `b` over `a`: each measure `b` gives replaces `a`'s; custom measures merge by key. */
function mergeAmounts(a: Amounts | undefined, b: Amounts | undefined): Amounts | undefined {
  if (b === undefined) { return a; }
  if (a === undefined) { return b; }
  const custom = new Map((a.custom ?? []).map((m) => [m.measure, m.amount]));
  for (const m of b.custom ?? []) { custom.set(m.measure, m.amount); }
  const time = b.time ?? a.time;
  const cost = b.cost ?? a.cost;
  return { ...(time === undefined ? {} : { time }), ...(cost === undefined ? {} : { cost }), ...(custom.size === 0 ? {} : { custom: [...custom].map(([measure, amount]) => ({ measure, amount })) }) };
}

/** The tasks that became ready among some candidates (after the graph is worked out again). */
export async function nowReady(s: Session, candidates: readonly string[]): Promise<TaskBrief[]> {
  if (candidates.length === 0) { return []; }
  await refreshGraph(s.store, s.now);
  return (await s.store.rows(candidates)).filter((row) => row.ready).map((row) => briefOf(row, { now: s.now }));
}

/** What may become ready when a task finishes: what it blocks, their descendants, and its parent. */
export async function followers(s: Session, id: string): Promise<string[]> {
  const relations = await s.store.relationsTouching([id], ['blocks', 'parent']);
  const dependents = relations.filter((r) => r.kind === 'blocks' && r.from === id).map((r) => r.to);
  const parent = relations.find((r) => r.kind === 'parent' && r.to === id)?.from;
  const below = (await Promise.all(dependents.map((dep) => s.descendants(dep)))).flat();
  return [...new Set([...dependents, ...below, ...(parent === undefined ? [] : [parent])])];
}

/** Move a task to a closed state (done or cancelled) without the checks: a parent's children closed with it. */
export async function closeQuietly(s: Session, id: string, to: 'done' | 'cancelled', note: string): Promise<void> {
  const record = await s.task(id, 'editor');
  if (isClosed(record.value.state)) { return; }
  await s.saveTask({ ...record.value, state: to, ...(to === 'done' ? { doneAt: new Date(s.now) } : { reason: note }) }, { id, created: record.createdAt });
  await s.store.dropLease(id);
  await s.moved(id, record.value.state, to, note);
}

/** The open descendants of a task, deepest first, so children close before their parents. */
export async function openDescendants(s: Session, id: string): Promise<string[]> {
  const all = await s.descendants(id);
  const rows = new Map((await s.store.rows(all)).map((row) => [row.id, row]));
  return all.filter((d) => { const row = rows.get(d); return row !== undefined && !isClosed(row.state); }).reverse();
}

/** The spend of a task's runs since they started on it. */
export async function runSpend(s: Session, id: string, runGet: (args: { run: string }) => PromiseLike<unknown>): Promise<number> {
  let total = 0;
  for (const run of await s.store.runsOf(id)) { total += Math.max(0, (await spentBy(runGet, run.run)) - run.costAtStart); }
  return Math.round(total * 1e6) / 1e6;
}

/** A finished task's row in the estimate history, with its words embedded when the hub can. */
export async function remember(s: Session, record: TaskRecord, value: TaskValue): Promise<void> {
  const text = [value.name, value.details ?? ''].join('\n').trim();
  let embedding: number[] | undefined;
  try { embedding = (await s.ctx.llm.embed([text]))[0]; } catch { embedding = undefined; }
  await s.store.addHistory({
    task: record.id, type: value.type, assignee: assigneeKey(value.assignee) ?? undefined, board: value.board, text, embedding,
    estimate: measuresOf(value.estimate), actual: measuresOf(value.actual, value.spent ?? 0), doneAt: s.now,
  });
}

/** Done, or review when the type asks: the record saved, its lease dropped, its history kept, what became ready. */
export async function finish(s: Session, record: TaskRecord, change: Partial<TaskValue>, runGet: (args: { run: string }) => PromiseLike<unknown>, note?: string, options: { readonly review?: string } = {}): Promise<{ task: TaskBrief; nowReady: TaskBrief[] }> {
  const type = (await s.taskType(record.value))?.value;
  // `options.review`: an executor's work whose done checks went unanswered goes to a person, whatever the type says
  const review = options.review !== undefined || type?.review === 'always' || (type?.review === 'agents' && s.who.agent);
  const to: TaskState = review && record.value.state !== 'review' ? 'review' : 'done';
  const spent = await runSpend(s, record.id, runGet);
  const elapsed = record.value.startedAt === undefined ? undefined : Math.max(0, s.now - record.value.startedAt.getTime());
  const actual = mergeAmounts(elapsed === undefined ? undefined : { time: elapsed }, mergeAmounts(record.value.actual, change.actual));
  const value: TaskValue = {
    ...record.value, ...change, state: to,
    ...(actual === undefined ? {} : { actual }),
    ...(spent > 0 ? { spent } : {}),
    ...(to === 'done' ? { doneAt: new Date(s.now) } : {}),
  };
  const saved = await s.saveTask(value, { id: record.id, created: record.createdAt });
  await s.store.dropLease(record.id);
  if (spent > 0) { await s.store.setSpent(record.id, spent); }
  await s.moved(record.id, record.value.state, to, options.review ?? note);
  if (to === 'done') { await remember(s, saved, value); }
  const ready = to === 'done' ? await nowReady(s, await followers(s, record.id)) : [];
  if (to === 'review') {
    await s.tell(value.assignee, record.id, `Needs review: ${value.name}`, options.review ?? 'It is finished and waits for someone to accept it (or send it back).');
  }
  await tellReady(s, ready);
  if (to === 'done') { await afterDone(s.store, record.id, s.now); }
  const row = await s.store.row(record.id);
  return { task: await s.keyedOne(row === undefined ? fallbackBrief(saved) : briefOf(row, { now: s.now })), nowReady: await s.keyed(ready) };
}

/** Tell the assignees of tasks that just became ready (people and groups; agents find them with tasks/ready). */
export async function tellReady(s: Session, ready: readonly TaskBrief[]): Promise<void> {
  for (const brief of ready) {
    if (brief.assignee === undefined || (brief.assignee.kind !== 'person' && brief.assignee.kind !== 'group')) { continue; }
    await s.tell(brief.assignee, brief.id, `Ready: ${brief.name}`, 'Nothing it waits for is open any more: it can be started.');
  }
}

/** Refuse a task that can't move now because of what blocks it or its open children. */
export async function mustBeUnblocked(s: Session, id: string, verb: string): Promise<void> {
  const { blockedBy } = await s.blockers([id]);
  const blockers = blockedBy.get(id) ?? [];
  if (blockers.length === 0) { return; }
  const names = (await s.store.rows(blockers)).map((row) => `"${row.name}" (${row.id}, ${row.state})`);
  throw refused(`It can't be ${verb} yet: it waits for ${names.join(', ')}. Finish or cancel those first, or remove the link with tasks/unrelate.`, 'blocked');
}

/** The fns, built from the clock and the edition. */
export function taskFns(deps: ServiceDeps): Pick<TaskFns,
  'create' | 'update' | 'get' | 'relate' | 'unrelate' | 'related' | 'search' | 'ready' | 'levels' | 'critical_path' | 'estimate' | 'claim' | 'renew' | 'release' | 'start' | 'complete' | 'fail' | 'cancel' | 'set_state' | 'set_sub_status' | 'comment' | 'comments' | 'attach'> {
  const open = (ctx: TaskCtx) => new Session(ctx, deps);

  /** The index rows of some ids as briefs, in the order given, with their open blockers. */
  const briefs = async (s: Session, ids: readonly string[]): Promise<TaskBrief[]> => {
    const rows = new Map((await s.store.rows(ids)).map((row) => [row.id, row]));
    const { blockedBy } = await s.blockers([...rows.keys()]);
    return s.keyed(ids.flatMap((id) => { const row = rows.get(id); return row === undefined ? [] : [briefOf(row, { blockedBy: blockedBy.get(id), now: s.now })]; }));
  };

  return {
    create: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          return s.store.serial(async () => ctx.done(await createPlan(s, args)));
        });
      },
    },

    update: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          await s.spend(args.tasks.length);
          const updated: TaskBrief[] = [];
          for (const [i, change] of args.tasks.entries()) {
            const record = await s.task(change.id, 'editor');
            if (change.board !== undefined && change.board !== record.value.board) { await s.require(change.board, 'editor'); }
            const board = change.board ?? record.value.board;
            const next: TaskValue = { ...record.value };
            const clear = new Set(change.clear ?? []);
            for (const key of clear) { clearField(next, key); }
            if (change.name !== undefined) { next.name = change.name; }
            if (change.details !== undefined) { next.details = change.details; }
            if (change.result !== undefined) { next.result = change.result; }
            if (change.categories !== undefined) {
              const { ids, unknown } = await s.categoriesFor(change.categories, board);
              if (unknown.length > 0) { throw invalid(`No such categories for this board: ${unknown.join(', ')}. tasks/setup lists them; tasks/category_propose asks for a new one.`, [{ path: `tasks.${i}.categories`, message: 'unknown category' }]); }
              next.categories = ids;
            } else if (board !== record.value.board) {
              // moved to another board: each category becomes that board's of the same key, where it has one
              next.categories = await sameOnBoard(s, next.categories, board, 'category');
            }
            if (change.priority !== undefined) { next.priority = change.priority; }
            if (change.subStatus !== undefined && subStatusKey(change.subStatus) === '') { delete next.subStatus; }
            else if (change.subStatus !== undefined) {
              const listed = matchSubStatus(s.styles, next.state, change.subStatus);
              if (listed === undefined) { throw invalid(subStatusProblem(s.styles, next.state, change.subStatus) ?? 'That sub-status doesn\'t fit.', [{ path: `tasks.${i}.subStatus`, message: 'not a sub-status of its state' }]); }
              next.subStatus = listed;
            }
            if (change.board !== undefined) { next.board = change.board; }
            if (change.assignee !== undefined) { next.assignee = change.assignee; }
            if (change.executor !== undefined) { next.executor = change.executor; }
            if (change.estimate !== undefined) {
              next.estimate = change.estimate;
              if (next.baseline === undefined) { next.baseline = change.estimate; }
            }
            if (change.actual !== undefined) { next.actual = mergeAmounts(next.actual, change.actual) ?? change.actual; }
            for (const key of ['due', 'start', 'scheduled'] as const) {
              const text = change[key];
              if (text === undefined) { continue; }
              const when = s.instant(text);
              next[key] = when.at;
              if (key === 'due') { next.dueAllDay = when.allDay; }
            }
            if (change.type === undefined && next.type !== undefined && board !== record.value.board) {
              // moved to another board: its type becomes that board's of the same key, where it has one
              next.type = (await sameOnBoard(s, [next.type], board, 'type'))[0] ?? next.type;
            }
            if (change.type !== undefined || change.fields !== undefined) {
              const type = change.type !== undefined ? await s.typeOf(change.type, board) : await s.taskType({ type: next.type, board });
              if (change.type !== undefined && type === undefined) { throw invalid(`There is no task type "${change.type}" for this board. tasks/setup lists them.`, [{ path: `tasks.${i}.type`, message: 'unknown type' }]); }
              const fields = change.fields ?? next.fields;
              const problems = fieldProblems(type?.value, fields, `tasks.${i}`);
              if (problems.length > 0) { throw invalid('Some field values don\'t fit the task type.', problems); }
              if (type !== undefined) { next.type = type.id; }
              if (fields !== undefined) { next.fields = fields; }
            }
            const saved = await s.saveTask(next, { id: record.id, created: record.createdAt, ...(change.expect === undefined ? {} : { expect: change.expect }) });
            if (saved.value.subStatus !== record.value.subStatus) { await s.subMoved(saved.id, saved.value.state, record.value.subStatus, saved.value.subStatus); }
            if (change.assignee !== undefined && assigneeKey(change.assignee) !== assigneeKey(record.value.assignee)) {
              await s.tell(change.assignee, saved.id, `Assigned to you: ${saved.value.name}`, `${s.who.agent ? s.who.caller : s.who.name} gave you this task.`);
            }
            const row = await s.store.row(saved.id);
            updated.push(row === undefined ? fallbackBrief(saved) : briefOf(row, { now: s.now }));
          }
          return ctx.done({ updated: await s.keyed(updated) });
        });
      },
    },

    get: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task);
          await s.fresh();
          const row = await s.store.row(record.id);
          const { blockedBy, openChildren } = await s.blockers([record.id]);
          const type = (await s.taskType(record.value))?.value;
          const comments = await ctx.data.find(Comment, { query: { filters: [Filter.parse({ field: 'task', op: 'is', value: record.id })], limit: 200 } });
          const attachments = await ctx.data.find(Attachment, { query: { filters: [Filter.parse({ field: 'task', op: 'is', value: record.id })], limit: 50 } });
          const author = record.updatedBy ?? record.value.createdBy.actor;
          const details = s.fence(record.value.details, author, 'task details', record.id);
          const result = s.fence(record.value.result, author, 'task result', record.id);
          const task: TaskValue = { ...record.value, ...(details === undefined ? {} : { details }), ...(result === undefined ? {} : { result }) };
          const claimed = row?.lease_holder !== null && row?.lease_holder !== undefined && (row.lease_until ?? 0) >= s.now;
          return ctx.done({
            view: {
              id: record.id, version: record.version, task,
              ...(isListedSubStatus(s.styles, record.value.state, record.value.subStatus) ? {} : { subStatusUnlisted: true }),
              blockedBy: blockedBy.get(record.id) ?? [], openChildren: openChildren.get(record.id) ?? [],
              ready: record.value.state === 'open' && (blockedBy.get(record.id) ?? []).length === 0 && (openChildren.get(record.id) ?? []).length === 0,
              ...(row?.level === null || row?.level === undefined ? {} : { level: row.level }),
              ...(row?.critical === true ? { critical: true } : {}),
              ...(row?.slack === null || row?.slack === undefined ? {} : { slack: row.slack }),
              ...(claimed && row.lease_holder !== null ? { claimedBy: row.lease_holder, claimedUntil: new Date(row.lease_until ?? s.now) } : {}),
            },
            ...(type === undefined ? {} : { type }),
            ...(record.value.categories.length === 0 ? {} : { categories: await s.categoryNames(record.value.categories) }),
            comments: comments.items.length,
            attachments: attachments.items.map((item) => ({ name: item.value.name, uri: item.value.uri })),
          });
        });
      },
    },

    relate: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const relation = normalRelation({ from: args.from, to: args.to, kind: args.kind });
          await s.task(relation.from, 'editor');
          await s.task(relation.to, 'editor');
          return s.store.serial(async () => {
            for (const id of [relation.from, relation.to]) {
              if (await s.store.relationCount(id) >= s.limits.relationsPerTask) { throw refused(`${id} already has ${s.limits.relationsPerTask} relations, the most a task may have (the tasks config's relationsPerTask).`, 'too-many-relations'); }
            }
            const { graph } = await loadGraph(s.store);
            const others = await s.store.relationsTouching([relation.from, relation.to]);
            const problem = new TaskGraph(graph.tasks.values(), [...graph.relations, ...others.filter((r) => !['parent', 'blocks'].includes(r.kind))]).relationProblem(relation);
            if (problem !== undefined) { throw invalid(problem, [{ path: 'to', message: 'refused: see above' }]); }
            // the relation is a ref on the task that holds it (the child, the waiting task, else `from`)
            const { holder } = holderOf(relation);
            const record = await s.task(holder, 'editor');
            const next = withLink(record.value, holder, relation);
            if ('problem' in next) { throw invalid(next.problem, [{ path: 'to', message: 'refused: see above' }]); }
            await s.spend(1);
            if (next !== record.value) { await s.saveTask(next, { id: holder, created: record.createdAt }); }
            await s.audit('task.related', relation.from, { kind: relation.kind, to: relation.to });
            await emit(ctx, tasks.events['task.related'], { from: relation.from, to: relation.to, kind: relation.kind, by: s.who.caller });
            const ready = await nowReady(s, [relation.from, relation.to]);
            return ctx.done({ relation, ready: ready.map((brief) => brief.id) });
          });
        });
      },
    },

    unrelate: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          await s.task(args.from, 'editor');
          await s.task(args.to, 'editor');
          return s.store.serial(async () => {
            await s.spend(1);
            // taken off whichever task holds it (either, for a related pair)
            const relation = { from: args.from, to: args.to, kind: args.kind };
            const { holder, other } = holderOf(relation);
            let removed = false;
            for (const id of relation.kind === 'related' ? [holder, other] : [holder]) {
              const record = await s.task(id, 'editor');
              const next = withoutLink(record.value, id, relation);
              if (next === undefined) { continue; }
              await s.saveTask(next, { id, created: record.createdAt });
              removed = true;
            }
            if (removed) {
              await s.audit('task.unrelated', args.from, { kind: args.kind, to: args.to });
              await emit(ctx, tasks.events['task.unrelated'], { from: args.from, to: args.to, kind: args.kind, by: s.who.caller });
            }
            const ready = removed ? await nowReady(s, [args.from, args.to, ...await s.descendants(args.to)]) : [];
            return ctx.done({ removed, ready: ready.map((brief) => brief.id) });
          });
        });
      },
    },

    related: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          await s.task(args.task);
          await s.fresh();
          const depth = args.depth ?? Infinity;
          const visible = await s.visibleBoards();
          const groups: Array<{ direction: Direction; tasks: TaskBrief[] }> = [];
          for (const direction of [...new Set(args.directions)]) {
            const ids = await walkDirection(s, args.task, direction, depth);
            const rows = new Map((await s.store.rows(ids)).map((row) => [row.id, row]));
            const shown = ids.filter((id) => {
              const row = rows.get(id);
              return row !== undefined && (visible === undefined || visible.includes(row.board)) && (args.states === undefined || args.states.includes(row.state));
            });
            groups.push({ direction, tasks: await briefs(s, shown) });
          }
          return ctx.done({ groups });
        });
      },
    },

    search: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          await s.fresh();
          const scope = await s.scope(args);
          const offset = Number(args.cursor ?? '0') || 0;
          const limit = args.limit ?? 50;
          let ids = scope.ids;
          let rank: Map<string, number> | undefined;
          if (args.text !== undefined && args.text.trim() !== '') {
            // the hub searches records by words and meaning; the store narrows by everything else
            const hits = await ctx.data.find(Task, { search: args.text, query: { limit: 200 } });
            const found = hits.items.map((item) => item.id).filter((id) => ids === undefined || ids.includes(id));
            rank = new Map(found.map((id, i) => [id, i]));
            ids = found;
          }
          const assignee = assigneeFilter(s, args.assignee);
          const named = await s.filterIds(args.types, args.categories);
          const filter = {
            ids, boards: scope.boards,
            states: args.states ?? TASK_STATES.filter((state) => !CLOSED_STATES.includes(state)),
            types: named.types, categories: named.categories, priorities: args.priorities, ...assignee,
            dueBefore: args.dueBefore === undefined ? undefined : s.instant(args.dueBefore).at.getTime(),
            dueAfter: args.dueAfter === undefined ? undefined : s.instant(args.dueAfter).at.getTime(),
            ready: args.ready, blocked: args.blocked, critical: args.critical,
            subKeys: args.subStatuses?.map(subStatusKey).filter((key) => key !== ''),
          };
          if (rank !== undefined && args.sort === undefined) {
            // best match first: the whole matched set is at most a page of hub hits
            const { rows } = await s.store.find(filter, 'urgency', { offset: 0, limit: 200 });
            const ordered = rows.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0)).slice(offset, offset + limit);
            return ctx.done({ tasks: await briefs(s, ordered.map((row) => row.id)), ...(offset + limit < rows.length ? { cursor: String(offset + limit) } : {}) });
          }
          const { rows, more } = await s.store.find(filter, args.sort ?? 'urgency', { offset, limit });
          return ctx.done({ tasks: await briefs(s, rows.map((row) => row.id)), ...(more ? { cursor: String(offset + limit) } : {}) });
        });
      },
    },

    ready: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          await s.fresh();
          const scope = await s.scope(args);
          const { rows } = await s.store.find({
            ids: scope.ids, boards: scope.boards, ready: true, ...assigneeFilter(s, args.assignee),
            ...(args.unassigned === true ? { unassigned: true } : {}), ...(args.executor === undefined ? {} : { executor: args.executor }),
          }, 'urgency', { offset: 0, limit: args.limit ?? 50 });
          return ctx.done({ tasks: await s.keyed(rows.map((row) => briefOf(row, { now: s.now }))) });
        });
      },
    },

    levels: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          await s.fresh();
          const scope = await s.scope(args);
          const perLevel = args.perLevel ?? 50;
          const { rows } = await s.store.find({ ids: scope.ids, boards: scope.boards, states: TASK_STATES.filter((state) => !CLOSED_STATES.includes(state)) }, 'level', { offset: 0, limit: 5_000 });
          const byLevel = new Map<number, IndexRow[]>();
          const stuck: string[] = [];
          for (const row of rows) {
            if (row.level === null) { stuck.push(row.id); continue; }
            byLevel.set(row.level, [...(byLevel.get(row.level) ?? []), row]);
          }
          // levels are numbered over the whole graph; a scope's own start at 0
          const numbers = [...byLevel.keys()].sort((a, b) => a - b);
          const shown = numbers.flatMap((n) => (byLevel.get(n) ?? []).slice(0, perLevel).map((row) => row.id));
          const { blockedBy } = await s.blockers(shown);
          const levels = await Promise.all(numbers.map(async (n, i) => {
            const all = byLevel.get(n) ?? [];
            return { level: i, tasks: await s.keyed(all.slice(0, perLevel).map((row) => briefOf(row, { blockedBy: blockedBy.get(row.id), now: s.now }))), more: Math.max(0, all.length - perLevel) };
          }));
          return ctx.done({ levels, stuck });
        });
      },
    },

    critical_path: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          await s.fresh();
          const scope = await s.scope(args);
          const { rows } = await s.store.find({ ids: scope.ids, boards: scope.boards, states: TASK_STATES.filter((state) => !CLOSED_STATES.includes(state)) }, 'level', { offset: 0, limit: 5_000 });
          const inside = new Map(rows.map((row) => [row.id, row]));
          const relations = (await s.store.relationsTouching([...inside.keys()], ['blocks', 'parent']));
          // a task waiting on one outside the scope starts no sooner than that one's cached earliest finish
          const outside = new Set(relations.flatMap((r) => [r.from, r.to]).filter((id) => !inside.has(id)));
          const outsideRows = new Map((await s.store.rows([...outside])).map((row) => [row.id, row]));
          const floor = new Map<string, number>();
          for (const r of relations) {
            if (r.kind !== 'blocks' || !inside.has(r.to)) { continue; }
            const blocker = outsideRows.get(r.from);
            if (blocker !== undefined && !isClosed(blocker.state) && blocker.ef !== null) { floor.set(r.to, Math.max(floor.get(r.to) ?? 0, blocker.ef)); }
          }
          const typeTimes = await s.store.typeTimes();
          const tasks: GraphTask[] = rows.map((row) => {
            const base = graphTaskOf(row);
            const start = Math.max(base.start ?? 0, floor.get(row.id) ?? 0);
            return { ...base, ...(start > 0 ? { start } : {}) };
          });
          const graph = new TaskGraph(tasks, relations.filter((r) => inside.has(r.from) && inside.has(r.to)));
          let withoutEstimate = 0;
          const cp = graph.criticalPath({
            now: s.now,
            duration: (task) => {
              if (task.estimate !== undefined) { return task.estimate; }
              withoutEstimate += 1;
              const type = inside.get(task.id)?.type;
              return type === null || type === undefined ? 0 : typeTimes.get(type) ?? 0;
            },
          });
          const view = (id: string) => {
            const t = cp.timings.get(id);
            const row = inside.get(id);
            return t === undefined || row === undefined ? [] : [{ id, name: row.name, es: new Date(t.es), ef: new Date(t.ef), slack: t.slack, critical: t.critical && cp.finish > s.now, lateBy: t.lateBy }];
          };
          const late = [...cp.timings].filter(([, t]) => t.lateBy > 0).sort((a, b) => b[1].lateBy - a[1].lateBy).slice(0, 50).flatMap(([id]) => view(id));
          return ctx.done({ finish: new Date(cp.finish), path: cp.finish > s.now ? cp.path.flatMap(view) : [], late, tasks: rows.length, withoutEstimate });
        });
      },
    },

    estimate: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          let draft: { name: string; details?: string | undefined; type?: string | undefined; assignee?: Assignee | undefined; estimate?: Amounts | undefined; board?: string | undefined };
          if (args.task !== undefined) {
            const record = await s.task(args.task);
            draft = { name: record.value.name, details: record.value.details, type: args.type ?? record.value.type, assignee: args.assignee ?? record.value.assignee, estimate: args.estimate ?? record.value.estimate, board: record.value.board };
          } else if (args.name !== undefined) {
            draft = { name: args.name, details: args.details, type: args.type, assignee: args.assignee, estimate: args.estimate };
          } else {
            throw invalid('Give a task id, or a name for a task not made yet.', [{ path: 'name', message: 'a name or a task' }]);
          }
          // a key for the task's board (or a shared one), else the type the record names, else any type of that key
          const typeRef = draft.type;
          const type = typeRef === undefined ? undefined
            : await s.typeOf(typeRef, draft.board) ?? await s.taskType({ type: typeRef, board: draft.board ?? '' }) ?? (await s.lookup()).typeById((await s.lookup()).typeIds([typeRef])[0] ?? '');
          if (typeRef !== undefined && type === undefined) { throw invalid(`There is no task type "${typeRef}". tasks/setup lists them.`, [{ path: 'type', message: 'unknown type' }]); }
          const rows = await s.store.historyFor({ type: type?.id, assignee: assigneeKey(draft.assignee) ?? undefined, limit: 200 });
          const text = [draft.name, draft.details ?? ''].join('\n').trim();
          let embedding: number[] | undefined;
          if (rows.some((row) => row.embedding !== undefined)) {
            try { embedding = (await ctx.llm.embed([text]))[0]; } catch { embedding = undefined; }
          }
          const given = measuresOf(draft.estimate);
          const measures = ['time', 'cost', ...(type?.value.measures ?? []).map((m) => m.key)];
          const suggestions = measures.map((measure) => {
            const base: Draft = { text, type: type?.id, assignee: assigneeKey(draft.assignee) ?? undefined, embedding, estimate: given[measure] };
            const found = suggest(base, rows, measure);
            return { ...found, similar: [...found.similar] };
          });
          return ctx.done({ suggestions });
        });
      },
    },

    claim: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          await s.sweepLapsed();
          const record = await s.task(args.task, 'editor');
          const state = record.value.state;
          const row = await s.store.row(record.id);
          const heldByOther = row?.lease_holder !== null && row?.lease_holder !== undefined && row.lease_holder !== s.who.caller && (row.lease_until ?? 0) >= s.now;
          if (heldByOther) { throw refused(`${row.lease_holder ?? 'Someone'} holds "${record.value.name}" until ${new Date(row.lease_until ?? s.now).toISOString()}. Pick another ready task.`, 'claimed'); }
          if (!['open', 'failed', 'active'].includes(state)) { throw refused(`"${record.value.name}" is ${state}; only open or failed tasks can be claimed.`, 'not-open'); }
          await mustBeUnblocked(s, record.id, 'claimed');
          const { openChildren } = await s.blockers([record.id]);
          if ((openChildren.get(record.id) ?? []).length > 0) { throw refused(`"${record.value.name}" has open children; claim those first (tasks/ready with parent ${record.id}).`, 'has-children'); }
          await s.spend(1);
          const until = s.now + (args.lease ?? s.limits.lease);
          const won = await s.store.takeLease(record.id, s.who.caller, until, s.now);
          if (!won) { throw refused(`Someone else claimed "${record.value.name}" a moment ago. Pick another ready task.`, 'claimed'); }
          if (row?.lease_holder !== s.who.caller || (row.lease_until ?? 0) < s.now) {
            await emit(ctx, tasks.events['task.claimed'], { task: record.id, name: record.value.name, board: record.value.board, holder: s.who.caller, until: new Date(until) });
          }
          const value: TaskValue = { ...record.value, state: 'active', ...(record.value.startedAt === undefined ? { startedAt: new Date(s.now) } : {}) };
          if (state !== 'active') {
            await s.saveTask(value, { id: record.id, created: record.createdAt });
            await s.moved(record.id, state, 'active', `Claimed by ${s.who.caller}.`);
          }
          await s.store.addRun(record.id, s.who.workRun, await spentBy(ctx.fns.runGet, s.who.workRun));
          const type = (await s.taskType(value))?.value;
          const fresh = await s.store.row(record.id);
          return ctx.done({
            task: await s.keyedOne(fresh === undefined ? fallbackBrief({ ...record, value }) : briefOf(fresh, { now: s.now })),
            until: new Date(until),
            ...(type?.instructions === undefined ? {} : { instructions: type.instructions }),
            doneChecks: (type?.doneChecks ?? []).map((check) => ({ key: check.key, check: check.check })),
          });
        });
      },
    },

    renew: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          const row = await s.store.row(record.id);
          if (row?.lease_holder !== s.who.caller) { throw refused(`You don't hold "${record.value.name}"${row?.lease_holder === null || row?.lease_holder === undefined ? '' : ` (${row.lease_holder} does)`}: claim it first.`, 'not-holder'); }
          if (record.value.state !== 'active') { throw refused(`"${record.value.name}" is ${record.value.state}: its claim ran out. Claim it again.`, 'not-active'); }
          const until = s.now + (args.lease ?? s.limits.lease);
          await s.store.takeLease(record.id, s.who.caller, until, s.now);
          return ctx.done({ until: new Date(until) });
        });
      },
    },

    release: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          const row = await s.store.row(record.id);
          const holder = row?.lease_holder ?? undefined;
          if (holder !== undefined && holder !== s.who.caller && (await s.require(record.value.board, 'editor')) !== 'admin' && !s.who.admin && (row?.lease_until ?? 0) >= s.now) {
            throw refused(`${holder} holds "${record.value.name}"; only they or a board admin can give it back.`, 'not-holder');
          }
          await s.spend(1);
          await s.store.dropLease(record.id);
          if (record.value.state === 'active') {
            await s.saveTask({ ...record.value, state: 'open' }, { id: record.id, created: record.createdAt });
            await s.moved(record.id, 'active', 'open', args.note ?? 'Released.');
          }
          if (holder !== undefined || record.value.state === 'active') {
            await emit(ctx, tasks.events['task.released'], { task: record.id, name: record.value.name, board: record.value.board, holder: holder ?? s.who.caller, ...(args.note === undefined ? {} : { note: clip(args.note) ?? '' }) });
          }
          if (args.note !== undefined) { await ctx.data.save(Comment, { task: record.id, body: args.note, by: s.who.caller, byName: s.who.agent ? s.who.caller : s.who.name, byKind: s.who.agent ? 'agent' : 'person' }); }
          const fresh = await s.store.row(record.id);
          return ctx.done({ task: await s.keyedOne(fresh === undefined ? fallbackBrief(record) : briefOf(fresh, { now: s.now })) });
        });
      },
    },

    start: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          const type = (await s.taskType(record.value))?.value;
          const problem = moveProblem(record.value.state, 'active', type?.states);
          if (problem !== undefined) { throw refused(problem, 'bad-move'); }
          await mustBeUnblocked(s, record.id, 'started');
          await s.spend(1);
          await s.saveTask({ ...record.value, state: 'active', ...(record.value.startedAt === undefined ? { startedAt: new Date(s.now) } : {}) }, { id: record.id, created: record.createdAt });
          await s.moved(record.id, record.value.state, 'active', args.note);
          if (s.who.agent) { await s.store.addRun(record.id, s.who.workRun, 0); }
          const row = await s.store.row(record.id);
          return ctx.done({ task: await s.keyedOne(row === undefined ? fallbackBrief(record) : briefOf(row, { now: s.now })) });
        });
      },
    },

    complete: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          const state = record.value.state;
          if (state === 'review') { throw refused(`"${record.value.name}" is waiting for review: accept it with tasks/set_state (done) or send it back (active).`, 'in-review'); }
          if (!canMove(state, 'done')) { throw refused(moveProblem(state, 'done') ?? `"${record.value.name}" can't be completed now.`, 'bad-move'); }
          const row = await s.store.row(record.id);
          if (row?.lease_holder !== null && row?.lease_holder !== undefined && row.lease_holder !== s.who.caller && (row.lease_until ?? 0) >= s.now) {
            throw refused(`${row.lease_holder} holds "${record.value.name}"; let them finish it, or release their claim first.`, 'claimed');
          }
          // a parent can't be done with open children (decided): offer to close or cancel them
          const children = await openDescendants(s, record.id);
          if (children.length > 0 && args.children === undefined) {
            const names = (await s.store.rows(children)).map((r) => `"${r.name}" (${r.id})`);
            throw invalid(`"${record.value.name}" has open children: ${names.join(', ')}. Finish them first, or call again with children: "done" to mark them done too, or "cancel" to cancel them.`, [{ path: 'children', message: 'open children' }]);
          }
          const type = (await s.taskType(record.value))?.value;
          const checkProblems = doneCheckProblems(type, args.checks);
          if (checkProblems.length > 0) { throw invalid(`Its type ${type?.label ?? ''} must pass every done check first.`, checkProblems); }
          await s.spend(1 + children.length);
          for (const child of children) { await closeQuietly(s, child, args.children === 'cancel' ? 'cancelled' : 'done', `Closed with its parent ${record.id}.`); }
          const done = await finish(s, record, {
            ...(args.result === undefined ? {} : { result: args.result }),
            ...(args.resultRef === undefined ? {} : { resultRef: args.resultRef }),
            ...(args.actual === undefined ? {} : { actual: args.actual }),
            ...(args.checks === undefined ? {} : { checks: args.checks }),
          }, ctx.fns.runGet, args.result === undefined ? undefined : 'Completed.');
          return ctx.done(done);
        });
      },
    },

    fail: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          const problem = moveProblem(record.value.state, 'failed');
          if (problem !== undefined) { throw refused(`${problem} Claim or start it before saying it failed.`, 'bad-move'); }
          await s.spend(1);
          const spent = await runSpend(s, record.id, ctx.fns.runGet);
          await s.saveTask({ ...record.value, state: 'failed', reason: args.reason, ...(spent > 0 ? { spent } : {}) }, { id: record.id, created: record.createdAt });
          await s.store.dropLease(record.id);
          if (spent > 0) { await s.store.setSpent(record.id, spent); }
          await s.moved(record.id, record.value.state, 'failed', args.reason);
          await s.tell(record.value.assignee, record.id, `Task failed: ${record.value.name}`, args.reason);
          const row = await s.store.row(record.id);
          return ctx.done({ task: await s.keyedOne(row === undefined ? fallbackBrief(record) : briefOf(row, { now: s.now })) });
        });
      },
    },

    cancel: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          const problem = moveProblem(record.value.state, 'cancelled');
          if (problem !== undefined) { throw refused(problem, 'bad-move'); }
          if (args.duplicateOf !== undefined) { await s.task(args.duplicateOf); }
          const children = await openDescendants(s, record.id);
          if (children.length > 0 && args.children === undefined) {
            const names = (await s.store.rows(children)).map((r) => `"${r.name}" (${r.id})`);
            throw invalid(`"${record.value.name}" has open children: ${names.join(', ')}. Call again with children: "cancel" to cancel them too, or "keep" to leave them open.`, [{ path: 'children', message: 'open children' }]);
          }
          await s.spend(1 + (args.children === 'cancel' ? children.length : 0));
          // what it blocks (and their descendants), and whether each was blocked before
          const candidates = (await followers(s, record.id)).filter((id) => id !== record.id);
          const before = (await s.blockers(candidates)).blockedBy;
          if (args.children === 'cancel') { for (const child of children) { await closeQuietly(s, child, 'cancelled', `Cancelled with its parent ${record.id}.`); } }
          const reason = args.reason ?? (args.duplicateOf === undefined ? undefined : `Duplicate of ${args.duplicateOf}.`);
          // a duplicate names the task it duplicates (its `duplicateOf` ref, replacing any before)
          await s.saveTask({ ...record.value, state: 'cancelled', ...(reason === undefined ? {} : { reason }), ...(args.duplicateOf === undefined || args.duplicateOf === record.id ? {} : { duplicateOf: args.duplicateOf }) }, { id: record.id, created: record.createdAt });
          await s.store.dropLease(record.id);
          await s.moved(record.id, record.value.state, 'cancelled', reason);
          // a cancelled blocker unblocks its dependent, and the dependent's assignee is told (decided)
          const after = (await s.blockers(candidates)).blockedBy;
          const unblockedIds = candidates.filter((id) => (before.get(id) ?? []).includes(record.id) && (after.get(id) ?? []).length === 0);
          await refreshGraph(s.store, s.now);
          const unblockedRows = await s.store.rows(unblockedIds);
          for (const row of unblockedRows) {
            if (isClosed(row.state)) { continue; }
            const dependent = await ctx.data.get(Task, row.id);
            await s.tell(dependent?.value.assignee, row.id, `Unblocked: ${row.name}`, `"${record.value.name}" was cancelled, so "${row.name}" no longer waits for it.`);
          }
          const row = await s.store.row(record.id);
          return ctx.done({ task: await s.keyedOne(row === undefined ? fallbackBrief(record) : briefOf(row, { now: s.now })), unblocked: await s.keyed(unblockedRows.filter((r) => !isClosed(r.state)).map((r) => briefOf(r, { now: s.now }))) });
        });
      },
    },

    set_state: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          const from = record.value.state;
          const type = (await s.taskType(record.value))?.value;
          const problem = moveProblem(from, args.state, type?.states);
          if (problem !== undefined) { throw refused(problem, 'bad-move'); }
          if (args.state === 'done') {
            if (from !== 'review') { throw refused('Finish a task with tasks/complete, which checks its done checks and children; set_state makes a task in review done.', 'use-complete'); }
            if (s.who.agent && type?.review === 'always') { throw refused('A task of this type is accepted by a person: ask them to look at it.', 'review-by-person'); }
            await s.spend(1);
            const done = await finish(s, record, {}, ctx.fns.runGet, args.note ?? 'Accepted.');
            return ctx.done({ task: done.task });
          }
          if (args.state === 'active') { await mustBeUnblocked(s, record.id, 'started'); }
          await s.spend(1);
          const value: TaskValue = { ...record.value, state: args.state };
          if (args.state === 'open' && isClosed(from)) { delete value.doneAt; delete value.reason; }
          if (args.state === 'active' && value.startedAt === undefined) { value.startedAt = new Date(s.now); }
          await s.saveTask(value, { id: record.id, created: record.createdAt });
          if (args.state !== 'active') { await s.store.dropLease(record.id); }
          await s.moved(record.id, from, args.state, args.note);
          const row = await s.store.row(record.id);
          return ctx.done({ task: await s.keyedOne(row === undefined ? fallbackBrief(record) : briefOf(row, { now: s.now })) });
        });
      },
    },

    set_sub_status: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          const state = record.value.state;
          let next: string | undefined;
          if (subStatusKey(args.subStatus) !== '') {
            next = matchSubStatus(s.styles, state, args.subStatus);
            if (next === undefined) { throw invalid(subStatusProblem(s.styles, state, args.subStatus ?? '') ?? 'That sub-status doesn\'t fit.', [{ path: 'subStatus', message: 'not a sub-status of its state' }]); }
          }
          if (next !== record.value.subStatus) {
            await s.spend(1);
            const value: TaskValue = { ...record.value };
            if (next === undefined) { delete value.subStatus; } else { value.subStatus = next; }
            await s.saveTask(value, { id: record.id, created: record.createdAt });
            await s.subMoved(record.id, state, record.value.subStatus, next, args.note);
          }
          const row = await s.store.row(record.id);
          return ctx.done({ task: await s.keyedOne(row === undefined ? fallbackBrief(record) : briefOf(row, { now: s.now })) });
        });
      },
    },

    comment: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          await s.spend(1);
          const by = s.who.agent ? s.who.caller : s.who.id;
          const saved = await ctx.data.save(Comment, { task: args.task, body: args.body, by, byName: s.who.agent ? s.who.caller : s.who.name, byKind: s.who.agent ? 'agent' : 'person' });
          await emit(ctx, tasks.events['task.commented'], { task: record.id, name: record.value.name, comment: saved.id, by, text: clip(args.body) ?? '' });
          return ctx.done({ id: saved.id });
        });
      },
    },

    comments: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          await s.task(args.task);
          const page = await ctx.data.find(Comment, { query: { filters: [Filter.parse({ field: 'task', op: 'is', value: args.task })], limit: args.limit ?? 50, ...(args.cursor === undefined ? {} : { cursor: args.cursor }) } });
          return ctx.done({
            comments: page.items.map((item) => ({
              id: item.id, body: s.fence(item.value.body, item.value.byKind === 'person' ? item.value.by : undefined, 'task comment', item.id) ?? '', by: item.value.by,
              ...(item.value.byName === undefined ? {} : { byName: item.value.byName }), byKind: item.value.byKind, at: new Date(item.createdAt),
            })),
            ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
          });
        });
      },
    },

    attach: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const record = await s.task(args.task, 'editor');
          await s.spend(1);
          const by = s.who.agent ? s.who.caller : s.who.id;
          const saved = await ctx.data.save(Attachment, { task: args.task, name: args.name, uri: args.uri, ...(args.note === undefined ? {} : { note: args.note }), by });
          await emit(ctx, tasks.events['task.attached'], { task: record.id, name: record.value.name, attachment: saved.id, uri: args.uri, label: args.name, by });
          return ctx.done({ id: saved.id });
        });
      },
    },
  };
}

/** Empty one field an update clears. */
function clearField(task: TaskValue, key: (typeof CLEARABLE)[number]): void {
  switch (key) {
    case 'details': delete task.details; break;
    case 'result': delete task.result; break;
    case 'type': delete task.type; break;
    case 'assignee': delete task.assignee; break;
    case 'executor': delete task.executor; break;
    case 'estimate': delete task.estimate; break;
    case 'due': delete task.due; delete task.dueAllDay; break;
    case 'start': delete task.start; break;
    case 'scheduled': delete task.scheduled; break;
    case 'fields': delete task.fields; break;
    case 'subStatus': delete task.subStatus; break;
  }
}

/** A brief from a record alone, when its index row is missing (never, while the index is kept). */
function fallbackBrief(record: Pick<TaskRecord, 'id' | 'version' | 'value'>): TaskBrief {
  return {
    id: record.id, name: record.value.name, state: record.value.state, board: record.value.board, priority: record.value.priority,
    ...(record.value.subStatus === undefined ? {} : { subStatus: record.value.subStatus }),
    ...(record.value.type === undefined ? {} : { type: record.value.type }),
    ...(record.value.assignee === undefined ? {} : { assignee: record.value.assignee }),
    ...(record.value.due === undefined ? {} : { due: record.value.due }),
    ready: false, version: record.version,
  };
}

/** What is wrong with a completion's done-check answers: a check not answered, or answered as not passed. */
export function doneCheckProblems(type: TaskTypeValue | undefined, answers: ArgsOf<'complete'>['checks']): Array<{ path: string; message: string }> {
  const problems: Array<{ path: string; message: string }> = [];
  const given = new Map((answers ?? []).map((answer) => [answer.check, answer]));
  for (const check of type?.doneChecks ?? []) {
    const answer = given.get(check.key);
    if (answer === undefined) { problems.push({ path: 'checks', message: `Answer the done check "${check.key}": ${check.check}` }); continue; }
    if (!answer.passed) { problems.push({ path: 'checks', message: `The done check "${check.key}" did not pass (${check.check}): fix it first, or fail the task (tasks/fail) if it can't be done.` }); }
  }
  return problems;
}

/** The assignee filter of a list (`me` is the person). */
function assigneeFilter(s: Session, query: { me?: boolean | undefined; kind?: Assignee['kind'] | undefined; id?: string | undefined } | undefined): { assignee?: string; assigneePrefix?: string } {
  if (query === undefined) { return {}; }
  if (query.me === true) { return { assignee: `person:${s.who.id}` }; }
  if (query.kind !== undefined && query.id !== undefined) { return { assignee: `${query.kind}:${query.id}` }; }
  if (query.kind !== undefined) { return { assigneePrefix: `${query.kind}:` }; }
  return {};
}

/** The ids one direction of `related` reaches from a task, nearest first, up to `depth` steps for the walking ones. */
async function walkDirection(s: Session, id: string, direction: Direction, depth: number): Promise<string[]> {
  const step = async (frontier: readonly string[], kind: RelationKind, way: 'up' | 'down' | 'both'): Promise<string[]> => {
    const relations = await s.store.relationsTouching(frontier, [kind]);
    return relations.flatMap((r) => {
      const out: string[] = [];
      if ((way === 'down' || way === 'both') && frontier.includes(r.from)) { out.push(r.to); }
      if ((way === 'up' || way === 'both') && frontier.includes(r.to)) { out.push(r.from); }
      return out;
    });
  };
  const walkFrom = async (start: readonly string[], kind: RelationKind, way: 'up' | 'down' | 'both', steps: number): Promise<string[]> => {
    const found: string[] = [];
    const seen = new Set([id, ...start]);
    let frontier = [...start];
    for (let level = 0; level < steps && frontier.length > 0; level++) {
      const next = (await step(frontier, kind, way)).filter((x) => !seen.has(x));
      for (const x of next) { seen.add(x); found.push(x); }
      frontier = [...new Set(next)];
    }
    return [...new Set(found)];
  };
  switch (direction) {
    case 'parent': return walkFrom([id], 'parent', 'up', 1);
    case 'ancestors': return walkFrom([id], 'parent', 'up', depth);
    case 'children': return walkFrom([id], 'parent', 'down', 1);
    case 'descendants': return walkFrom([id], 'parent', 'down', depth);
    // what it waits for: its own blockers and its ancestors' (inherited), then theirs
    case 'dependencies': return walkFrom([id, ...await walkFrom([id], 'parent', 'up', Infinity)], 'blocks', 'up', depth);
    case 'dependents': return walkFrom([id], 'blocks', 'down', depth);
    case 'related': return walkFrom([id], 'related', 'both', 1);
    case 'duplicates': return walkFrom([id], 'duplicate', 'both', 1);
    case 'repeats': return walkFrom([id], 'repeat', 'both', depth);
    case 'discovered': return walkFrom([id], 'discovered', 'both', 1);
  }
}

/** A key or id of a create call, resolved. */
type Ref = { readonly key: number } | { readonly id: string; readonly row: IndexRow };

/**
 * Make a plan, all or nothing: every task's board, type, fields, categories and references are checked, and every
 * new ordering link is checked for a loop against the graph as it would be, before anything is saved; then the
 * records are saved (removed again if one fails) and the index and relations written in one transaction.
 */
export async function createPlan(s: Session, args: ArgsOf<'create'>): Promise<{ created: Array<{ key?: string; id: string; name: string; ready: boolean }>; relations: number; skipped?: string }> {
  // a repeat series' next task: skipped while the last is open (decided), else linked to it as a repeat
  let repeat: { series: SeriesRow; last: string | undefined } | undefined;
  if (args.repeat !== undefined) {
    if (args.tasks.length !== 1 || (args.links ?? []).length > 0) { throw invalid('A repeat makes one task, with no links.', [{ path: 'repeat', message: 'one task' }]); }
    const gate = await repeatGate(s, args.repeat.series);
    if ('skip' in gate) { return { created: [], relations: 0, skipped: gate.skip }; }
    repeat = gate;
  }
  const last = repeat?.last;
  const items = last === undefined ? args.tasks : args.tasks.map((item) => ({ ...item, repeatOf: last }));
  if (items.length > s.limits.tasksPerCall) { throw invalid(`One call makes at most ${s.limits.tasksPerCall} tasks (the tasks config's tasksPerCall); split the plan.`, [{ path: 'tasks', message: 'too many' }]); }
  const keys = new Map<string, number>();
  for (const [i, item] of items.entries()) {
    if (item.key === undefined) { continue; }
    if (keys.has(item.key)) { throw invalid(`The key "${item.key}" names two tasks; give each its own.`, [{ path: `tasks.${i}.key`, message: 'used twice' }]); }
    keys.set(item.key, i);
  }
  const existing = new Map<string, IndexRow>();
  const resolve = async (ref: string, path: string): Promise<Ref> => {
    const key = keys.get(ref);
    if (key !== undefined) { return { key }; }
    const known = existing.get(ref) ?? await s.store.row(ref);
    if (known === undefined) { throw invalid(`"${ref}" is neither a key of this call nor a task id.`, [{ path, message: 'unknown task' }]); }
    await s.require(known.board, 'viewer');
    existing.set(ref, known);
    return { id: ref, row: known };
  };
  // links as refs: each task's own, then the call's
  const links: Array<{ from: Ref; to: Ref; kind: RelationKind; path: string }> = [];
  const self = (i: number): Ref => ({ key: i });
  for (const [i, item] of items.entries()) {
    if (item.parent !== undefined) { links.push({ from: await resolve(item.parent, `tasks.${i}.parent`), to: self(i), kind: 'parent', path: `tasks.${i}.parent` }); }
    for (const [j, b] of (item.blockedBy ?? []).entries()) { links.push({ from: await resolve(b, `tasks.${i}.blockedBy.${j}`), to: self(i), kind: 'blocks', path: `tasks.${i}.blockedBy.${j}` }); }
    for (const [j, r] of (item.related ?? []).entries()) { links.push({ from: self(i), to: await resolve(r, `tasks.${i}.related.${j}`), kind: 'related', path: `tasks.${i}.related.${j}` }); }
    if (item.discoveredFrom !== undefined) { links.push({ from: self(i), to: await resolve(item.discoveredFrom, `tasks.${i}.discoveredFrom`), kind: 'discovered', path: `tasks.${i}.discoveredFrom` }); }
    if (item.repeatOf !== undefined) { links.push({ from: self(i), to: await resolve(item.repeatOf, `tasks.${i}.repeatOf`), kind: 'repeat', path: `tasks.${i}.repeatOf` }); }
  }
  for (const [i, link] of (args.links ?? []).entries()) {
    links.push({ from: await resolve(link.from, `links.${i}.from`), to: await resolve(link.to, `links.${i}.to`), kind: link.kind, path: `links.${i}` });
  }

  // boards: given, else the parent's (a key's parent resolved first), else the person's own
  const boards = new Array<string | undefined>(items.length).fill(undefined);
  const parentOf = new Map<number, Ref>();
  for (const link of links) { if (link.kind === 'parent' && 'key' in link.to) { parentOf.set(link.to.key, link.from); } }
  let own: string | undefined;
  const boardOf = async (i: number, seen: Set<number> = new Set()): Promise<string> => {
    const had = boards[i];
    if (had !== undefined) { return had; }
    const item = items[i];
    let board = item?.board;
    if (board === undefined) {
      const parent = parentOf.get(i);
      if (parent !== undefined && 'id' in parent) { board = parent.row.board; }
      if (parent !== undefined && 'key' in parent && !seen.has(parent.key)) { board = await boardOf(parent.key, new Set([...seen, i])); }
    }
    if (board === undefined) { own ??= await s.ownBoard(); board = own; }
    boards[i] = board;
    return board;
  };
  const checked = new Set<string>();
  for (const i of items.keys()) {
    const board = await boardOf(i);
    if (!checked.has(board)) { await s.require(board, 'editor'); checked.add(board); }
  }
  // linking an existing task changes it: editor on its board
  for (const link of links) {
    for (const end of [link.from, link.to]) {
      if ('id' in end && !checked.has(end.row.board)) { await s.require(end.row.board, 'editor'); checked.add(end.row.board); }
    }
  }
  for (const board of checked) {
    const adding = boards.filter((b) => b === board).length;
    if (adding > 0 && await s.store.openOnBoard(board) + adding > s.limits.tasksPerBoard) {
      throw refused(`That board would hold more than ${s.limits.tasksPerBoard} open tasks (the tasks config's tasksPerBoard). Finish or cancel some first.`, 'board-full');
    }
  }

  // types, fields and categories
  const values: TaskValue[] = [];
  for (const [i, item] of items.entries()) {
    const board = boards[i] ?? await boardOf(i);
    const type = item.type === undefined ? undefined : await s.typeOf(item.type, board);
    if (item.type !== undefined && type === undefined) { throw invalid(`There is no task type "${item.type}" for this board. tasks/setup lists them; tasks/type_propose asks for a new one.`, [{ path: `tasks.${i}.type`, message: 'unknown type' }]); }
    const problems = fieldProblems(type?.value, item.fields, `tasks.${i}`);
    if (problems.length > 0) { throw invalid('Some field values don\'t fit their task type.', problems); }
    const categories = await s.categoriesFor(item.categories ?? [], board);
    if (categories.unknown.length > 0) { throw invalid(`No such categories for this board: ${categories.unknown.join(', ')}. tasks/setup lists them; tasks/category_propose asks for a new one.`, [{ path: `tasks.${i}.categories`, message: 'unknown category' }]); }
    if (item.subStatus !== undefined && subStatusKey(item.subStatus) !== '') {
      const problem = subStatusProblem(s.styles, item.state ?? 'open', item.subStatus);
      if (problem !== undefined) { throw invalid(problem, [{ path: `tasks.${i}.subStatus`, message: 'not a sub-status of its state' }]); }
    }
    // a key's id isn't known until it is saved: `source.from` names existing tasks only (the relation refs link keys)
    const existingOnly = (ref: string | undefined): string | undefined => (ref === undefined || keys.has(ref) ? undefined : ref);
    const value = newTaskValue(s, { ...item, categories: categories.ids, ...(type === undefined ? {} : { type: type.id }) }, board, type?.value, { discoveredFrom: existingOnly(item.discoveredFrom), repeatOf: existingOnly(item.repeatOf) });
    values.push(repeat === undefined ? value : { ...value, source: { how: 'repeat', from: repeat.series.id } });
  }

  // loops: every new ordering link against the graph as it would be, one at a time
  const { graph } = await loadGraph(s.store);
  const temp = (ref: Ref): string => ('key' in ref ? `new:${ref.key}` : ref.id);
  const nodes: GraphTask[] = [...graph.tasks.values(), ...values.map((value, i) => ({ id: `new:${i}`, state: value.state, name: value.name }))];
  let relations: Relation[] = [...graph.relations];
  const seenLinks = new Set<string>();
  const extra: Array<{ relation: Relation; path: string }> = [];
  for (const link of links) {
    const relation = normalRelation({ from: temp(link.from), to: temp(link.to), kind: link.kind });
    const id = `${relation.from}\n${relation.to}\n${relation.kind}`;
    if (seenLinks.has(id)) { continue; }
    seenLinks.add(id);
    if (['parent', 'blocks'].includes(relation.kind)) {
      const problem = new TaskGraph(nodes, relations).relationProblem(relation);
      if (problem !== undefined) { throw invalid(problem.replace(/"([^"]*)" \(new:\d+\)/g, '"$1"'), [{ path: link.path, message: 'closes a loop or repeats a link' }]); }
      relations = [...relations, relation];
    } else if (relation.from === relation.to) {
      throw invalid(`A task can't be ${RELATION_WORDS[relation.kind]} itself.`, [{ path: link.path, message: 'self' }]);
    }
    extra.push({ relation, path: link.path });
  }

  // each relation as a ref on the task that holds it (`links.ts`), by temporary id; a related pair is held by a new
  // task where there is one (the later, between two), so an existing task changes only when it must
  const want = new Map<string, TaskValue>(values.map((value, i) => [`new:${i}`, value]));
  const linked = new Map<string, TaskRecord>();
  const order = (id: string): number => (id.startsWith('new:') ? Number(id.slice(4)) : -1);
  for (const { relation, path } of extra) {
    const holder = relation.kind === 'related' ? (order(relation.to) > order(relation.from) ? relation.to : relation.from) : holderOf(relation).holder;
    let value = want.get(holder);
    if (value === undefined) {
      const record = await s.task(holder, 'editor');
      linked.set(holder, record);
      value = record.value;
    }
    const next = withLink(value, holder, relation);
    if ('problem' in next) { throw invalid(next.problem.replace(/"([^"]*)" \(new:\d+\)/g, '"$1"'), [{ path, message: 'one only' }]); }
    want.set(holder, next);
  }
  await s.spend(items.length + extra.length);

  // save the records, each after the new tasks it names where it can (a task naming a later one is saved again once
  // that one has its id), then the existing tasks the plan links; if one fails, remove the ones made, so nothing is half made
  const made: Array<TaskRecord | undefined> = new Array<TaskRecord | undefined>(values.length).fill(undefined);
  const real = (tempId: string): string | undefined => (tempId.startsWith('new:') ? made[Number(tempId.slice(4))]?.id : tempId);
  const named = (value: TaskValue | undefined): number[] => (value === undefined ? [] : LINK_FIELDS.flatMap((field) => idsIn(value, field)).filter((id) => id.startsWith('new:')).map((id) => Number(id.slice(4))));
  const saveOrder: number[] = [];
  const pending = new Set(values.keys());
  while (pending.size > 0) {
    const next = [...pending].find((i) => named(want.get(`new:${i}`)).every((j) => j === i || !pending.has(j))) ?? Math.min(...pending);
    saveOrder.push(next);
    pending.delete(next);
  }
  const changedExisting: string[] = [];
  try {
    const again: number[] = [];
    for (const i of saveOrder) {
      const full = want.get(`new:${i}`) ?? values[i];
      if (full === undefined) { continue; }
      const value = mapLinks(full, real);
      const saved = await saveTaskRecord(s.ctx.data, value);
      made[i] = recordOfSaved(saved);
      if (named(full).some((j) => made[j] === undefined)) { again.push(i); }
    }
    for (const i of again) {
      const had = made[i];
      const full = want.get(`new:${i}`);
      if (had === undefined || full === undefined) { continue; }
      made[i] = recordOfSaved(await saveTaskRecord(s.ctx.data, mapLinks(full, real), { id: had.id, expect: had.version }));
    }
    for (const [id, record] of linked) {
      const full = want.get(id);
      if (full === undefined || full === record.value) { continue; }
      await saveTaskRecord(s.ctx.data, mapLinks(full, real), { id, expect: record.version });
      changedExisting.push(id);
    }
  } catch (error) {
    for (const record of made) { if (record !== undefined) { await s.ctx.data.remove(Task, record.id).catch(() => false); } }
    // the hub cleared the existing tasks' refs to the removed ones: their index follows
    for (const id of changedExisting) {
      const record = await s.ctx.data.get(Task, id);
      if (record !== undefined) { await indexTask(s.store, id, record.version, record.value, { created: linked.get(id)?.createdAt ?? record.createdAt, updated: record.updatedAt }); }
    }
    if (error instanceof Error && /version|expect|conflict|moved/i.test(error.message)) {
      throw refused('Someone changed a task this plan links to while it was being made: nothing was made. Call again.', 'conflict');
    }
    throw error;
  }
  const saved = made.filter((record): record is TaskRecord => record !== undefined);
  const relinked = await Promise.all(changedExisting.map(async (id) => ({ id, record: await s.ctx.data.get(Task, id) })));
  await s.store.tx(async (tx) => {
    for (const record of saved) {
      await indexTask(s.store, record.id, record.version, record.value, { created: record.createdAt, updated: record.updatedAt }, tx);
      await s.store.addTransition({ task: record.id, from: undefined, to: record.value.state, toSub: record.value.subStatus, by: s.who.caller, run: s.ctx.run.id, note: 'Made.', at: s.now }, tx);
    }
    for (const { id, record } of relinked) {
      if (record !== undefined) { await indexTask(s.store, id, record.version, record.value, { created: linked.get(id)?.createdAt ?? record.createdAt, updated: record.updatedAt }, tx); }
    }
  });
  await refreshGraph(s.store, s.now, true);
  for (const record of saved) {
    await s.audit('task.made', record.id, { name: record.value.name.slice(0, 300), state: record.value.state, board: record.value.board, version: record.version });
    if (record.value.assignee !== undefined) { await s.tell(record.value.assignee, record.id, `Assigned to you: ${record.value.name}`, `${s.who.agent ? s.who.caller : s.who.name} made this task for you.`); }
    await assigned(s.ctx, { task: record.id, value: record.value, from: undefined, executorFrom: undefined, by: s.who.caller });
  }
  s.deps.nudge?.();
  const first = saved[0];
  if (repeat !== undefined && first !== undefined) { await repeatMade(s, repeat.series, first.id); }
  const rows = new Map((await s.store.rows(saved.map((r) => r.id))).map((row) => [row.id, row]));
  return {
    created: saved.map((record, i) => ({ ...keyOf(items[i]), id: record.id, name: record.value.name, ready: rows.get(record.id)?.ready ?? false })),
    relations: extra.length,
  };
}

/**
 * Types or categories (ids) as another board has them: each becomes that board's one of the same key where the board
 * may not use it but has one of that key; else it stays.
 */
async function sameOnBoard(s: Session, ids: readonly string[], board: string, kind: 'type' | 'category'): Promise<string[]> {
  const lookup = await s.lookup();
  return [...new Set(ids.map((id) => {
    const had = kind === 'type' ? lookup.typeById(id) : lookup.categoryById(id);
    if (had === undefined || had.value.board === undefined || had.value.board === board) { return id; }
    return (kind === 'type' ? lookup.type(had.value.key, board) : lookup.category(had.value.key, board))?.id ?? id;
  }))];
}

/** A saved task record as the fns hold it. */
function recordOfSaved(saved: { id: string; version: number; value: TaskValue; createdAt: number; updatedAt: number; updatedBy?: string | undefined }): TaskRecord {
  return { id: saved.id, version: saved.version, value: saved.value, createdAt: saved.createdAt, updatedAt: saved.updatedAt, updatedBy: saved.updatedBy };
}

/** A create item's key, when it has one. */
function keyOf(item: NewTask | undefined): { key?: string } {
  return item?.key === undefined ? {} : { key: item.key };
}

/** A new task's record value from a create call's item. */
function newTaskValue(s: Session, item: NewTask, board: string, type: TaskTypeValue | undefined, refs: { discoveredFrom: string | undefined; repeatOf: string | undefined }): TaskValue {
  const estimate = item.estimate ?? type?.defaultEstimate;
  const due = item.due === undefined ? undefined : s.instant(item.due);
  const discovered = item.discoveredFrom;
  const from = (ref: string | undefined) => (ref === undefined ? {} : { from: ref });
  const state = item.state ?? 'open';
  // a new task starts at its state's default sub-status, unless it names one its state lists
  const subStatus = matchSubStatus(s.styles, state, item.subStatus) ?? defaultSubStatus(s.styles, state);
  const value: TaskValue = {
    name: item.name,
    state,
    ...(subStatus === undefined ? {} : { subStatus }),
    board,
    categories: [...new Set(item.categories ?? [])],
    priority: item.priority ?? 'normal',
    createdBy: { actor: s.who.caller, by: s.who.agent ? 'agent' : 'person', run: s.ctx.run.id, ...(s.ctx.run.session === undefined ? {} : { chat: s.ctx.run.session }) },
    source: discovered === undefined ? (item.repeatOf === undefined ? { how: 'made' } : { how: 'repeat', ...from(refs.repeatOf) }) : { how: 'discovered', ...from(refs.discoveredFrom) },
    ...(refs.repeatOf === undefined ? {} : { repeatOf: refs.repeatOf }),
    ...(item.details === undefined ? {} : { details: item.details }),
    ...(item.type === undefined ? {} : { type: item.type }),
    ...(estimate === undefined ? {} : { estimate, baseline: estimate }),
    ...(due === undefined ? {} : { due: due.at, dueAllDay: due.allDay }),
    ...(item.start === undefined ? {} : { start: s.instant(item.start).at }),
    ...(item.scheduled === undefined ? {} : { scheduled: s.instant(item.scheduled).at }),
    ...(item.assignee === undefined ? {} : { assignee: item.assignee }),
    ...((item.executor ?? type?.defaultExecutor) === undefined ? {} : { executor: item.executor ?? type?.defaultExecutor ?? '' }),
    ...(item.fields === undefined ? {} : { fields: item.fields }),
  };
  return value;
}
