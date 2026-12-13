/**
 * The `tasks/executor` kind: every executor is a saved fn of it (made by `executor_save`), so its runs are hub runs as
 * the executor's owner, with the owner's permissions, approvals and budget, the executor's spend per run as the run's
 * `maxSpend`, and its approval mode on every run (`each` asks each time, `once` asks with "always" offered, `never`
 * lets runs go ahead: `executor_save` records that choice with `hub/fns_allow_runs`).
 *
 * One run works one task (`{ task }`):
 *
 * 1. **Claim**: a lease held by `executor:<id>`, renewed while the target works, so a dead run's claim runs out and the
 *    task goes back to open. A chat target is not claimed: the chat's agent claims it with `tasks/claim` itself.
 * 2. **Start the target** with the task written out (`brief.ts`: details, type instructions and done checks, the plan
 *    around it): a fn (an agent fn too) with the task in its `taskArg`; `hub/chat_send` into a chat; a Claude Code
 *    session in a folder (`claude/start_session`, waiting for its first turn); or a tool of another hub's MCP endpoint.
 * 3. **Finish**: the answer becomes the task's result and its actual cost is what the run spent (its own and its
 *    children's, from `hub/run_get`). Done only when the type's done checks are answered as passed; otherwise, or when
 *    the type asks for review, it goes to review. A failure makes it failed. When the doer finished or failed the task
 *    itself (an agent with the tasks fns), that stands.
 * 4. **Report** to the assignee, who stays responsible (decided): a person or group through the outbox; with no
 *    assignee, the executor's owner.
 */
import { Json, KindDescription } from '@fnloom/core';
import { g, wireType, type FnCall, type KindCheckCtx, type KindImpl, type KindRunCtx, type OwnOf } from '@fnloom/sdk';
import { z } from 'zod';
import { ExecRunResult, limitsOf, stored, tasks, type EXEC_OUTCOMES, type ExecutorPayload, type LimitsInput, type TasksContract } from '../../shared/index.ts';
import { isClosed } from '../../shared/states.ts';
import type { ExecutorValue, TaskValue } from '../../shared/types.ts';
import { finish, mustBeUnblocked, spentBy } from '../fns.ts';
import { clip, emit } from '../events.ts';
import { Refused, Session, type ServiceDeps, type TaskCtx } from '../service.ts';
import type { TasksDb } from '../store.ts';
import { briefText, resultOf, unprovenChecks } from './brief.ts';
import { blocker } from './limits.ts';
import { callRemoteTool, hostOf } from './remote.ts';
import { execOf, type ExecStatus } from './store.ts';

const { Executor } = stored;

type Own = OwnOf<TasksContract['defs'], TasksDb>;
export type ExecKindCtx = KindRunCtx<LimitsInput, Own>;
type Outcome = Awaited<ReturnType<KindImpl<ExecutorPayload, LimitsInput, Own>['run']>>;
type ExecOutcomeName = (typeof EXEC_OUTCOMES)[number];

/** The args of an executor run. */
export const ExecArgs = g.obj({ task: g.field(g.text({ minLength: 1, maxLength: 128 }), { docs: 'The task to work on.' }) });
const ArgsZ = z.object({ task: z.string().min(1) });

/** Who holds a task an executor works on. */
export const holderOf = (executor: string): string => `executor:${executor}`;

/** The fns a target calls, for the hub's dep check. */
export function targetDeps(payload: ExecutorPayload): string[] {
  const t = payload.target;
  switch (t.kind) {
    case 'fn': return t.fn === undefined ? [] : [t.fn];
    case 'chat': return ['hub/chat_send'];
    case 'claude': return ['claude/start_session'];
    case 'hub': return [];
  }
}

/** What is missing from a target, in words. */
export function targetProblems(target: ExecutorValue['target']): string[] {
  switch (target.kind) {
    case 'fn': return target.fn === undefined ? ['A fn executor names its fn.'] : [];
    case 'chat': return target.chat === undefined ? ['A chat executor names its chat (its session id).'] : [];
    case 'claude': return target.folder === undefined ? ['A Claude Code executor names its folder.'] : [];
    case 'hub': return [
      ...(target.url === undefined || hostOf(target.url) === undefined ? ['An executor on another hub names that hub\'s MCP endpoint (https://…/mcp/<slug>).'] : []),
      ...(target.tool === undefined ? ['An executor on another hub names the tool it calls there.'] : []),
      ...(target.credential === undefined ? ['An executor on another hub names the vault entry with its secret.'] : []),
    ];
  }
}

/** The args a fn or remote tool gets: the fixed ones, and the task in `taskArg`. */
function targetArgs(target: ExecutorValue['target'], text: string): Record<string, Json> {
  const args: Record<string, Json> = {};
  for (const arg of target.args ?? []) { args[arg.name] = arg.value; }
  args[target.taskArg ?? 'task'] = text;
  return args;
}

/** The executor kind, built from the clock and the edition. */
export function executorKind(deps: ServiceDeps): KindImpl<ExecutorPayload, LimitsInput, Own> {
  return {
    check: async (payload: ExecutorPayload, ctx: KindCheckCtx) => {
      const problems = targetProblems(payload.target);
      if (payload.target.kind === 'fn' && payload.target.fn !== undefined && await ctx.fn(payload.target.fn) === undefined) {
        problems.push(`${payload.target.fn} is not a fn its owner can run.`);
      }
      return problems;
    },
    describe: (payload: ExecutorPayload) => {
      const credential = payload.target.kind === 'hub' ? payload.target.credential : undefined;
      const host = payload.target.url === undefined ? undefined : hostOf(payload.target.url);
      return Promise.resolve(KindDescription.parse({
        args: wireType(ExecArgs),
        returns: wireType(ExecRunResult),
        deps: [...targetDeps(payload), 'hub/run_get'],
        operations: { cancel: true, pause: false, undo: false, background: true },
        effects: { mode: 'write', free: true },
        ...(payload.approval === 'never' ? {} : { approval: { preview: true, remember: payload.approval === 'once' } }),
        ...(credential === undefined ? {} : { needs: [{ name: credential, secret: true, label: `${payload.name}: the other hub's secret`, ...(host === undefined ? {} : { hosts: [host] }) }] }),
        examples: [{ args: { task: 'rec_01HZX3' }, note: `${payload.name} works on one task now.` }],
      }));
    },
    preview: (payload, args) => {
      const task = ArgsZ.safeParse(args).data?.task ?? 'a task';
      const where = payload.target.kind === 'fn' ? `with ${payload.target.fn ?? ''}` : payload.target.kind === 'chat' ? `in the chat ${payload.target.chat ?? ''}` : payload.target.kind === 'claude' ? `with Claude Code in ${payload.target.folder ?? ''}` : `on ${payload.target.url ?? 'another hub'}`;
      return Promise.resolve({ preview: { title: `${payload.name}: work on a task`, parts: [{ type: 'text' as const, text: `**${payload.name}** works on task ${task} ${where}, and reports to its assignee.` }], irreversible: false } });
    },
    run: (payload, args, ctx) => runExecutor(deps, payload, ArgsZ.parse(args).task, ctx),
  };
}

/** One executor run on one task. */
export async function runExecutor(deps: ServiceDeps, payload: ExecutorPayload, taskId: string, ctx: ExecKindCtx): Promise<Outcome> {
  const taskCtx: TaskCtx = ctx;
  const s = new Session(taskCtx, deps);
  const exec = execOf(s.store);
  const runGet = (a: { run: string }): FnCall<Json> => ctx.call('hub/run_get', a);
  const row = await exec.runByHubRun(ctx.run.id) ?? await (async () => {
    // a run nobody queued: "run now" from the fn's page
    const id = `run:${ctx.run.id}`;
    const board = (await s.store.row(taskId))?.board ?? '';
    await exec.addRun({ id, task: taskId, executor: payload.executor, board, run: ctx.run.id, status: 'running', trigger: 'request', batch: null, started: s.now });
    return { id, trigger: 'request' as const };
  })();
  await exec.update(row.id, { status: 'running', run: ctx.run.id });
  const indexed = await s.store.row(taskId);
  const told = { exec: row.id, task: taskId, name: indexed?.name ?? taskId, board: indexed?.board ?? '', executor: payload.executor, executorName: payload.name, run: ctx.run.id };
  await emit(ctx, tasks.events['executor.run_started'], { ...told, trigger: row.trigger });

  const end = async (outcome: ExecOutcomeName, task: { state: TaskValue['state'] }, extra: { result?: string; note?: string; status?: ExecStatus } = {}): Promise<Outcome> => {
    const spent = await spentBy(runGet, ctx.run.id);
    const status: ExecStatus = extra.status ?? (outcome === 'failed' || outcome === 'timeout' ? 'failed' : outcome === 'refused' ? 'refused' : outcome === 'cancelled' ? 'cancelled' : outcome === 'sent' ? 'sent' : 'done');
    const ended = deps.clock();
    await exec.update(row.id, { status, ended, spent, ...(extra.note === undefined ? {} : { note: extra.note }) });
    await emit(ctx, tasks.events['executor.run_finished'], { ...told, outcome, spent, ms: Math.max(0, ended - s.now), ...(extra.note === undefined ? {} : { note: clip(extra.note) ?? '' }) });
    return ctx.done({ task: taskId, state: task.state, outcome, ...(extra.result === undefined ? {} : { result: extra.result.slice(0, 4000) }), ...(spent > 0 ? { spent } : {}), ...(extra.note === undefined ? {} : { note: extra.note }) });
  };

  let record;
  try {
    record = await s.task(taskId, 'editor');
  } catch (error) {
    if (error instanceof Refused) { return end('refused', { state: 'open' }, { note: error.message }); }
    throw error;
  }
  const executor = (await ctx.data.get(Executor, payload.executor))?.value;
  if (executor === undefined) { return end('refused', record.value, { note: `The executor ${payload.executor} is gone.` }); }
  const board = await s.store.board(record.value.board);
  const boardRecord = await ctx.data.get(stored.Board, record.value.board);
  const stop = await blocker({
    exec, id: payload.executor, executor, boardId: record.value.board, limits: limitsOf(ctx.config), edition: deps.edition, now: s.now,
    board: { name: board?.name ?? record.value.board, paused: board?.paused === true, spendCap: boardRecord?.value.spendCap },
  });
  // runs per day and how many at once were the dispatcher's to keep; the rest holds for a run started by hand too
  if (stop !== undefined && !stop.wait) { return end('refused', record.value, { note: stop.why }); }
  if (isClosed(record.value.state) || record.value.state === 'review' || record.value.state === 'draft' || record.value.state === 'waiting') {
    return end('skipped', record.value, { note: `"${record.value.name}" is ${record.value.state}: nothing to do.` });
  }

  const type = (await s.taskType(record.value))?.value;
  const claims = payload.target.kind !== 'chat';
  const holder = holderOf(payload.executor);
  const lease = s.limits.lease;
  if (claims) {
    try {
      await mustBeUnblocked(s, record.id, 'started');
    } catch (error) {
      if (error instanceof Refused) { return end('skipped', record.value, { note: error.message }); }
      throw error;
    }
    if (!await s.store.takeLease(record.id, holder, s.now + lease, s.now)) {
      const held = await s.store.row(record.id);
      return end('skipped', record.value, { note: `${held?.lease_holder ?? 'Someone'} holds "${record.value.name}".` });
    }
    await emit(ctx, tasks.events['task.claimed'], { task: record.id, name: record.value.name, board: record.value.board, holder, until: new Date(s.now + lease) });
    if (record.value.state !== 'active') {
      record = await s.saveTask({ ...record.value, state: 'active', ...(record.value.startedAt === undefined ? { startedAt: new Date(s.now) } : {}) }, { id: record.id, created: record.createdAt });
      await s.moved(record.id, 'open', 'active', `${executor.name} started on it.`);
    }
    await s.store.addRun(record.id, ctx.run.id, 0);
  }

  const text = await briefText(s, { id: record.id, task: record.value, type, executor, claimed: claims });
  // keep the claim while the target works: renewed a few times per lease
  const renew = claims ? setInterval(() => { void s.store.takeLease(taskId, holder, deps.clock() + lease, deps.clock()).catch(() => undefined); }, Math.max(1_000, Math.floor(lease / 3))) : undefined;
  let answer: { ok: true; result: Json } | { ok: false; reason: string; cancelled: boolean };
  try {
    answer = await callTarget(payload, text, record.value.name, ctx);
  } finally {
    if (renew !== undefined) { clearInterval(renew); }
  }

  const after = await s.task(taskId, 'editor');
  const s2 = new Session(taskCtx, deps);
  if (!claims) {
    if (!answer.ok) {
      await s2.tell(after.value.assignee, taskId, `Couldn't hand over: ${after.value.name}`, `${executor.name} couldn't send it to its chat: ${answer.reason}`);
      return end('failed', after.value, { note: answer.reason });
    }
    return end('sent', after.value, { note: `Sent to the chat ${payload.target.chat ?? ''}: its agent claims and finishes it.` });
  }
  const stillOurs = after.value.state === 'active' && (await s2.store.row(taskId))?.lease_holder === holder;
  if (!stillOurs) {
    // the doer finished, failed or gave it back itself, with the tasks fns
    await s2.store.row(taskId).then(async (r) => { if (r?.lease_holder === holder) { await s2.store.dropLease(taskId); } });
    const outcome: ExecOutcomeName = after.value.state === 'done' ? 'done' : after.value.state === 'review' ? 'review' : after.value.state === 'failed' ? 'failed' : 'released';
    return end(outcome, after.value, { ...(answer.ok ? {} : { note: answer.reason }) });
  }
  if (!answer.ok) {
    await s2.store.dropLease(taskId);
    if (answer.cancelled) {
      await s2.saveTask({ ...after.value, state: 'open' }, { id: taskId, created: after.createdAt });
      await s2.moved(taskId, 'active', 'open', `${executor.name}'s run was cancelled.`);
      await emit(ctx, tasks.events['task.released'], { task: taskId, name: after.value.name, board: after.value.board, holder, note: `${executor.name}'s run was cancelled.` });
      return end('cancelled', { state: 'open' }, { note: answer.reason });
    }
    const spent = await spentBy(runGet, ctx.run.id);
    await s2.saveTask({ ...after.value, state: 'failed', reason: answer.reason, ...(spent > 0 ? { spent } : {}) }, { id: taskId, created: after.createdAt });
    if (spent > 0) { await s2.store.setSpent(taskId, spent); }
    await s2.moved(taskId, 'active', 'failed', answer.reason, { execRun: ctx.run.id });
    await report(s2, taskId, after.value, `Task failed: ${after.value.name}`, `${executor.name}: ${answer.reason}`);
    return end('failed', { state: 'failed' }, { note: answer.reason });
  }
  const { text: result, checks } = resultOf(answer.result);
  const unproven = unprovenChecks(type, checks);
  const known = new Set((type?.doneChecks ?? []).map((c) => c.key));
  const checkAnswers = (checks ?? []).filter((c) => known.has(c.check)).map((c) => ({ check: c.check, passed: c.passed, ...(c.note === undefined ? {} : { note: c.note.slice(0, 2000) }) }));
  const done = await finish(s2, after, {
    ...(result === undefined ? {} : { result }),
    ...(checkAnswers.length === 0 ? {} : { checks: checkAnswers }),
  }, runGet, `Finished by ${executor.name}.`, unproven.length === 0 ? {} : { review: `${executor.name} finished it, but a person must check it: ${unproven.join('; ')}.` });
  if (done.task.state === 'done') {
    await report(s2, taskId, after.value, `Done: ${after.value.name}`, `${executor.name} finished it${result === undefined ? '.' : `: ${result.replace(/\s+/g, ' ').slice(0, 100)}`}`);
  }
  return end(done.task.state === 'done' ? 'done' : 'review', done.task, { ...(result === undefined ? {} : { result }) });
}

/** Tell a task's assignee how its executor's run went; with no assignee, the executor's owner (the run's person). */
async function report(s: Session, id: string, task: TaskValue, title: string, body: string): Promise<void> {
  if (task.assignee !== undefined && (task.assignee.kind === 'person' || task.assignee.kind === 'group')) {
    await s.tell(task.assignee, id, title, body);
    return;
  }
  await s.ctx.notify({ title, body: body.slice(0, 160) }).catch(() => undefined);
}

/** Hand the task to the executor's target and wait for its answer. */
async function callTarget(payload: ExecutorPayload, text: string, name: string, ctx: ExecKindCtx): Promise<{ ok: true; result: Json } | { ok: false; reason: string; cancelled: boolean }> {
  const t = payload.target;
  if (t.kind === 'hub') {
    try {
      const secret = await ctx.vault.get(t.credential ?? '', { host: hostOf(t.url ?? '') ?? '' });
      if (typeof secret !== 'string') { return { ok: false, reason: `The vault entry ${t.credential ?? ''} has no secret.`, cancelled: false }; }
      const result = await callRemoteTool(ctx.fetch, { url: t.url ?? '', secret, tool: t.tool ?? '', args: targetArgs(t, text), signal: ctx.signal });
      return { ok: true, result: toJson(result) };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error), cancelled: ctx.signal.aborted };
    }
  }
  if (t.kind === 'fn' && t.fn === undefined) { return { ok: false, reason: 'The executor names no fn.', cancelled: false }; }
  const call = t.kind === 'fn' && t.fn !== undefined ? ctx.call(t.fn, targetArgs(t, text), { key: 'target' })
    : t.kind === 'chat' ? ctx.call('hub/chat_send', { to: [t.chat ?? ''], text }, { key: 'target' })
      : ctx.call('claude/start_session', { folder: t.folder ?? '', prompt: text, title: name.slice(0, 80), wait: true }, { key: 'target' });
  const settled = await call.settled;
  switch (settled.status) {
    case 'done': return { ok: true, result: settled.result };
    case 'failed': return { ok: false, reason: settled.error.message, cancelled: false };
    case 'cancelled': return { ok: false, reason: 'It was cancelled.', cancelled: true };
  }
}

/** Any value as JSON. */
function toJson(value: unknown): Json {
  return value === undefined ? null : Json.parse(JSON.parse(JSON.stringify(value)));
}
