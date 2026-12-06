/**
 * Chat suggestions (`core/chat-suggestions.ts`): when an agent's turn ends, the Chat suggestions role's model (else the
 * chat role's) reads the last characters of the conversation's text, the person's and the assistant's words only (no
 * fn calls or their payloads), and answers with up to the admin's count of short next messages the person might send,
 * as structured output. It may answer fewer, or none.
 *
 * It runs after the turn has settled, so it never delays the answer, and only when:
 * - the admin switched it on, with a count over 0, and the role has a model;
 * - the turn ended `done` (not failed, cancelled or stopped) and an agent answered in it;
 * - the chat is the person's alone (not shared with other people), and not an A/B fork or a subagent's chat;
 * - no other turn is running in the chat.
 *
 * The call is the hub's own work for the person whose turn it was (purpose `chat_suggest`): it counts in their spend and
 * in the hub work's line for Chat suggestions. What comes back is kept on the chat (`Session.chatSuggestions`) and sent
 * live (`chat.suggestions`), unless the person sent something in the meantime. The next message clears them.
 */
import type { Logger } from '@ayepi/log';
import { a } from '@aeye/schema';
import {
  CHAT_SUGGESTIONS_DEFAULT, CHAT_SUGGESTIONS_OPTION, CHAT_SUGGESTIONS_PURPOSE, chatSuggestionsOn, CITE_MARKER, MAX_CHAT_SUGGESTION_CHARS, MAX_CHAT_SUGGESTIONS, messageOf,
  type ActorId, type ChatMessage, type ChatSuggestions, type ChatSuggestionsSetting, type ChatSuggestionsView, type LlmMessage, type Session, type SessionId, type TurnId,
} from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { LlmGateway } from '../execution/index.ts';
import type { ModelRoles } from '../models/index.ts';
import { structuredAnswer } from '../models/structured.ts';
import type { HubStore } from '../store/index.ts';
import type { TurnEnd } from './index.ts';
import { peopleOf } from './support.ts';

/** The setting in use: the stored one, else the default (off). */
export async function readChatSuggestions(store: HubStore): Promise<ChatSuggestionsView> {
  const row = await store.table('hubOptions').get(CHAT_SUGGESTIONS_OPTION);
  return row?.key === CHAT_SUGGESTIONS_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: CHAT_SUGGESTIONS_DEFAULT };
}

/** Store the admin's setting. */
export async function setChatSuggestions(store: HubStore, value: ChatSuggestionsSetting, by: ActorId, now: number): Promise<ChatSuggestionsView> {
  await store.table('hubOptions').put({ key: CHAT_SUGGESTIONS_OPTION, value, setBy: by, updatedAt: now });
  return readChatSuggestions(store);
}

/**
 * Clear a chat's suggestions (the person sent something, or the turn they followed was undone), and tell the browsers
 * watching it. The chat's `updatedAt` stays: clearing them is not news in the chat list.
 */
export async function clearChatSuggestions(store: HubStore, bus: EventBus, session: SessionId): Promise<void> {
  const cleared = await store.tx(async (tx) => {
    const row = await tx.table('sessions').get(session);
    if (row?.chatSuggestions === undefined) { return false; }
    const { chatSuggestions: _gone, ...rest } = row;
    await tx.table('sessions').put(rest);
    return true;
  });
  if (cleared) { bus.publish('chat.suggestions', { session, texts: [] }); }
}

/** What the model answers. */
const SuggestionsAnswer = structuredAnswer(a.object({
  suggestions: a.array(a.string().describe('One message, written as the person would type it to the assistant.'))
    .describe('The next messages the person is most likely to want to send, most likely first. Empty when nothing useful fits.'),
}));

/** The person's and the assistant's words in a message (its text, and what it mentions by name), without fn calls, their payloads or cite markers. */
export function messageWords(message: Pick<ChatMessage, 'parts'>): string {
  return message.parts.flatMap((part) => {
    if (part.type === 'text') { return [part.text.replace(CITE_MARKER, '')]; }
    return part.type === 'mention' ? [`@${part.label}`] : [];
  }).join('').trim();
}

/**
 * The end of a conversation as the model reads it: each message's words after who wrote it, oldest first, cut to the
 * last `chars` characters (a cut start begins with an ellipsis, within the count).
 */
export function conversationTail(messages: readonly Pick<ChatMessage, 'role' | 'parts'>[], chars: number): string {
  const text = messages.flatMap((message) => {
    const words = messageWords(message);
    return words === '' ? [] : [`${message.role === 'user' ? 'Person' : 'Assistant'}: ${words}`];
  }).join('\n\n');
  return text.length <= chars ? text : `…${text.slice(text.length - chars + 1)}`;
}

/** The answer's suggestions, tidied: trimmed, one line, not empty, not too long, no repeats, at most `count`. */
export function tidySuggestions(texts: readonly string[], count: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of texts) {
    const text = raw.replace(/\s+/g, ' ').trim().replace(/^["“](.*)["”]$/, '$1').trim();
    const key = text.toLowerCase();
    if (text === '' || text.length > MAX_CHAT_SUGGESTION_CHARS || seen.has(key)) { continue; }
    seen.add(key);
    out.push(text);
    if (out.length >= Math.min(count, MAX_CHAT_SUGGESTIONS)) { break; }
  }
  return out;
}

/** The prompt: what the task is, in general terms, then the conversation's end. */
export function suggestionsPrompt(conversation: string, count: number): LlmMessage[] {
  const system = [
    'You suggest what a person might say next in their conversation with an AI assistant.',
    'You are given the end of the conversation: the person\'s messages and the assistant\'s replies, oldest first. The start may be cut off.',
    `Write up to ${count} short messages the person is likely to want to send next, most likely first. They are shown as one-tap replies the person can send as they are.`,
    'Rules for each suggestion:',
    '- Write it in the person\'s voice, as they would type it to the assistant: first person, addressed to the assistant. Never write as the assistant, and never describe the person.',
    '- Keep it short: one sentence, a few words where that is enough.',
    '- Write it in the language the person writes in.',
    '- Make it a natural next step that follows from the latest reply: answer a question the assistant asked, take up an offer it made, ask for a change or more detail, or move on to what usually comes next.',
    '- Make each one different from the others, and from what the person already said.',
    '- Ground it in the conversation: never invent facts, names, numbers or choices it does not contain.',
    '- When the assistant asked a question with clear options, the options make good suggestions.',
    `Give fewer than ${count}, or none, when fewer fit: an empty list is better than suggestions that don't help.`,
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: `The end of the conversation:\n\n${conversation}` },
  ];
}

/** What chat suggestions use. */
export interface ChatSuggesterDeps {
  readonly store: HubStore;
  readonly bus: EventBus;
  readonly log: Logger;
  readonly clock: () => number;
  readonly llm: Pick<LlmGateway, 'chat'>;
  readonly roles: Pick<ModelRoles, 'resolve'>;
}

/** How many messages are read, at most, to find the last characters of the conversation. */
const MAX_MESSAGES = 200;
/** Messages read per page, newest first. */
const PAGE = 40;

/** Chat suggestions after agent turns. */
export class ChatSuggester {
  readonly #deps: ChatSuggesterDeps;

  constructor(deps: ChatSuggesterDeps) {
    this.#deps = deps;
  }

  /**
   * A turn settled: offer the next messages when the rules allow (see the module's notes). Never throws: a failure is
   * logged and offers nothing. Resolves with what was offered (empty when nothing was).
   */
  async afterTurn(id: TurnId, end: TurnEnd): Promise<readonly string[]> {
    try {
      return await this.#afterTurn(id, end);
    } catch (error) {
      this.#deps.log.warn('chat.suggestions.failed', { turn: id, error: messageOf(error) });
      return [];
    }
  }

  async #afterTurn(id: TurnId, end: TurnEnd): Promise<readonly string[]> {
    const { store } = this.#deps;
    if (end !== 'done') { return []; }
    const setting = (await readChatSuggestions(store)).value;
    if (!chatSuggestionsOn(setting)) { return []; }
    const turn = await store.table('turns').get(id);
    if (turn?.session === undefined || turn.status !== 'done') { return []; }
    const session = await store.table('sessions').get(turn.session);
    if (session === undefined || !this.#suggestsIn(session)) { return []; }
    if (await store.table('turns').count({ session: session.id, status: 'running' }) > 0) { return []; }
    const answered = await store.table('messages').find({ where: { session: session.id, turn: id, role: 'assistant', status: 'done' }, limit: 1 });
    if (answered.items.length === 0) { return []; }
    const model = await this.#deps.roles.resolve('chat_suggest');
    if (model === undefined) {
      this.#deps.log.info('chat.suggestions.no-model', { turn: id });
      return [];
    }
    const conversation = conversationTail(await this.#recent(session.id, setting.chars), setting.chars);
    if (conversation === '') { return []; }
    const answer = await this.#deps.llm.chat(
      { request: { messages: suggestionsPrompt(conversation, setting.count), temperature: 0.4, responseFormat: SuggestionsAnswer.responseFormat }, model: { model: model.model }, provider: model.provider, priority: 'interactive' },
      { purpose: CHAT_SUGGESTIONS_PURPOSE, actor: turn.actor, session: session.id }, AbortSignal.timeout(60_000),
    );
    const parsed = SuggestionsAnswer.read(answer.value);
    if (parsed === undefined) {
      this.#deps.log.warn('chat.suggestions.unreadable', { turn: id, call: answer.call });
      return [];
    }
    const texts = tidySuggestions(parsed.suggestions, setting.count);
    this.#deps.log.info('chat.suggestions.made', { turn: id, session: session.id, count: texts.length, call: answer.call });
    if (texts.length === 0) { return []; }
    return (await this.#keep(session.id, id, texts)) ? texts : [];
  }

  /** Whether a chat gets suggestions: the person's own (not shared with other people), not archived, an A/B fork or a subagent's. */
  #suggestsIn(session: Session): boolean {
    return !session.archived && session.fork === undefined && session.forkOf === undefined && session.subagentOf === undefined && peopleOf(session).length <= 1;
  }

  /** Keep them on the chat and send them, unless something was said after the turn while they were made. */
  async #keep(session: SessionId, turn: TurnId, texts: readonly string[]): Promise<boolean> {
    const { store } = this.#deps;
    const kept = await store.tx(async (tx) => {
      const latest = await tx.table('messages').find({ where: { session, role: { in: ['user', 'assistant'] } }, order: [['createdAt', 'desc']], limit: 1 });
      if (latest.items[0]?.turn !== turn) { return false; }
      if (await tx.table('turns').count({ session, status: 'running' }) > 0) { return false; }
      const row = await tx.table('sessions').get(session);
      if (row === undefined) { return false; }
      const chatSuggestions: ChatSuggestions = { texts: [...texts], turn, at: this.#deps.clock() };
      await tx.table('sessions').put({ ...row, chatSuggestions });
      return true;
    });
    if (kept) { this.#deps.bus.publish('chat.suggestions', { session, texts, turn }); }
    return kept;
  }

  /** The newest messages of the chat, oldest first, enough to hold `chars` characters of words; undone turns left out. */
  async #recent(session: SessionId, chars: number): Promise<ChatMessage[]> {
    const { store } = this.#deps;
    const undone = new Set((await store.table('turns').find({ where: { session, status: 'undone' }, limit: 1000 })).items.map((turn) => turn.id));
    const out: ChatMessage[] = [];
    let words = 0;
    let before: number | undefined;
    while (out.length < MAX_MESSAGES && words < chars) {
      const page = await store.table('messages').find({
        where: { session, role: { in: ['user', 'assistant'] }, ...(before === undefined ? {} : { createdAt: { lt: before } }) }, order: [['createdAt', 'desc']], limit: PAGE,
      });
      for (const message of page.items) {
        before = message.createdAt;
        if (undone.has(message.turn)) { continue; }
        out.push(message);
        words += messageWords(message).length + 16;
      }
      if (page.items.length < PAGE) { break; }
    }
    return out.reverse();
  }
}
