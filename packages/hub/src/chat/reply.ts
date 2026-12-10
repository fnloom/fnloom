/** The reply rule: which agents answer a message. */
import { addressesAgent, type ActorId, type ChatMessage, type Session } from '@fnloom/core';
import type { ReplyRule } from './index.ts';
import { agentActorId } from './support.ts';

/** A message's own words, for finding an `@` that names the agent. */
function wordsOf(message: Pick<ChatMessage, 'parts'>): string {
  return message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
}

/**
 * The session's agent answers every person's message, whether one person is in the chat or several (a chat shared
 * with others: each person's message is theirs to ask, and the agent answers it as theirs). A reply to an agent's
 * message is answered by that agent, and every agent answers a reply-all. A reply to another person's message is
 * between people: no agent answers it, unless it is a reply-all. Only user messages are answered.
 *
 * By default every person's message is answered; with the chat's per-chat switch "Only answer when someone addresses
 * it" on (`Session.addressedOnly`), the agent answers only a message that addresses it: a reply
 * to one of its messages, a reply-all, or one that names it with `@` (`@agent`, `@chat`: `addressesAgent`). A message
 * another chat's agent sent (`ChatMessage.received`) is always the chat's agent's to answer.
 */
export class SessionReplyRule implements ReplyRule {
  answerers(input: { session: Session; message: ChatMessage; repliedTo?: ChatMessage }): readonly ActorId[] {
    const { session, message, repliedTo } = input;
    if (message.role !== 'user') { return []; }
    const agents = session.participants.filter((p) => p.role === 'agent').map((p) => p.actor);
    if (message.replyAll) { return agents; }
    const addressed = repliedTo === undefined ? undefined : agents.find((agent) => agent === repliedTo.author);
    if (addressed !== undefined) { return [addressed]; }
    const own = agentActorId(session.agent);
    const sessionAgent = agents.includes(own) ? [own] : agents.slice(0, 1);
    // a message another chat's agent sent here (`hub/chat_send`) is for this chat's agent, addressed or not
    if (message.received !== undefined) { return sessionAgent; }
    if (session.addressedOnly === true) { return addressesAgent(wordsOf(message), session.agent) ? sessionAgent : []; }
    if (repliedTo !== undefined && repliedTo.role === 'user' && repliedTo.author !== message.author) { return []; }
    return sessionAgent;
  }
}
