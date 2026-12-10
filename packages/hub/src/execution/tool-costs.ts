/**
 * Cost and tokens by tool, kept as each model call is recorded (`core/tool-costs.ts` for how a call's cost is split):
 * one `toolCostShares` row per part of the call (the system prompt, each fn's definition, the conversation, each fn
 * result it carried, reasoning, text, each fn call's args), with its tokens and its share of the call's actual cost.
 * Each fn run's own share (its args, and its result in every later call that carried it) is rolled up onto the run
 * (`Run.toolCost`), so a tool row shows what the fn cost without recounting on each view. `backfillToolCosts` does the
 * same once for calls recorded before.
 */
import { callParts, splitCallCost, type LlmRequest, type LlmResponse, type LlmUsage, type ModelCallId, type LlmInteractionId, type RunId, type RunToolCost, type TextPrices, type ToolCostShare, type Usd, type ActorId, type SessionId, type TurnId } from '@fnloom/core';
import type { Logger } from '@ayepi/log';
import type { HubStore } from '../store/index.ts';
import { allRows, rows } from '../store/rows.ts';

/** One recorded chat call, as its shares are made from it. */
export interface CallForShares {
  readonly modelCall: ModelCallId;
  readonly interaction?: LlmInteractionId | undefined;
  readonly run: RunId;
  readonly turn?: TurnId | undefined;
  readonly session?: SessionId | undefined;
  readonly actor?: ActorId | undefined;
  readonly model: string;
  readonly iteration: number;
  readonly request: LlmRequest;
  readonly response?: LlmResponse | undefined;
  readonly usage?: LlmUsage | undefined;
  readonly cost: Usd;
  readonly prices?: TextPrices | undefined;
  readonly at: number;
}

/** A call's shares as rows. */
export function sharesOf(call: CallForShares): ToolCostShare[] {
  const split = splitCallCost({ parts: callParts(call.request, call.response, call.usage), usage: call.usage, cost: call.cost, prices: call.prices });
  return split.parts.map((part, index) => ({
    id: `${call.modelCall}:${index}`, modelCall: call.modelCall, run: call.run, model: call.model, iteration: call.iteration, part: part.part,
    inputTokens: part.inputTokens, cachedTokens: part.cachedTokens, outputTokens: part.outputTokens, cost: part.cost, estimate: part.estimate, scale: part.scale,
    method: split.method, at: call.at,
    ...(call.interaction === undefined ? {} : { interaction: call.interaction }),
    ...(call.turn === undefined ? {} : { turn: call.turn }),
    ...(call.session === undefined ? {} : { session: call.session }),
    ...(call.actor === undefined ? {} : { actor: call.actor }),
    ...(part.fn === undefined ? {} : { fn: part.fn }),
    ...(part.toolCall === undefined ? {} : { toolCall: part.toolCall }),
  }));
}

/** The key a fn call's run is made with (`agent.ts` `toolCallKey`): its step and its tool call id. */
const runKey = (iteration: number, toolCall: string): string => `${String(iteration)}:${toolCall}`;

/**
 * A fn run's own cost from its shares: its args (in the call that made them) and its result in every later call that
 * carried it, with how many calls carried it and how large the result was for one of them.
 */
export function runCostOf(shares: readonly ToolCostShare[]): RunToolCost {
  const results = shares.filter((share) => share.part === 'result');
  return {
    cost: shares.reduce((sum, share) => sum + share.cost, 0),
    inputTokens: shares.reduce((sum, share) => sum + share.inputTokens, 0),
    cachedTokens: shares.reduce((sum, share) => sum + share.cachedTokens, 0),
    outputTokens: shares.reduce((sum, share) => sum + share.outputTokens, 0),
    calls: results.length,
    resultTokens: results.reduce((most, share) => Math.max(most, share.inputTokens + share.cachedTokens), 0),
    method: shares.some((share) => share.method === 'estimated') ? 'estimated' : 'scaled',
  };
}

/** Roll a fn call's shares up onto its run, finding the run by its key under the agent run. */
export async function rollUpRun(store: HubStore, agentRun: RunId, toolCall: string, before: number): Promise<void> {
  const shares = await allRows(store.table('toolCostShares'), { where: { run: agentRun, toolCall } });
  if (shares.length === 0) return;
  const made = shares.find((share) => share.part === 'args');
  const keys = made === undefined ? Array.from({ length: before + 1 }, (_, step) => runKey(step, toolCall)) : [runKey(made.iteration, toolCall)];
  const [fnRun] = (await store.table('runs').find({ where: { parent: agentRun, key: { in: keys } }, limit: 1 })).items;
  if (fnRun === undefined) return;
  await store.table('runs').update(fnRun.id, { toolCost: runCostOf(shares) });
  for (const share of shares) if (share.fnRun === undefined) await store.table('toolCostShares').update(share.id, { fnRun: fnRun.id });
}

/**
 * Keep a recorded chat call's shares, and roll up the fn runs it touched: those whose results it carried. Never
 * fails the call: a problem is logged.
 */
export async function recordToolCosts(store: HubStore, log: Pick<Logger, 'warn'>, call: CallForShares): Promise<void> {
  try {
    const shares = sharesOf(call);
    for (const share of shares) await store.table('toolCostShares').put(share);
    const carried = [...new Set(shares.flatMap((share) => (share.part === 'result' && share.toolCall !== undefined ? [share.toolCall] : [])))];
    for (const toolCall of carried) await rollUpRun(store, call.run, toolCall, call.iteration);
  } catch (error) {
    log.warn('tool-costs.record-failed', { call: call.modelCall, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Roll up the runs an agent step just made: their args were recorded with the call that made them. */
export async function rollUpStep(store: HubStore, agentRun: RunId, iteration: number, toolCalls: readonly string[]): Promise<void> {
  for (const toolCall of toolCalls) await rollUpRun(store, agentRun, toolCall, iteration);
}

/** The prices a backfill splits by: the model's text prices as the hub's model list knows them. */
export type PricesOf = (model: string) => TextPrices | undefined;

/**
 * Keep the shares of every chat call recorded before shares were (a one-off data step): each saved interaction with a
 * model call and no shares yet is split from its saved request, answer, usage and cost, then every fn run it touched
 * is rolled up. Idempotent: calls that have shares are skipped. Returns how many calls it split.
 */
export async function backfillToolCosts(store: HubStore, log: Pick<Logger, 'warn'>, pricesOf: PricesOf): Promise<number> {
  let split = 0;
  const touched = new Map<RunId, { readonly iteration: number; readonly calls: Set<string> }>();
  for await (const interaction of rows(store.table('llmInteractions'), { where: { modelCall: { exists: true } }, order: [['queuedAt', 'asc']] })) {
    const modelCall = interaction.modelCall;
    if (modelCall === undefined || interaction.status === 'queued' || interaction.status === 'streaming') continue;
    if (await store.table('toolCostShares').count({ modelCall }) > 0) continue;
    const call = await store.table('modelCalls').get(modelCall);
    const turn = await store.table('turns').get(interaction.turn);
    const shares = sharesOf({
      modelCall, interaction: interaction.id, run: interaction.run, turn: interaction.turn, session: interaction.session, actor: turn?.actor, model: interaction.model,
      iteration: interaction.iteration, request: interaction.request, response: interaction.response, usage: interaction.usage, cost: interaction.cost,
      prices: pricesOf(interaction.model), at: interaction.endedAt ?? call?.endedAt ?? interaction.queuedAt,
    });
    for (const share of shares) await store.table('toolCostShares').put(share);
    split++;
    const entry = touched.get(interaction.run) ?? { iteration: 0, calls: new Set<string>() };
    for (const share of shares) if (share.toolCall !== undefined) entry.calls.add(share.toolCall);
    touched.set(interaction.run, { iteration: Math.max(entry.iteration, interaction.iteration), calls: entry.calls });
  }
  for (const [run, { iteration, calls }] of touched) {
    for (const toolCall of calls) {
      await rollUpRun(store, run, toolCall, iteration).catch((error: unknown) => { log.warn('tool-costs.backfill-roll-up-failed', { run, error: error instanceof Error ? error.message : String(error) }); });
    }
  }
  return split;
}
