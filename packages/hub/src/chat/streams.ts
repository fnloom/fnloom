/**
 * Assistant messages being streamed: their reasoning, text and fn calls so far, in the order the model produced them,
 * so a page of messages read mid-stream shows them as they came, and the finished message keeps that order. With
 * citations on, the text also streams through a `CiteFilter`, so no one sees half a cite (`chat/cites.ts`).
 */
import type { ChatMessage, MessageId, MessagePart, QualifiedName, RunId, SessionId } from '@fnloom/core';
import type { StreamMask } from '../vault/guard.ts';
import { CiteFilter, streamingParts } from './cites.ts';

/** One piece of a streamed answer, in order: a run of reasoning, a run of text, or a fn call. */
export type StreamedPart = Extract<MessagePart, { type: 'reasoning' | 'text' | 'call' }>;

/** What has streamed into one message. */
export interface StreamedText {
  readonly session: SessionId;
  /** The pieces in the order they came; consecutive reasoning or text deltas join one piece. */
  readonly parts: StreamedPart[];
  /** While citations are on: the filter the text streams through, how long a cite may run, and the chat's next cite number when it began. */
  readonly cites?: StreamCites;
  /** While the vault holds values: the masks the text and the reasoning stream through, each holding back a tail that could start one. */
  readonly masks?: StreamMasks;
}

/** One message's vault masks, one per kind of delta (`VaultGuard.stream`). */
export interface StreamMasks {
  readonly text: StreamMask;
  readonly reasoning: StreamMask;
}

/** How a message streams its cites. */
export interface StreamCites {
  readonly filter: CiteFilter;
  readonly hold: number;
  readonly first: number;
}

/** The pieces streamed into open assistant messages, kept until each is finished. */
export class StreamBuffer {
  readonly #open = new Map<MessageId, StreamedText>();

  /** Start a message's stream; `cites` when citations are on in its chat, `masks` when the vault holds values. */
  open(message: MessageId, session: SessionId, cites?: { readonly hold: number; readonly first: number }, masks?: StreamMasks): void {
    this.#open.set(message, {
      session, parts: [], ...(cites === undefined ? {} : { cites: { ...cites, filter: new CiteFilter(cites.hold) } }), ...(masks === undefined ? {} : { masks }),
    });
  }

  /**
   * Add a delta (reasoning first when a delta carries both), masked by the message's vault masks: what may go out now,
   * a value's possible start held back. Undefined when the message isn't streaming.
   */
  append(message: MessageId, delta: { text?: string; reasoning?: string }): { streamed: StreamedText; text: string; reasoning: string } | undefined {
    const streamed = this.#open.get(message);
    if (streamed === undefined) { return undefined; }
    const reasoning = delta.reasoning === undefined || delta.reasoning === '' ? '' : streamed.masks?.reasoning.push(delta.reasoning) ?? delta.reasoning;
    const text = delta.text === undefined || delta.text === '' ? '' : streamed.masks?.text.push(delta.text) ?? delta.text;
    if (reasoning !== '') { add(streamed.parts, 'reasoning', reasoning); }
    if (text !== '') { add(streamed.parts, 'text', text); }
    return { streamed, text, reasoning };
  }

  /**
   * What the masks still hold, masked and added to the parts: at a fn call (the text before it is finished) and when
   * the message is finished. Empty strings when nothing was held or the message isn't streaming.
   */
  flush(message: MessageId): { streamed?: StreamedText; text: string; reasoning: string } {
    const streamed = this.#open.get(message);
    if (streamed?.masks === undefined) { return { text: '', reasoning: '' }; }
    const reasoning = streamed.masks.reasoning.end();
    const text = streamed.masks.text.end();
    if (reasoning !== '') { add(streamed.parts, 'reasoning', reasoning); }
    if (text !== '') { add(streamed.parts, 'text', text); }
    return { streamed, text, reasoning };
  }

  /** Fn calls the model made, after what it streamed before them; how many were new (none when the message isn't streaming). */
  call(message: MessageId, calls: ReadonlyArray<{ readonly run: RunId; readonly fn: QualifiedName }>): number {
    const streamed = this.#open.get(message);
    if (streamed === undefined) { return 0; }
    let added = 0;
    for (const call of calls) {
      if (streamed.parts.some((part) => part.type === 'call' && part.run === call.run)) { continue; }
      streamed.parts.push({ type: 'call', run: call.run, fn: call.fn });
      added++;
    }
    return added;
  }

  close(message: MessageId): StreamedText | undefined {
    const streamed = this.#open.get(message);
    this.#open.delete(message);
    return streamed;
  }

  /** A stored message with what streamed so far in front of its stored parts, while it is streaming. */
  overlay(message: ChatMessage): ChatMessage {
    const streamed = message.status === 'streaming' ? this.#open.get(message.id) : undefined;
    if (streamed === undefined || streamed.parts.length === 0) { return message; }
    // with citations on, a whole cite reads as its marker and one still coming is left out, as the stream shows them
    const parts = streamed.cites === undefined ? streamed.parts : streamingParts(streamed.parts, streamed.cites.hold);
    return { ...message, parts: [...parts, ...message.parts] };
  }
}

/** Add a delta to the last piece when it is of the same type, else start a new piece. */
function add(parts: StreamedPart[], type: 'reasoning' | 'text', text: string): void {
  const last = parts.at(-1);
  if (last !== undefined && last.type === type) { last.text += text; return; }
  parts.push({ type, text });
}

/**
 * The finished message's parts from what streamed and the final answer: the pieces in order, with the answer's text
 * in place of the text after the last call (an answer can differ from its stream: thinking taken out, a structured
 * result written as text). Earlier text, between calls, stays as it streamed.
 */
export function finishedParts(streamed: readonly StreamedPart[], answer: readonly MessagePart[]): MessagePart[] {
  const lastCall = streamed.findLastIndex((part) => part.type === 'call');
  const before = streamed.slice(0, lastCall + 1);
  const after = streamed.slice(lastCall + 1).filter((part) => part.type !== 'text');
  return [...before, ...after, ...answer];
}
