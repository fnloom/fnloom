/**
 * Saved llm fns on the web (`llmFnsSlice`): the editor reads one (`llmFnGet`), dry-runs a definition (`llmFnTry`),
 * saves it (`llmFnSave`: a `hub/llm_save` run in a turn of the person's, so it is versioned, undoable and asks whom it
 * asks) or removes it (`llmFnRemove`), runs one with args (`llmFnRun`) and reviews a run's transcript
 * (`runTranscript`): the prompt, each model turn, each fn call with its args, result and approval, and the answer.
 */
import { plugin } from '@ayepi/plugin';
import { reject } from '@ayepi/core';
import {
  Json, LlmFnSaved, llmFnsSlice, type LlmFnSpec, type LlmFnTryArgs, QualifiedName, type LlmInteraction, type LlmMessage, type RunId, type RunTranscript, type TranscriptCall, type UserView,
} from '@fnloom/core';
import { hub as hubContract } from '@fnloom/sdk';
import type { HubServices } from '../../boot/index.ts';
import { checkSpec, specOf, tryLlmFn, type LlmFnDeps } from '../../boot/llm-fns.ts';
import { stateOf } from '../../execution/agent.ts';
import { causeOf, RunRefused } from '../../execution/errors.ts';
import { isSubagentAgent } from '../../execution/runs.ts';
import { allRows } from '../../store/rows.ts';
import { openPersonTurn, userInfo, visibleRun, type FullHandlers } from './access.ts';
import type { authPlugin } from './auth.ts';
import { ModelNames } from '../../chat/model-visibility.ts';

/** The llm fns' deps, from the hub's services (read when used). */
export function llmFnDepsOf(hub: HubServices): LlmFnDeps {
  return {
    store: () => hub.store, catalog: () => hub.catalog, access: (actor) => hub.access.scope(actor), sharing: () => hub.access,
    models: () => hub.execution.llm.models(), fns: () => hub.fns, runs: () => hub.execution.runs, gateway: () => hub.execution.llm,
  };
}

/** The text of a message's content. */
function textOf(content: LlmMessage['content']): string {
  return typeof content === 'string' ? content : content.map((part) => (part.type === 'text' && typeof part.content === 'string' ? part.content : `[${part.type}]`)).join('\n');
}

/** An agent run's transcript (`runTranscript`), as the person may see it. */
export async function runTranscript(hub: HubServices, id: RunId, user: Pick<UserView, 'id' | 'role'>): Promise<RunTranscript> {
  const run = await visibleRun(hub, id, user);
  const state = stateOf(run);
  const [children, calls] = await Promise.all([
    allRows(hub.store.table('runs'), { where: { parent: run.id } }),
    allRows(hub.store.table('llmInteractions'), { where: { run: run.id } }),
  ]);
  const ordered = [...calls].sort((a: LlmInteraction, b: LlmInteraction) => a.iteration - b.iteration || a.queuedAt - b.queuedAt);
  const first = ordered[0];
  const system = first?.request.messages.filter((message) => message.role === 'system').map((message) => textOf(message.content)).join('\n\n');
  // the conversation: a session's agent keeps it on its session (a subagent's too, in its own chat), any other agent on its run
  const messages = run.session !== undefined && (run.parent === undefined || isSubagentAgent(run))
    ? (await hub.store.table('sessions').get(run.session))?.transcript ?? []
    : state.messages ?? [];
  const approvals = await Promise.all(children.map((child) => allRows(hub.store.table('approvals'), { where: { run: child.id } })));
  const byTool = children
    .filter((child) => child.toolCallId !== undefined)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((child, index): TranscriptCall => {
      const approval = approvals[children.indexOf(child)]?.sort((a, b) => b.createdAt - a.createdAt)[0];
      const outcome = child.outcome;
      return {
        toolCallId: child.toolCallId ?? `call_${String(index)}`, fn: child.fn, run: child.id, status: child.status, args: child.args, cost: child.totalCost,
        ...(outcome?.status === 'done' ? { result: outcome.result } : {}),
        ...(outcome?.status === 'failed' ? { error: outcome.error.message } : {}),
        ...(outcome?.status === 'invalid-input' ? { error: outcome.invalid.problems.map((problem) => problem.message).join('; ') } : {}),
        ...(approval === undefined ? {} : { approval: { id: approval.id, status: approval.status, approver: approval.approver.by } }),
      };
    });
  const outcome = run.outcome;
  const names = await ModelNames.for(hub.store, user);
  return names.transcript({
    run: run.id, fn: run.fn, status: run.status, args: run.args, messages, calls: byTool, cost: run.totalCost,
    ...(system === undefined || system === '' ? {} : { prompt: system }),
    llmCalls: ordered.map((call) => ({ id: call.id, iteration: call.iteration, model: call.model, ...(call.routedTo === undefined ? {} : { routedTo: call.routedTo }), cost: call.cost })),
    ...(outcome?.status === 'done' ? { answer: outcome.result } : {}),
    ...(outcome?.status === 'failed' ? { error: outcome.error.message } : {}),
  });
}

/** A refusal from a run, as the web reports it. */
function refusedAs400(error: unknown): unknown {
  const refused = causeOf(error, RunRefused);
  return refused === undefined ? error : reject(400, 'LLM_FN_REFUSED', refused.error.message);
}

/** Run a hub fn in a turn of the person's and wait for it; one that waits for an approval is left waiting. */
async function asPerson(hub: HubServices, user: UserView, fn: QualifiedName, args: Json, key: string): Promise<{ result: Json } | { waiting: RunId }> {
  const turn = await openPersonTurn(hub, user);
  let started: Awaited<ReturnType<HubServices['execution']['runs']['start']>>;
  try {
    started = await hub.execution.runs.start({ fn, args, turn: turn.id, key, actor: user.id, caller: user.id, priority: turn.priority, background: false, handlers: [] });
  } catch (error) {
    await turn.finish(false);
    throw refusedAs400(error);
  }
  const row = await hub.execution.runs.get(started.run);
  if (row?.status === 'awaiting-approval') {
    void started.settled.then((outcome) => turn.finish(outcome.status === 'done'), () => turn.finish(false));
    return { waiting: started.run };
  }
  const outcome = await started.settled;
  await turn.finish(outcome.status === 'done');
  if (outcome.status === 'done') return { result: outcome.result };
  const done = await hub.execution.runs.get(started.run);
  const invalid = done?.outcome?.status === 'invalid-input' ? done.outcome.invalid.problems.map((problem) => problem.message) : undefined;
  if (invalid !== undefined) throw reject(400, 'LLM_FN_INVALID', invalid.join('\n'));
  const message = outcome.status === 'failed' ? outcome.error.message : outcome.status === 'cancelled' ? outcome.error?.message ?? 'it was cancelled' : 'it went to the background';
  throw reject(400, 'LLM_FN_FAILED', message);
}

/**
 * The slice's handlers as functions of the body and the signed-in person (the plugin maps each to its endpoint).
 */
export function llmFnHandlers(hub: HubServices) {
  const deps = llmFnDepsOf(hub);
  return {
    llmFnGet: async (data: { fn: QualifiedName }, user: UserView) => {
      const fn = await hub.catalog.fn(data.fn);
      const access = await hub.access.scope(user.id);
      const spec = fn === undefined || !access.seesFn(fn) ? undefined : specOf(fn);
      if (fn === undefined || spec === undefined) throw reject(404, 'LLM_FN_NOT_FOUND', `${data.fn} is not a saved llm fn`);
      const { owner } = await hub.access.sharing({ kind: 'fn', fn: fn.name });
      return { spec, owner, editable: owner === user.id || user.role === 'admin' };
    },
    llmFnTry: async (data: LlmFnTryArgs, user: UserView) => tryLlmFn(deps, data, await userInfo(hub, user)),
    llmFnSave: async (data: LlmFnSpec, user: UserView) => {
      // every problem at once, before a run is made
      const check = await checkSpec(deps, data, await userInfo(hub, user), true);
      if (check.problems.length > 0) throw reject(400, 'LLM_FN_INVALID', check.problems.join('\n'));
      const done = await asPerson(hub, user, hubContract.fns.llm_save.name, Json.parse(data), `llm_save:${data.name}`);
      if ('waiting' in done) return { waiting: { run: done.waiting, message: 'Sharing it with everyone waits for an admin\'s approval; it is saved once approved.' } };
      return { saved: LlmFnSaved.parse(done.result) };
    },
    llmFnRemove: async (data: { fn: QualifiedName }, user: UserView) => {
      const done = await asPerson(hub, user, hubContract.fns.llm_remove.name, { fn: data.fn }, `llm_remove:${data.fn}`);
      if ('waiting' in done) throw reject(409, 'LLM_FN_WAITING', 'Removing it waits for an approval.');
      const result = Json.parse(done.result);
      const fn = typeof result === 'object' && result !== null && !Array.isArray(result) ? QualifiedName.parse(result['fn']) : data.fn;
      const version = typeof result === 'object' && result !== null && !Array.isArray(result) && typeof result['version'] === 'number' ? result['version'] : 1;
      return { fn, version };
    },
    llmFnRun: async (data: { fn: QualifiedName; args: Json }, user: UserView) => {
      const fn = await hub.catalog.fn(data.fn);
      const access = await hub.access.scope(user.id);
      if (fn === undefined || !access.seesFn(fn) || specOf(fn) === undefined) throw reject(404, 'LLM_FN_NOT_FOUND', `${data.fn} is not a saved llm fn`);
      const turn = await openPersonTurn(hub, user);
      try {
        const started = await hub.execution.runs.start({ fn: fn.name, args: data.args, turn: turn.id, key: 'llm-fn-run', actor: user.id, caller: user.id, priority: turn.priority, background: false, handlers: [] });
        void started.settled.then((outcome) => turn.finish(outcome.status === 'done'), () => turn.finish(false));
        return { run: started.run, turn: turn.id };
      } catch (error) {
        await turn.finish(false);
        throw refusedAs400(error);
      }
    },
  };
}

/** The llm fns plugin. */
export function llmFnsPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>) {
  const handlers = llmFnHandlers(hub);
  return plugin({ name: 'web.llmFns', spec: llmFnsSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof llmFnsSlice> => ({
      llmFnGet: ({ data, user }) => handlers.llmFnGet(data, user),
      llmFnTry: ({ data, user }) => handlers.llmFnTry(data, user),
      llmFnSave: ({ data, user }) => handlers.llmFnSave(data, user),
      llmFnRemove: ({ data, user }) => handlers.llmFnRemove(data, user),
      llmFnRun: ({ data, user }) => handlers.llmFnRun(data, user),
      runTranscript: ({ data, user }) => runTranscript(hub, data.run, user),
    }));
}
