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
/** The most chats one `hub/chat_send` names. */
export const CHAT_SEND_TO_MAX = 20;

/** Whether archived chats are listed: with the others (`include`, the default), on their own (`only`), or not (`exclude`). */
export const CHATS_ARCHIVED = ['include', 'only', 'exclude'] as const;
export const ChatsArchived = z.enum(CHATS_ARCHIVED);
export type ChatsArchived = z.infer<typeof ChatsArchived>;

/**
 * How long ago something happened, in plain words for the model and the card: "just now", "2 min ago", "3 h ago",
 * "4 days ago".
 */
export function agoWords(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)} h ago`;
  const days = Math.floor(hours / 24);
  return `${String(days)} day${days === 1 ? '' : 's'} ago`;
}

/**
 * What sending costs, for the fns' words and the context item: a message to a chat that isn't working starts a paid
 * model turn there, and a long-idle chat's turn starts cold (its cached prompt has lapsed), which costs more.
 */
export const CHAT_SEND_COST = 'A message to a chat that isn\'t running starts a paid model turn in it, and one idle for a while starts cold (its prompt cache has lapsed), which costs more.';

/** Listing the chats the person can see. */
export const ChatsListArgs = z.object({
  status: z.array(ListedChatStatus).min(1).optional().describe('Only chats with one of these statuses (`["running", "waiting"]`). Leave it out for all.'),
  kind: ListedChatKind.optional().describe('Only one kind: the person\'s chats (`chat`), subagents\' chats (`subagent`), saved llm fns another run called (`llm_fn`) or agents started on their own (`agent_run`). Leave it out for all.'),
  text: z.string().trim().min(1).max(200).optional().describe('Only chats whose name has these words (any case).'),
  includeSelf: z.boolean().optional().describe('List the chat you are in too (left out otherwise).'),
  archived: ChatsArchived.optional().describe('Archived chats: listed with the others (`include`, when left out), only them (`only`), or not (`exclude`).'),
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
  archived: z.literal(true).optional().describe('The person archived it (a subagent: the chat it works under): they are done with it. Never message it unless they ask for it by name.'),
  updated: z.string().describe('When something last happened in it (its last message or run), from now, in words ("2 min ago", "3 h ago", "4 days ago").'),
  updatedAt: Timestamp.describe('The same, as a time (ms since 1970).'),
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
  /**
   * The chat the calling agent is in, when the list leaves it out (no `includeSelf`): said apart, so a model never takes
   * a chat of `chats` for its own.
   */
  here: z.object({ key: z.string(), name: z.string() }).optional().describe('The chat you are in. It is not in `chats`: every chat listed there is another chat.'),
  /** The offset of the next page, when there are more. */
  next: z.number().int().min(0).optional(),
  note: z.string().optional(),
});
export type ChatsListPage = z.infer<typeof ChatsListPage>;

/** One chat's key, as `hub/chat_send` takes it. */
const ChatKey = z.string().trim().min(1).max(100);

/** Sending a message to one or more chats. */
export const ChatSendArgs = z.object({
  to: z.array(ChatKey).min(1).max(CHAT_SEND_TO_MAX).describe('The keys of the chats to send it to, from hub/chats_list (or a subagent\'s `session`). The person picks which of them get it.'),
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

/** What became of the message for one chat: `sent`, `skipped` (the person left the chat unticked) or `refused` (it can't take it). */
export const CHAT_SEND_OUTCOMES = ['sent', 'skipped', 'refused'] as const;
export const ChatSendOutcome = z.enum(CHAT_SEND_OUTCOMES);
export type ChatSendOutcome = z.infer<typeof ChatSendOutcome>;

/** One chat's part of what `hub/chat_send` gives back. */
export const ChatSent = z.object({
  key: z.string(),
  name: z.string().describe('The chat\'s name (its key, when there is no such chat).'),
  outcome: ChatSendOutcome,
  delivered: ChatDelivery.optional().describe('A sent message: how it arrived.'),
  message: MessageId.optional().describe('The message as it was added to that chat (a resumed subagent adds it as it starts).'),
  note: z.string().describe('What happens next, why the person skipped it, or why it was refused, in words.'),
});
export type ChatSent = z.infer<typeof ChatSent>;

/** What `hub/chat_send` gives back: each chat named, in order. */
export const ChatSendResult = z.object({
  chats: z.array(ChatSent),
  note: z.string().describe('What happened, in words.'),
});
export type ChatSendResult = z.infer<typeof ChatSendResult>;

/**
 * One chat on `hub/chat_send`'s approval card (`PreviewPart` `chats`): what it is, how it stands, and what sending
 * would do there; or why it can't take the message (`cantSend`, never ticked).
 */
export const ChatSendTarget = z.object({
  key: z.string(),
  name: z.string(),
  kind: ListedChatKind.optional(),
  status: ListedChatStatus.optional(),
  archived: z.literal(true).optional(),
  updated: z.string().optional().describe('"3 h ago".'),
  updatedAt: Timestamp.optional(),
  delivery: ChatDelivery.optional().describe('What sending does: joins its running turn, starts a new turn, or carries a stopped subagent on.'),
  cantSend: z.string().optional(),
  unticked: z.string().optional().describe('Why the card starts it unticked ("archived", "idle 9 days"): waking it is the person\'s choice.'),
});
export type ChatSendTarget = z.infer<typeof ChatSendTarget>;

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
