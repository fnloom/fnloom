/**
 * Which model a chat uses, said plainly, and who may see it (`core/model-visibility.ts`): the hub option "Show people
 * which model a chat uses", the model a chat's next turn will use with what it came to last time, the models behind
 * each answer, and the blanking every read that names a model goes through for someone the option hides them from
 * (`ModelNames`), so the browser never receives a name it may not show. Admins always see model names.
 */
import {
  HIDDEN_MODEL, MODEL_VISIBILITY_DEFAULT, MODEL_VISIBILITY_OPTION, routesItself, showsModels, type ModelChoice,
  type ActorId, type AnswerModel, type AnswerModels, type ChatModelView, type LlmInteraction, type MessageId, type ModelCall, type ModelUse,
  type ModelVisibility, type Json, type RunTranscript, type Session, type SessionId, type TreeNode, type TurnId,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { allRows, someRows } from '../store/rows.ts';
import { subagentTurns } from './subagents.ts';
import type { ExplainedModel } from '../execution/models.ts';

/** Someone looking: who, and whether an admin. */
export interface ModelViewer {
  readonly id: ActorId;
  readonly role: string;
}

/** The stored setting, with who set it and when. */
export interface StoredModelVisibility {
  readonly value: ModelVisibility;
  readonly setBy?: ActorId;
  readonly updatedAt?: number;
}

/** The admin's choice, else the default (everyone sees). */
export async function readModelVisibility(store: HubStore): Promise<StoredModelVisibility> {
  const row = await store.table('hubOptions').get(MODEL_VISIBILITY_OPTION);
  return row?.key === MODEL_VISIBILITY_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: MODEL_VISIBILITY_DEFAULT };
}

/** Store the admin's choice (the people and groups of `except` kept only for `except`, once each). */
export async function setModelVisibility(store: HubStore, value: ModelVisibility, by: ActorId, now: number): Promise<StoredModelVisibility> {
  const kept: ModelVisibility = { who: value.who, except: value.who === 'except' ? [...new Set(value.except)] : [] };
  await store.table('hubOptions').put({ key: MODEL_VISIBILITY_OPTION, value: kept, setBy: by, updatedAt: now });
  return readModelVisibility(store);
}

/** Whether a person sees model names now: admins always; others by the setting (their groups read only when it names some). */
export async function seesModels(store: HubStore, viewer: ModelViewer): Promise<boolean> {
  if (viewer.role === 'admin') return true;
  const { value } = await readModelVisibility(store);
  if (value.who !== 'except' || value.except.length === 0) return showsModels(value, viewer);
  const groups = new Set((await allRows(store.table('memberships'), { where: { user: viewer.id } })).map((m) => m.group));
  return showsModels(value, viewer, groups);
}

/** A model call's model blanked, and the model a router picked left out. */
function blank<T extends { model: string; routedTo?: string | undefined }>(item: T): Omit<T, 'routedTo'> {
  const { routedTo: _, ...rest } = item;
  return { ...rest, model: HIDDEN_MODEL };
}

/** A model call's model and provider blanked. */
function blankWithProvider<T extends { model: string; provider: string; routedTo?: string | undefined }>(item: T): Omit<T, 'routedTo'> {
  return { ...blank(item), provider: HIDDEN_MODEL };
}

/** A turn's tree with every model call's names blanked. */
export function blankTree(node: TreeNode): TreeNode {
  return {
    run: node.run,
    llmCalls: node.llmCalls.map((call) => ({ ...blank(call), ...(call.attempts === undefined ? {} : { attempts: call.attempts.map(blank) }) })),
    children: node.children.map(blankTree),
  };
}

/**
 * Blanking for one person: each read that names a model passes its answer through here, which leaves it as it is for
 * someone who sees model names and blanks the names for anyone else.
 */
export class ModelNames {
  readonly shown: boolean;

  constructor(shown: boolean) {
    this.shown = shown;
  }

  /** For a person, from the setting. */
  static async for(store: HubStore, viewer: ModelViewer): Promise<ModelNames> {
    return new ModelNames(await seesModels(store, viewer));
  }

  tree(node: TreeNode): TreeNode { return this.shown ? node : blankTree(node); }
  /** An LLM call: its names, and the model its request named. */
  interaction(call: LlmInteraction): LlmInteraction { return this.shown ? call : blankWithProvider(call); }
  modelCall(call: ModelCall): ModelCall { return this.shown ? call : { ...call, model: HIDDEN_MODEL, provider: HIDDEN_MODEL }; }
  transcript(transcript: RunTranscript): RunTranscript {
    return this.shown ? transcript : { ...transcript, llmCalls: transcript.llmCalls.map(blank) };
  }
  uses(uses: readonly AnswerModel[]): AnswerModel[] { return this.shown ? [...uses] : uses.map(blankWithProvider); }
  /** Rows of a list that may name models (`modelCalls`, `llmCalls`) as JSON: each row's `model`, `provider` and `routedTo` blanked. */
  rows(rows: readonly Json[]): Json[] {
    if (this.shown) return [...rows];
    return rows.map((row): Json => {
      if (row === null || typeof row !== 'object' || Array.isArray(row)) return row;
      const { routedTo: _, ...rest } = row;
      return { ...rest, ...('model' in row ? { model: HIDDEN_MODEL } : {}), ...('provider' in row ? { provider: HIDDEN_MODEL } : {}) };
    });
  }
}

/** How many LLM calls one answer's models are read from at most. */
const ANSWER_CALLS = 2_000;

/** LLM calls of some turns, oldest first, as their models (names, status, which turn): the request and response left in the database. */
async function callsOf(store: HubStore, turns: readonly TurnId[]): Promise<Pick<LlmInteraction, 'model' | 'provider' | 'routedTo' | 'status' | 'turn' | 'system'>[]> {
  if (turns.length === 0) return [];
  return someRows(store.table('llmInteractions'), { where: { turn: { in: [...turns] } }, order: [['queuedAt', 'asc']], unread: { request: { messages: [] }, response: undefined } }, ANSWER_CALLS);
}

/** Calls as the models they used, in the order first used: each with its calls and failures, said apart by whether a subagent made them. */
export function modelsOf(calls: readonly Pick<LlmInteraction, 'model' | 'provider' | 'routedTo' | 'status'>[], subagent: (call: number) => boolean = () => false): AnswerModel[] {
  const found = new Map<string, AnswerModel>();
  calls.forEach((call, at) => {
    const sub = subagent(at);
    const key = JSON.stringify([call.provider, call.model, call.routedTo ?? '', sub]);
    const one = found.get(key) ?? { model: call.model, provider: call.provider, ...(call.routedTo === undefined ? {} : { routedTo: call.routedTo }), calls: 0, failed: 0, subagent: sub };
    found.set(key, { ...one, calls: one.calls + 1, failed: one.failed + (call.status === 'failed' || call.status === 'aborted' ? 1 : 0) });
  });
  return [...found.values()];
}

/** The models behind some answers of a chat: its agent's calls in each answer's turn, and its subagents'. */
export async function answerModels(store: HubStore, session: SessionId, messages: readonly MessageId[], names: ModelNames): Promise<AnswerModels> {
  const rows = (await store.table('messages').find({ where: { id: { in: [...messages] }, session }, limit: messages.length })).items;
  const byTurn = new Map<TurnId, AnswerModel[]>();
  const answers: AnswerModels['answers'] = [];
  for (const message of rows) {
    if (message.role !== 'assistant') continue;
    let models = byTurn.get(message.turn);
    if (models === undefined) {
      const calls = (await callsOf(store, [message.turn, ...await subagentTurns(store, message.turn)])).filter((call) => call.system === undefined);
      models = modelsOf(calls, (at) => calls[at]?.turn !== message.turn);
      byTurn.set(message.turn, models);
    }
    answers.push({ message: message.id, models: names.uses(models) });
  }
  return { shown: names.shown, answers };
}

/** The models a subagent's agent called in its chat, in the order first used (for someone who sees model names). */
export async function subagentModels(store: HubStore, session: SessionId): Promise<ModelUse[]> {
  const calls = await someRows(store.table('llmInteractions'), { where: { session, system: { exists: false } }, order: [['queuedAt', 'asc']], unread: { request: { messages: [] }, response: undefined } }, ANSWER_CALLS);
  return modelsOf(calls).map(({ model, provider, routedTo }) => ({ model, provider, ...(routedTo === undefined ? {} : { routedTo }) }));
}

/** What a chat's model view needs of the hub. */
export interface ChatModelDeps {
  readonly store: HubStore;
  /** The agent fn's own model choice (its `LlmPayload.model`), when it has one. */
  readonly agentModel: (session: Session) => Promise<ModelChoice | undefined>;
  /** The resolver's account of the next model (`ModelResolver.explain`). */
  readonly explain?: ((input: { chat?: ModelChoice | undefined; agent?: ModelChoice | undefined; actor?: ActorId | undefined }) => Promise<ExplainedModel>) | undefined;
}

/** The model a chat's next turn will use and what its agent's newest model call used, or only `shown: false`. */
export async function chatModel(deps: ChatModelDeps, session: Session, names: ModelNames): Promise<ChatModelView> {
  if (!names.shown) return { shown: false };
  const { store } = deps;
  const explained = deps.explain === undefined ? undefined : await deps.explain({ chat: session.model, agent: await deps.agentModel(session), actor: session.owner });
  const [newest] = (await store.table('modelCalls').find({
    where: { session: session.id, purpose: { exists: false }, system: { exists: false }, status: 'done', interaction: { exists: true } }, order: [['startedAt', 'desc']], limit: 1,
  })).items;
  const interaction = newest?.interaction === undefined ? undefined : await store.table('llmInteractions').get(newest.interaction);
  const last = newest === undefined
    ? session.importedView?.lastCall ?? await recordedLast(store, session.id)
    : { model: newest.model, provider: newest.provider, at: newest.startedAt, ...(interaction?.routedTo === undefined ? {} : { routedTo: interaction.routedTo }) };
  const next = explained === undefined ? undefined : {
    source: explained.source,
    ...(explained.model === undefined ? {} : { model: explained.model }),
    ...(explained.provider === undefined ? {} : { provider: explained.provider }),
    ...(explained.auto !== undefined ? { auto: explained.auto } : explained.model !== undefined && routesItself(explained.model) ? { auto: 'router' as const } : {}),
    ...(explained.category === undefined ? {} : { category: explained.category }),
  };
  return {
    shown: true,
    ...(next === undefined ? {} : { next }),
    ...(last === undefined ? {} : { last }),
  };
}

/**
 * What an imported chat's agent last called (`chat-transfer.ts`): such a chat has no model calls of this hub's, so its
 * newest recorded call of its agent says (a call of the agent's own, never a summary's or a system's).
 */
async function recordedLast(store: HubStore, session: SessionId): Promise<NonNullable<ChatModelView['last']> | undefined> {
  const [call] = (await store.table('llmInteractions').find({
    where: { session, system: { exists: false }, status: 'done' }, order: [['queuedAt', 'desc']], limit: 1, unread: { request: { messages: [] }, response: undefined },
  })).items;
  if (call === undefined) return undefined;
  return { model: call.model, provider: call.provider, at: call.startedAt ?? call.queuedAt, ...(call.routedTo === undefined ? {} : { routedTo: call.routedTo }) };
}
