/**
 * The chat module's tunables, an `@ayepi/env` slice. Durations are milliseconds. Boot parses it with the hub's other
 * slices; chat code gets the parsed values through `ChatDeps.settings`, never from `process.env`.
 */
import { env } from '@ayepi/env';
import { z } from 'zod';

/** Chat tunables. */
export const chatEnv = env({
  FNLOOM_MENTION_TIMEOUT: z.number().int().min(100).default(5_000).describe('How long a system has to write a mention\'s LLM text when a message is sent.'),
  FNLOOM_MENTION_SEARCH_TIMEOUT: z.number().int().min(100).default(3_000).describe('How long a system has to answer `@` search and hover.'),
  FNLOOM_MENTION_REQUEST_TTL: z.number().int().min(1_000).default(120_000).describe('How long a system may search the hub\'s resources for an `@` search the hub sent it, as the person mentioning.'),
  FNLOOM_DELIVERY_TIMEOUT: z.number().int().min(100).default(30_000).describe('How long a system has to answer one delivered action or form.'),
  FNLOOM_MESSAGE_PAGE: z.number().int().min(1).max(200).default(50).describe('Messages per page when a request gives no limit.'),
  FNLOOM_SESSION_PAGE: z.number().int().min(1).max(200).default(30).describe('Sessions per page when a request gives no limit.'),
  FNLOOM_TITLE_LENGTH: z.number().int().min(8).default(60).describe('A session titled by its first message keeps this many characters of it.'),
  FNLOOM_FILE_INLINE_CHARS: z.number().int().min(0).default(4_000).describe('An attached text file (plain text, markdown, CSV, JSON…) is put in the message for the model up to this many characters (the rest read with hub/resource_read); 0 puts none in.'),
  FNLOOM_TURN_ERRORS: z.number().int().min(0).default(3).describe('A turn stops after this many failed runs; 0 keeps feeding errors back to the agent.'),
  FNLOOM_SUGGEST_THRESHOLD: z.number().min(0).max(1).default(0.3).describe('The least score (its similarity of meaning to the message, 0 to 1) a fn or context item needs to be suggested with a message when no model picks suggestions, or the one that does fails. With EmbeddingGemma a close fit scores 0.35 to 0.7, a relevant general fn 0.2 to 0.3, and the median item 0.09 to 0.19 (measured 2026-11-22).'),
  FNLOOM_CHOOSER_MIN_CANDIDATES: z.number().int().min(0).max(50).default(10).describe('The fewest candidates a model that picks suggestions (a decision model or an LLM) is shown: when fewer score at least its floor, the best of the rest are shown too, so the model judges them rather than the score alone (never more than there are, nor than the candidates its setting allows). 0: the floor alone decides.'),
  FNLOOM_SUGGEST_DECISION_TIMEOUT: z.number().int().min(500).default(4_000).describe('How long the suggestion decision model has to choose before the score decides; a sent message waits this long at most before it shows.'),
  FNLOOM_AUTOLOAD_TOKENS: z.number().int().min(0).default(6_000).describe('The most tokens of context text a suggestions chooser whose action is `load` may bring into one message (estimated); what doesn\'t fit is suggested instead. 0 loads no context (fns still load).'),
  FNLOOM_AUTOLOAD_ROOM_SHARE: z.number().min(0).max(1).default(0.25).describe('The share of the prompt\'s room (the agent model\'s window less its output, reasoning, margin, instructions, tools and the message) that context loaded into a message may take, under FNLOOM_AUTOLOAD_TOKENS, so it never crowds out the chat\'s history.'),
  FNLOOM_RECALL_MEMORIES: z.number().int().min(0).max(20).default(3).describe('The most memories of the person\'s brought into a message as their text (`<loaded_for_you>`) because their meaning is close to it, each once a chat, whatever picks suggestions; 0 recalls none (memories are then found only by search). Memories are not otherwise in front of the model in a new chat.'),
  FNLOOM_RECALL_THRESHOLD: z.number().min(0).max(1).default(0.2).describe('The least similarity of meaning (0 to 1) a memory needs to its message to be recalled into it. Lower than FNLOOM_SUGGEST_THRESHOLD: a memory is one short sentence about the person, and a message that depends on it rarely restates it.'),
  FNLOOM_CACHE_LOOKBACK: z.number().int().min(1).max(500).default(50).describe('How many of a session\'s model calls are looked through to tell whether a reply missed the prompt cache.'),
  FNLOOM_APPROVAL_NUDGE: z.number().int().min(0).default(120_000).describe('How long a call may wait for a person\'s approval (or answer) before they are reminded, "1 call is waiting on you", with a link to its card; the waiting calls of subagents count too. 0: no reminder.'),
  FNLOOM_CONFIG_NOTICE_GRACE: z.number().int().min(0).default(30_000).describe('How long a system may sit in "needs config" before the admins get an inbox notice; a system that connects configured within it gets none (as a fresh hub\'s systems usually do).'),
  FNLOOM_CITE_HOLD_CHARS: z.number().int().min(64).default(2_000).describe('How long a cite (from <cite to </cite>) may run while an answer streams: until it closes the text is held back; longer, it was no cite and shows as text.'),
  FNLOOM_CITE_VALUE_CHARS: z.number().int().min(0).default(4_000).describe('The most characters of JSON a cited value may take to be kept on its message; a larger one is read from its run\'s result.'),
  FNLOOM_CHAT_SEND_CHAIN_MAX: z.number().int().min(0).default(6).describe('The most messages two chats may send each other (hub/chat_send) since a person last wrote in either; past it, sending is refused, so two agents can\'t keep answering each other. 0: no limit.'),
  FNLOOM_CHAT_SEND_IDLE_UNTICK: z.number().int().min(0).default(86_400_000).describe('On hub/chat_send\'s card, a chat idle longer than this (ms since its last message or run) starts unticked, as an archived chat does, so waking it is the person\'s choice. 0: only archived chats start unticked.'),
  FNLOOM_UNDO_RUNS: z.number().int().min(1).default(500).describe('The most runs one turn\'s undo looks at.'),
});

/** The parsed chat tunables. */
export type ChatEnv = ReturnType<typeof chatEnv.parse>;
