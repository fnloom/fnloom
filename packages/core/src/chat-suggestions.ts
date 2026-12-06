/**
 * Chat suggestions: when an agent's turn ends, a model (the `chat_suggest` role, else the chat role's) reads the end of
 * the conversation and offers up to a few short messages the person might send next. One shows as the composer's
 * placeholder (Enter on an empty box sends it, Tab fills it in); several show as chips under the last answer. The admin
 * switches them on and sets how many and how much of the conversation the model reads (`ChatSuggestionsSetting`, the
 * hub option `chatSuggestions`). The latest ones are kept on the chat (`Session.chatSuggestions`) until the next message.
 */
import { z } from 'zod';
import { ActorId, Timestamp, TurnId } from './primitives.ts';

/** The hub option key of the chat suggestions setting. */
export const CHAT_SUGGESTIONS_OPTION = 'chatSuggestions';

/** The purpose chat suggestion calls are recorded under (their spend's line). */
export const CHAT_SUGGESTIONS_PURPOSE = 'chat_suggest';

/** The most suggestions one turn may offer. */
export const MAX_CHAT_SUGGESTIONS = 10;

/** The longest one suggestion may be, in characters; a longer one is dropped. */
export const MAX_CHAT_SUGGESTION_CHARS = 200;

/** How much of the end of the conversation the model may read, in characters: at least, and at most (it bounds each call's spend). */
export const MIN_CHAT_SUGGESTIONS_READ = 256;
export const MAX_CHAT_SUGGESTIONS_READ = 32_768;

/**
 * The admin's setting: whether suggestions are offered (`enabled`), at most how many per turn (`count`; 0 offers none),
 * and how many characters of the end of the conversation the model reads (`chars`).
 */
export const ChatSuggestionsSetting = z.object({
  enabled: z.boolean(),
  count: z.number().int().min(0).max(MAX_CHAT_SUGGESTIONS),
  chars: z.number().int().min(MIN_CHAT_SUGGESTIONS_READ).max(MAX_CHAT_SUGGESTIONS_READ),
});
export type ChatSuggestionsSetting = z.infer<typeof ChatSuggestionsSetting>;

/** Off until an admin turns it on; then up to 3 suggestions from the last 4096 characters. */
export const CHAT_SUGGESTIONS_DEFAULT: ChatSuggestionsSetting = { enabled: false, count: 3, chars: 4096 };

/** The setting in use, who set it and when (nothing stored: the default). */
export const ChatSuggestionsView = z.object({ value: ChatSuggestionsSetting, setBy: ActorId.optional(), updatedAt: Timestamp.optional() });
export type ChatSuggestionsView = z.infer<typeof ChatSuggestionsView>;

/** Whether the setting offers anything: switched on, with a count over 0. */
export function chatSuggestionsOn(setting: ChatSuggestionsSetting): boolean {
  return setting.enabled && setting.count > 0;
}

/** A chat's latest suggestions: the next messages offered after `turn`, best first (at least one). */
export const ChatSuggestions = z.object({
  texts: z.array(z.string().min(1).max(MAX_CHAT_SUGGESTION_CHARS)).min(1).max(MAX_CHAT_SUGGESTIONS),
  turn: TurnId,
  at: Timestamp,
});
export type ChatSuggestions = z.infer<typeof ChatSuggestions>;
