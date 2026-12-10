/**
 * Which model a chat uses, said plainly, and who may see it. The chat's status bar says the model its next turn will
 * use (and, for an automatic choice, what it came to last time: "Auto → nvidia/nemotron…"), each answer carries a quiet
 * tag naming the models that wrote it, and run details, the run tree and subagent cards name their models.
 *
 * Who sees model names is the hub option "Show people which model a chat uses" (`ModelVisibility`): everyone (the
 * default), everyone but chosen people and groups, or admins only. Admins always see them. The hub enforces it: for
 * someone who may not see them, every read that would name a model (the chat's model, an answer's models, a turn's
 * tree, a run's transcript, an LLM call, model calls, subagent cards) comes back with the names blanked (`''`) and
 * `shown: false` where the shape says so, never only hidden by the browser.
 */
import { z } from 'zod';
import { ActorId, MessageId, SessionId, Timestamp } from './primitives.ts';

/** The hub option that says who sees which model a chat uses. */
export const MODEL_VISIBILITY_OPTION = 'modelVisibility';

/** Who sees model names: `everyone`; `except` everyone but the people and groups in `except`; `admins` only. */
export const ModelVisibilityWho = z.enum(['everyone', 'except', 'admins']);
export type ModelVisibilityWho = z.infer<typeof ModelVisibilityWho>;

/** The setting: who, and for `except`, the people and groups it is hidden from (ignored otherwise). */
export const ModelVisibility = z.object({ who: ModelVisibilityWho, except: z.array(ActorId).max(500) });
export type ModelVisibility = z.infer<typeof ModelVisibility>;

/** What a hub shows when no admin chose: everyone sees which model a chat uses. */
export const MODEL_VISIBILITY_DEFAULT: ModelVisibility = { who: 'everyone', except: [] };

/** The setting in use, with who set it, and whether the person asking sees model names (`shown`). */
export const ModelVisibilityView = z.object({
  value: ModelVisibility,
  setBy: ActorId.optional(),
  updatedAt: Timestamp.optional(),
  /** The person asking sees model names. */
  shown: z.boolean(),
});
export type ModelVisibilityView = z.infer<typeof ModelVisibilityView>;

/** What a model name reads as for someone who may not see it. */
export const HIDDEN_MODEL = '';

/**
 * Whether a person sees model names under a setting: admins always; others by the setting (`groups`: the groups they
 * are in, for `except`).
 */
export function showsModels(setting: ModelVisibility, viewer: { readonly id: ActorId; readonly role: string }, groups: ReadonlySet<ActorId> = new Set()): boolean {
  if (viewer.role === 'admin') return true;
  switch (setting.who) {
    case 'everyone': return true;
    case 'admins': return false;
    case 'except': return !setting.except.some((who) => who === viewer.id || groups.has(who));
  }
}

/**
 * Whether a model id is a router that picks another model for each call (OpenRouter's `openrouter/auto` and its other
 * `openrouter/…` meta-models, a bare `auto`): the model that answered is said beside it (`routedTo`).
 */
export function routesItself(model: string): boolean {
  return model === 'auto' || model.endsWith('/auto') || model.startsWith('openrouter/');
}

/**
 * Where the model of a chat's next turn comes from: the chat's own choice (`chat`), its agent fn's (`agent`), an
 * extension's default for the person (`person`), the Chat model role (`role`), or the hub's default model (`default`).
 */
export const ChatModelSource = z.enum(['chat', 'agent', 'person', 'role', 'default']);
export type ChatModelSource = z.infer<typeof ChatModelSource>;

/**
 * How a model is chosen automatically: `weights` (the hub picks per call by cost, speed and accuracy), `router` (a
 * router model such as `openrouter/auto` picks at its provider), `category` (the first model of a category).
 */
export const ChatModelAuto = z.enum(['weights', 'router', 'category']);
export type ChatModelAuto = z.infer<typeof ChatModelAuto>;

/** A model call as the chat names it: the model, its provider, and the model a router picked (`routesItself`). */
export const ModelUse = z.object({ model: z.string(), provider: z.string(), routedTo: z.string().optional() });
export type ModelUse = z.infer<typeof ModelUse>;

/**
 * The model a chat answers with, for its status bar: what the next turn will use (`next`; no `model` when the hub
 * picks per call) and what its agent's newest model call used (`last`). Everything but `shown` is absent for someone
 * who may not see model names.
 */
export const ChatModelView = z.object({
  shown: z.boolean(),
  next: z.object({
    model: z.string().optional(),
    provider: z.string().optional(),
    source: ChatModelSource,
    auto: ChatModelAuto.optional(),
    /** The category an automatic `category` choice names. */
    category: z.string().optional(),
  }).optional(),
  last: ModelUse.extend({ at: Timestamp }).optional(),
});
export type ChatModelView = z.infer<typeof ChatModelView>;

/**
 * One model that wrote (part of) an answer: its calls, how many failed or were stopped (a retry on it or on another
 * model), and whether they were a subagent's.
 */
export const AnswerModel = ModelUse.extend({
  calls: z.number().int().min(0),
  failed: z.number().int().min(0),
  subagent: z.boolean(),
});
export type AnswerModel = z.infer<typeof AnswerModel>;

/** The models behind each asked-for answer, in the order they were first used (none for an answer no model wrote). */
export const AnswerModels = z.object({ shown: z.boolean(), answers: z.array(z.object({ message: MessageId, models: z.array(AnswerModel) })) });
export type AnswerModels = z.infer<typeof AnswerModels>;

/** Asking for the models of some answers of a chat. */
export const AnswerModelsQuery = z.object({ session: SessionId, messages: z.array(MessageId).min(1).max(200) });
export type AnswerModelsQuery = z.infer<typeof AnswerModelsQuery>;
