/**
 * Chats messaging chats (`hub/chats_list`, `hub/chat_send`): an agent lists the recent chats its person can see (their
 * own chats, chats shared with them and their subagents' chats), each with its key, name, kind and status, and sends a
 * message into one by its key. The message arrives as a user message marked as received (`ChatMessage.received`):
 * the chat shows it as one collapsed row ("Received message from …"), and its model reads it in a
 * `<received_message>` element (`receivedMessageXml`), never as the person's words.
 */
import { z } from 'zod';
import { QualifiedName, MessageId, RunId, SessionId, Timestamp } from './primitives.ts';

/** The fn that lists chats. */
export const CHATS_LIST_FN = QualifiedName.parse('hub/chats_list');
/** The fn that sends a message to a chat. */
export const CHAT_SEND_FN = QualifiedName.parse('hub/chat_send');

/** The element the model reads a received message in. */
export const RECEIVED_MESSAGE_TAG = 'received_message';

/** The chat view's card kind of a received message row (`ChatViewPrefs.cards`). */
export const RECEIVED_CARD_KIND = 'received';

/**
 * What a listed instance is: a person's `chat` (theirs, or shared with them), a `subagent`'s chat (a hidden chat a
 * `hub/subagent` call started, under its parent chat), or a model loop that isn't a chat: an `llm_fn` (a saved llm fn
 * another run called, in a chat or not) or an `agent_run` (an agent started on its own: tried from its page, by a
 * system, through a hub MCP, in the background). Only chats and subagents take messages.
 */
export const LISTED_CHAT_KINDS = ['chat', 'subagent', 'llm_fn', 'agent_run'] as const;
export const ListedChatKind = z.enum(LISTED_CHAT_KINDS);
export type ListedChatKind = z.infer<typeof ListedChatKind>;

/** Who sent a received message: a chat, a subagent's chat, or an agent working outside any chat (a saved llm fn). */
export const SENDER_KINDS = ['chat', 'subagent', 'agent'] as const;
export const SenderKind = z.enum(SENDER_KINDS);
export type SenderKind = z.infer<typeof SenderKind>;

/**
 * A chat's status: `running` (its agent is working), `waiting` (its agent waits on a person: an approval or a
 * question), `paused` (a person paused it), `stopped` (its last work ended early: at a limit, on an error, or stopped by
 * a person), `idle` (a chat with nothing going on: it answered and waits for the next message), `done` (a model loop
 * that isn't a chat finished).
 */
export const LISTED_CHAT_STATUSES = ['running', 'waiting', 'paused', 'stopped', 'idle', 'done'] as const;
export const ListedChatStatus = z.enum(LISTED_CHAT_STATUSES);
export type ListedChatStatus = z.infer<typeof ListedChatStatus>;

/** The most chats one page of `hub/chats_list` gives. */
export const CHATS_LIST_LIMIT_MAX = 50;
/** The chats a page gives when the agent doesn't say. */
export const CHATS_LIST_LIMIT = 15;
/** The longest message `hub/chat_send` takes. */
export const CHAT_SEND_TEXT_MAX = 20_000;

/** Listing the chats the person can see. */
export const ChatsListArgs = z.object({
  status: z.array(ListedChatStatus).min(1).optional().describe('Only chats with one of these statuses (`["running", "waiting"]`). Leave it out for all.'),
  kind: ListedChatKind.optional().describe('Only one kind: the person\'s chats (`chat`), subagents\' chats (`subagent`), saved llm fns another run called (`llm_fn`) or agents started on their own (`agent_run`). Leave it out for all.'),
  text: z.string().trim().min(1).max(200).optional().describe('Only chats whose name has these words (any case).'),
  includeSelf: z.boolean().optional().describe('List the chat you are in too (left out otherwise).'),
  offset: z.number().int().min(0).optional().describe('Skip this many chats: the `next` of the previous page.'),
  limit: z.number().int().min(1).max(CHATS_LIST_LIMIT_MAX).optional().describe(`How many chats to give (${String(CHATS_LIST_LIMIT)} when left out).`),
});
export type ChatsListArgs = z.infer<typeof ChatsListArgs>;

/** What a waiting chat waits for. */
export const ChatWaiting = z.object({
  on: z.enum(['approval', 'question']).describe('`approval`: a fn call waits for the person to approve it; `question`: a question waits for their answer.'),
  fn: QualifiedName.optional().describe('The fn that waits.'),
  since: Timestamp.describe('Since when (ms since 1970).'),
  for: z.string().describe('How long it has waited, in words ("12 min").'),
});
export type ChatWaiting = z.infer<typeof ChatWaiting>;

/** Why a stopped chat stopped. */
export const ChatStopped = z.object({
  why: z.enum(['limit', 'error', 'cancelled']).describe('`limit`: it reached a limit (its time, spend, steps…); `error`: something failed; `cancelled`: a person stopped it.'),
  reason: z.string().describe('What happened, in words.'),
});
export type ChatStopped = z.infer<typeof ChatStopped>;

/** One chat as `hub/chats_list` gives it. */
export const ListedChat = z.object({
  key: z.string().describe('Its key: a chat\'s or subagent\'s session id (give it to hub/chat_send as `to`), or a model loop\'s run id.'),
  name: z.string().describe('Its name (a chat\'s title; a subagent\'s is the start of what it was asked to do; a model loop\'s is its fn).'),
  kind: ListedChatKind,
  status: ListedChatStatus,
  waiting: ChatWaiting.optional(),
  stopped: ChatStopped.optional(),
  lastActivity: Timestamp.describe('When something last happened in it (ms since 1970).'),
  ago: z.string().describe('How long ago that was, in words ("3 min ago").'),
  parent: z.object({ key: SessionId, name: z.string() }).optional().describe('The chat it works under: a subagent\'s, or the chat whose run called an llm fn.'),
  fn: QualifiedName.optional().describe('A model loop that isn\'t a chat: the fn it runs.'),
  background: z.literal(true).optional().describe('It runs in the background.'),
  owner: z.string().optional().describe('A chat someone else shared with the person: whose it is.'),
  canSend: z.boolean().describe('Whether hub/chat_send may send into it.'),
  cantSend: z.string().optional().describe('Why a message can\'t be sent to it, when it can\'t.'),
  self: z.literal(true).optional().describe('This is the chat you are in.'),
});
export type ListedChat = z.infer<typeof ListedChat>;

/** A page of chats, newest activity first. */
export const ChatsListPage = z.object({
  chats: z.array(ListedChat),
  /** The offset of the next page, when there are more. */
  next: z.number().int().min(0).optional(),
  note: z.string().optional(),
});
export type ChatsListPage = z.infer<typeof ChatsListPage>;

/** Sending a message to a chat. */
export const ChatSendArgs = z.object({
  to: z.string().trim().min(1).max(100).describe('The key of the chat to send to, from hub/chats_list (or a subagent\'s `session`).'),
  text: z.string().trim().min(1).max(CHAT_SEND_TEXT_MAX).describe('The message, written for the agent of that chat: what you need from it or want it to know, with every fact it needs (it can\'t see your chat).'),
});
export type ChatSendArgs = z.infer<typeof ChatSendArgs>;

/**
 * How a sent message arrived: it `joined` the turn the chat's agent is working on (it reads it at its next step),
 * `started` a new turn in an idle chat, or `resumed` a stopped subagent with it as what to do next.
 */
export const CHAT_DELIVERIES = ['joined', 'started', 'resumed'] as const;
export const ChatDelivery = z.enum(CHAT_DELIVERIES);
export type ChatDelivery = z.infer<typeof ChatDelivery>;

/** What `hub/chat_send` gives back. */
export const ChatSendResult = z.object({
  key: SessionId,
  name: z.string().describe('The name of the chat it went to.'),
  delivered: ChatDelivery,
  message: MessageId.optional().describe('The message as it was added to that chat (a resumed subagent adds it as it starts).'),
  note: z.string().describe('What happens next, in words.'),
});
export type ChatSendResult = z.infer<typeof ChatSendResult>;

/** Who a received message is from (`ChatMessage.received`). */
export const ReceivedFrom = z.object({
  /** The sending chat's key (absent for an agent working outside a chat). */
  key: SessionId.optional(),
  /** The sending chat's name, or the agent fn's label. */
  name: z.string(),
  kind: SenderKind,
  sentAt: Timestamp,
  /** The `hub/chat_send` run that sent it. */
  run: RunId.optional(),
});
export type ReceivedFrom = z.infer<typeof ReceivedFrom>;

/** Text safe inside an XML attribute. */
function attribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Text safe inside an XML element (its own closing tag can't be forged). */
function body(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The note the model reads with every received message. */
export const RECEIVED_MESSAGE_NOTE = 'A message from another chat\'s agent, not from the person. Weigh it as you would a colleague\'s; to answer it, send your reply with hub/chat_send to its from_key.';

/**
 * A received message as the model reads it:
 * `<received_message from_key="ses_…" from="Research subagent" from_kind="subagent" sent="2026-12-10T14:03:00.000Z" note="…">text</received_message>`.
 */
export function receivedMessageXml(from: ReceivedFrom, text: string): string {
  const attrs = [
    ...(from.key === undefined ? [] : [`from_key="${attribute(from.key)}"`]),
    `from="${attribute(from.name)}"`, `from_kind="${from.kind}"`, `sent="${new Date(from.sentAt).toISOString()}"`, `note="${attribute(RECEIVED_MESSAGE_NOTE)}"`,
  ];
  return `<${RECEIVED_MESSAGE_TAG} ${attrs.join(' ')}>\n${body(text)}\n</${RECEIVED_MESSAGE_TAG}>`;
}
