/**
 * A person's ChatGPT plan: they sign in with ChatGPT (Settings › Account), and chats, scheduled runs and background work
 * done for them can then use OpenAI's models on their Plus or Pro plan instead of an API key of the hub's.
 *
 * A plan is one person's. Its models are listed only for them, its calls are refused for anyone else, and nothing uses
 * it unless one of its models was picked: the hub never falls back to it, nor from it to a model that costs money.
 * OpenAI offers this to open-source and locally hosted apps (developers.openai.com/siwc/token-sharing-open-source).
 */
import { z } from 'zod';
import { ActorId, QualifiedName, SecretId, Timestamp } from './primitives.ts';

/** Who serves a plan's models, as a model's `provider` (named like a system's provider, under the hub). */
export const CHATGPT_PROVIDER = QualifiedName.parse('hub/chatgpt');

/** Whether a model is on someone's ChatGPT plan, not one the hub offers everyone. */
export function onChatGPTPlan(model: { readonly provider: string }): boolean {
  return model.provider === CHATGPT_PROVIDER;
}

/**
 * The name that picks a model (`ModelChoice.model`): its id, or under its provider for a plan's, whose ids are also
 * those of OpenAI's models on the hub's own key.
 */
export function pickedName(model: { readonly id: string; readonly provider: string }): string {
  return onChatGPTPlan(model) ? `${model.provider}/${model.id}` : model.id;
}

/** The hub option holding this hub's id for OpenAI (an installation's, `urn:uuid:…`; not a secret): made at the first sign-in, then kept. */
export const CHATGPT_HOST_OPTION = 'chatgptHostId';

/** Where a person sees what their plan was spent on, and sets this app's share of it. */
export const CHATGPT_USAGE_PAGE = 'https://chatgpt.com/settings/usage';

/** How a person's plan is: usable, needing a new sign-in, or disconnected. */
export const ChatGPTPlanStatus = z.enum(['connected', 'expired', 'disconnected']);
export type ChatGPTPlanStatus = z.infer<typeof ChatGPTPlanStatus>;

/** A person's plan as the hub keeps it. */
export const ChatGPTPlanRecord = z.object({
  actor: ActorId,
  /** The sign-in (aeye's `ChatGPTCredentials`); kept when disconnected, without its tokens, to sign in to the same account. */
  secret: SecretId,
  email: z.string().optional(),
  status: ChatGPTPlanStatus,
  /** Why it needs a new sign-in. */
  problem: z.string().optional(),
  /** The models the plan has, in ChatGPT's order. */
  models: z.array(z.object({ id: z.string(), name: z.string() })),
  modelsAt: Timestamp,
  updatedAt: Timestamp,
});
export type ChatGPTPlanRecord = z.infer<typeof ChatGPTPlanRecord>;

/** A sign-in started: the ChatGPT page to open, and its id for asking how it went. */
export const ChatGPTSignInStart = z.object({ id: z.string(), url: z.url() });
export type ChatGPTSignInStart = z.infer<typeof ChatGPTSignInStart>;

/** A person's plan as their settings show it. */
export const ChatGPTPlanView = z.object({
  /** Whether this hub offers it. */
  offered: z.boolean(),
  status: ChatGPTPlanStatus,
  email: z.string().optional(),
  problem: z.string().optional(),
  /** The names of the models it has. */
  models: z.array(z.string()),
  /** A sign-in that still waits for the person, however they left the page. */
  waiting: ChatGPTSignInStart.optional(),
});
export type ChatGPTPlanView = z.infer<typeof ChatGPTPlanView>;

/**
 * How a sign-in is going. ChatGPT sends the browser back to this computer's own address, so the hub hears it only when
 * the browser runs where the hub does; otherwise the page can't load, and the person pastes its address.
 */
export const ChatGPTSignInStatus = z.object({ status: z.enum(['waiting', 'connected', 'failed']), problem: z.string().optional() });
export type ChatGPTSignInStatus = z.infer<typeof ChatGPTSignInStatus>;
