/**
 * The runs slice: a turn's fn tree, the run and LLM call inspectors, moving a run to the background, undoing a turn,
 * what waits on the person in a session (so a reload shows it again), approvals, answers to handlers a run asked a person, renderer actions and form submissions, and the session state
 * a renderer draws from. Every record is checked against what the person may see first (404 otherwise), and an
 * approval or handler call that is already settled answers 409 before its module is asked.
 */
import { reject } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { runsSlice, compact, RunSummary, type InstanceName, type Json, type QualifiedName, type LlmInteraction, type Run, type RunId, type SessionId, type TreeLlmCall, type TreeNode, type Turn, type TurnId, type UserView } from '@fnloom/core';
import { selectOf, type HubStore } from '../../store/index.ts';
import { subagentTurns } from '../../chat/subagents.ts';
import type { HubServices } from '../../boot/index.ts';
import { personOperations } from '../person-ops.ts';
import { openPersonTurn, refuseChatViewer, visibleRun, visibleSession, visibleTurn, type FullHandlers } from './access.ts';
import { causeOf, noAccount, RunRefused } from '../../execution/errors.ts';
import { allRows, someRows } from '../../store/rows.ts';
import type { authPlugin } from './auth.ts';
import type { HubReads } from '../reads.ts';
import { withEditOffer } from '../../execution/edits.ts';
import { controlRun, runControlsOf } from './run-controls.ts';


/** A turn's fn tree from its runs and LLM calls: children under their parent, each in the order it started. */
export function buildTree(turn: Pick<Turn, 'root'>, runs: readonly Run[], calls: readonly LlmInteraction[]): TreeNode | undefined {
  const children = new Map<RunId | undefined, Run[]>();
  for (const run of runs) {
    const siblings = children.get(run.parent) ?? [];
    siblings.push(run);
    children.set(run.parent, siblings);
  }
  const node = (run: Run): TreeNode => ({
    run: RunSummary.parse(run),
    llmCalls: stepCalls(calls.filter((call) => call.run === run.id)),
    children: (children.get(run.id) ?? []).map(node),
  });
  const root = runs.find((run) => run.id === turn.root) ?? children.get(undefined)?.[0];
  return root === undefined ? undefined : node(root);
}

/**
 * A run's model calls as the tree shows them: one row per agent step (`iteration`), its last try with the tries before
 * it as `attempts` (a rate limit waited out, a dropped stream, a refused schema), its cost every try's together. Calls
 * in the order they started.
 */
export function stepCalls(calls: readonly LlmInteraction[]): TreeLlmCall[] {
  // in the order they started (a step's calls share the time they were queued)
  const ordered = [...calls].sort((a, b) => (a.startedAt ?? a.queuedAt) - (b.startedAt ?? b.queuedAt) || a.queuedAt - b.queuedAt);
  const rows: TreeLlmCall[] = [];
  const row = (head: LlmInteraction, tries: readonly LlmInteraction[]): TreeLlmCall => {
    const { id, model, status, error, failure, iteration } = head;
    const attempts = tries.map(({ id: tryId, model: tryModel, cost, status: tryStatus, error: tryError, failure: tryFailure }) => compact({ id: tryId, model: tryModel, cost, status: tryStatus, error: tryError, failure: tryFailure }));
    return compact({ id, model, status, error, failure, iteration, cost: [head, ...tries].reduce((sum, call) => sum + call.cost, 0), ...(attempts.length === 0 ? {} : { attempts }) });
  };
  // only a failed or stopped call folds into the call that tried the same step again: a call that answered stands as
  // its own row (core asking again in the same step, after args that didn't fit, is a new call, not a retry)
  let pending: LlmInteraction[] = [];
  let step: number | undefined;
  const flush = (): void => {
    const last = pending.at(-1);
    if (last !== undefined) rows.push(row(last, pending.slice(0, -1)));
    pending = [];
  };
  for (const call of ordered.sort((a, b) => a.iteration - b.iteration)) {
    if (step !== call.iteration) { flush(); step = call.iteration; }
    if (call.status === 'failed' || call.status === 'aborted') { pending.push(call); continue; }
    rows.push(row(call, pending));
    pending = [];
  }
  flush();
  return rows;
}

/**
 * A turn's runs and LLM calls for its tree, with its subagents' (`hub/subagent`): a subagent answers in a turn of its
 * own, but its agent run is a child of the `hub/subagent` run, so its runs hang under that run in this turn's tree.
 * The tree shows each call's model, cost and status, so the calls' requests and responses (whole prompts and answers)
 * are left in the database.
 */
export async function treeRuns(store: HubStore, turn: TurnId): Promise<{ runs: Run[]; calls: LlmInteraction[] }> {
  const turns = [turn, ...await subagentTurns(store, turn)];
  // at most a bound of each: a runaway turn (a loop of fns, a subagent that never stops) draws its first ones
  const [runs, calls] = await Promise.all([
    someRows(store.table('runs'), { where: { turn: { in: turns } }, order: [['createdAt', 'asc']] }, TREE_MAX),
    someRows(store.table('llmInteractions'), { where: { turn: { in: turns } }, order: [['queuedAt', 'asc']], unread: TREE_UNREAD }, TREE_MAX),
  ]);
  return { runs, calls };
}

/** The most runs, and the most LLM calls, one turn's tree reads. */
export const TREE_MAX = 2_000;

/** The chats whose runs ask in a chat: itself, and its subagents' chats (`Session.subagent.chat`), a page at a time. */
async function askingChats(store: HubStore, session: SessionId): Promise<SessionId[]> {
  const out: SessionId[] = [session];
  for (let offset = 0; ; offset += CHAT_PAGE) {
    const page = await store.lists.find({ table: 'sessions', fields: SUBAGENT_CHAT, filters: [{ field: 'chat', op: 'is', value: session }], sort: [], offset, limit: CHAT_PAGE, count: false });
    out.push(...page.items.map((row) => row.id));
    if (page.items.length < CHAT_PAGE) return out;
  }
}

/** Where a subagent's chat names the chat it was started from. */
const SUBAGENT_CHAT = { chat: { column: 'subagent', path: '$.chat' } } as const;

/** How many subagent chats one read takes. */
const CHAT_PAGE = 500;

/** What a turn's tree never shows of its LLM calls: their requests and responses. */
const TREE_UNREAD: Partial<LlmInteraction> = { request: { messages: [] }, response: undefined };

/**
 * Start a fn as the person's own run outside any chat (`startRun`: a system page's `host.runs`, the Data page's
 * actions), in a turn of its own that ends when the run does. The hub's approval rules see it as the person's run: one
 * that asks waits in their inbox. Refused like a chat's `!` run when they may not see the fn, it needs an account they
 * haven't connected, or it can't be used now.
 */
export async function startPersonRun(
  hub: Pick<HubServices, 'store' | 'execution' | 'clock' | 'catalog' | 'access' | 'log'>,
  user: UserView,
  data: { readonly fn: QualifiedName; readonly args: Json; readonly on?: InstanceName | undefined },
): Promise<{ turn: TurnId; run: RunId }> {
  const fn = await hub.catalog.fn(data.fn);
  const access = await hub.access.scope(user.id);
  if (fn === undefined || !access.seesFn(fn)) { throw reject(404, 'FN_NOT_FOUND', `No fn ${data.fn}.`); }
  const connection = access.connection(fn, data.args);
  if (connection?.state === 'missing') { throw reject(409, 'CONNECTION_MISSING', `${data.fn} acts as you: connect your account on the ${connection.page} page first.`); }
  if (connection?.state === 'no-account') { throw reject(400, 'NO_ACCOUNT', noAccount(data.fn, connection).message); }
  if (fn.available !== true) { throw reject(409, 'FN_UNAVAILABLE', `${data.fn} can't be used now: ${fn.available.detail}.`); }
  const turn = await openPersonTurn(hub, user);
  let started: Awaited<ReturnType<HubServices['execution']['runs']['start']>>;
  try {
    started = await hub.execution.runs.start({
      fn: fn.name, args: data.args, turn: turn.id, key: 'person-run', actor: user.id, caller: user.id, priority: turn.priority, background: false, handlers: [],
      ...(data.on === undefined ? {} : { on: data.on }),
    });
  } catch (error) {
    await turn.finish(false);
    const refused = causeOf(error, RunRefused);
    if (refused !== undefined) { throw reject(400, 'RUN_REFUSED', refused.error.message); }
    throw error;
  }
  await hub.store.table('turns').update(turn.id, { root: started.run });
  void started.settled.then((outcome) => turn.finish(outcome.status === 'done'), () => turn.finish(false));
  hub.log.info('run.person.started', { fn: fn.name, run: started.run, turn: turn.id, user: user.id });
  return { turn: turn.id, run: started.run };
}

/** The runs plugin. */
export function runsPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>, reads: HubReads) {
  const person = personOperations(hub);
  const { chat, execution, store } = hub;
  return plugin({ name: 'web.runs', spec: runsSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof runsSlice> => ({
      background: ({ data, user }) => person.run_background(data, user),
      undoTurn: ({ data, user }) => person.turn_undo(data, user),
      continueTurn: async ({ data, user }) => {
        await visibleTurn(hub, data.turn, user);
        return chat.turns.continueTurn(data.turn, user.id);
      },
      tree: ({ data, user }) => reads.run_tree(data, user),
      run: ({ data, user }) => reads.run_get(data, user),
      runControls: async ({ data, user }) => runControlsOf(hub, await visibleRun(hub, data.run, user), user),
      controlRun: ({ data, user }) => controlRun(hub, user, data),
      startRun: ({ data, user }) => startPersonRun(hub, user, data),
      llmCall: ({ data, user }) => reads.llm_call(data, user),
      waiting: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        // only what the runs of this chat and its subagents' chats asked, found by the database (never every pending
        // approval of the hub)
        const chats = await askingChats(store, data.session);
        const run = selectOf('runs', 'id', { session: { in: chats } });
        const [approvals, calls] = await Promise.all([
          allRows(store.table('approvals'), { where: { status: 'pending', run }, order: [['createdAt', 'asc']] }),
          allRows(store.table('handlerCalls'), { where: { status: 'pending', run } }),
        ]);
        // each with what its card may offer to edit (the fn's args type, its locked args)
        const offered = await Promise.all(approvals.map(async (approval) => {
          const run = await store.table('runs').get(approval.run);
          return withEditOffer(approval, run === undefined ? undefined : await hub.catalog.fn(run.fn), run?.args);
        }));
        return {
          approvals: offered,
          handlers: calls.filter((c) => 'user' in c.answerer && c.answerer.user === user.id),
        };
      },
      approve: async ({ data: { approval, ...answer }, user }) => {
        const pending = await store.table('approvals').get(approval);
        if (pending === undefined) { throw reject(404, 'APPROVAL_NOT_FOUND', 'no such approval'); }
        const run = await visibleRun(hub, pending.run, user);
        if (pending.status !== 'pending') { throw reject(409, 'APPROVAL_SETTLED', `this approval is already ${pending.status}`); }
        // someone who only reads the chat doesn't decide what runs in it
        await refuseChatViewer(hub, run.session, user);
        const answered = await execution.policies.answer(approval, { ...compact(answer), by: user.id });
        hub.log.info('approval.answered', { approval, approve: answer.approve, remember: answer.remember, user: user.id });
        return answered;
      },
      answer: async ({ data, user }) => {
        const call = await store.table('handlerCalls').get(data.call);
        // Only the person a call asked may see it; to anyone else it doesn't exist.
        if (call === undefined || !('user' in call.answerer) || call.answerer.user !== user.id) {
          throw reject(404, 'HANDLER_CALL_NOT_FOUND', 'no such handler call');
        }
        if (call.status !== 'pending') { throw reject(409, 'HANDLER_CALL_SETTLED', 'this has already been answered'); }
        // asked while they could send, and since made someone who only reads the chat: they no longer answer in it
        await refuseChatViewer(hub, (await store.table('runs').get(call.run))?.session, user);
        await execution.handlers.answer(data.call, data.value, user.id);
      },
      act: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        return { delivery: await chat.deliveries.act({ ...compact(data), actor: user.id }) };
      },
      submit: async ({ data, user }) => {
        await visibleRun(hub, data.run, user);
        return { delivery: await chat.deliveries.submit({ ...data, actor: user.id }) };
      },
      state: async ({ data, user }) => {
        await visibleRun(hub, data.run, user);
        return chat.state.forRun(data.run);
      },
    }));
}
