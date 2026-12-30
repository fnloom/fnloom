/**
 * A compacted chat's messages in the hub index, one exchange per item, so
 * `hub/chat_search` finds them by words and meaning: one `message` item per exchange (a person's message and the
 * answers that followed it until the next one), keyed `<session>:<person's message>` so a search keeps to its chat
 * by key prefix. Only compacted chats are indexed: when a compaction is done, then each time an answer in one settles.
 * A pass reads the chat from its newest indexed exchange on (`Session.messagesIndexed`), so each answer in a long chat
 * costs what was said since the last pass, not the whole chat again. Unchanged exchanges keep their rows (the indexer
 * compares a hash); vectors are made in the background. A deleted chat's items go with it; an undone turn's exchange
 * goes on the next pass. An imported chat (`chat/transfer/import.ts`) is indexed whole once it is made, compacted or
 * not, one imported chat at a time.
 */
import type { Logger } from '@ayepi/log';
import type { ChatMessage, MessageId, Session, SessionId } from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { Indexer } from '../index/index.ts';
import { StoreError } from '../store/errors.ts';
import type { HubStore } from '../store/index.ts';
import { rows } from '../store/rows.ts';
import { plainText } from './turns.ts';

/** The index kind exchanges are kept under. */
export const MESSAGE_KIND = 'message';

/** The most characters of one exchange that are indexed (the rest is found by literal and regex search). */
export const EXCHANGE_CHARS = 8_000;

/** The key prefix of a chat's exchanges. */
export function exchangePrefix(session: SessionId): string {
  return `${session}:`;
}

/** An exchange's key: its chat and the person's message that starts it. */
export function exchangeKey(session: SessionId, message: MessageId): string {
  return `${exchangePrefix(session)}${message}`;
}

/** The person's message an exchange key names. */
export function exchangeMessage(session: SessionId, key: string): string | undefined {
  const prefix = exchangePrefix(session);
  return key.startsWith(prefix) ? key.slice(prefix.length) : undefined;
}

/** One exchange: the person's message and the answers after it. */
export interface MessageExchange {
  readonly first: ChatMessage;
  readonly messages: readonly ChatMessage[];
}

/**
 * A chat's messages as exchanges, oldest first: each person's message with the agent's answers until the next one.
 * Notes the hub wrote, and answers before any person's message, are left out.
 */
export function exchangesOf(messages: readonly ChatMessage[]): MessageExchange[] {
  const out: Array<{ first: ChatMessage; messages: ChatMessage[] }> = [];
  for (const message of messages) {
    if (message.role === 'user') out.push({ first: message, messages: [message] });
    else if (message.role === 'assistant') out.at(-1)?.messages.push(message);
  }
  return out;
}

/** An exchange's text as it is indexed: each message on its own lines, led by who wrote it. */
export function exchangeText(exchange: MessageExchange, nameOf: (message: ChatMessage) => string): string {
  return exchange.messages
    .map((message) => ({ message, text: plainText(message.parts) }))
    .filter(({ text }) => text !== '')
    .map(({ message, text }) => `${message.role === 'user' ? 'Person' : 'Agent'} (${nameOf(message)}): ${text}`)
    .join('\n\n').slice(0, EXCHANGE_CHARS);
}

/** What the message index uses. */
export interface ChatMessageIndexDeps {
  readonly store: HubStore;
  readonly bus: EventBus;
  readonly log: Logger;
  /** The hub's indexer, read when it is needed. */
  readonly indexer: () => Pick<Indexer, 'upsert' | 'remove'>;
}


/**
 * Messages a pass reads at once (an older exchange read on its own, or the start of one found by reading back: a few
 * at once, as an exchange is a few messages), and exchanges it hands the indexer at once.
 */
const READ_PAGE = 100;
const EXCHANGE_PAGE = 8;
const UPSERT_BATCH = 50;

/** Where a chat's index stands: the person's message that starts the newest exchange indexed, and when it was written. */
type IndexMark = NonNullable<Session['messagesIndexed']>;

/** What one pass did: the exchanges it indexed, the keys it dropped, and the newest exchange it saw. */
interface PassTally {
  indexed: number;
  readonly gone: string[];
  readonly firsts: Set<MessageId>;
  newest?: ChatMessage;
}

/** Keeps compacted chats' exchanges in the index. */
export class ChatMessageIndex {
  readonly #deps: ChatMessageIndexDeps;
  /** One pass at a time per chat; a chat asked again while it runs gets one more pass after. */
  readonly #running = new Map<SessionId, Promise<void>>();
  readonly #again = new Set<SessionId>();
  /** Settled messages older than where a chat's index stands (an answer a late run attached to): their exchanges are indexed again. */
  readonly #changed = new Map<SessionId, ChatMessage[]>();
  /** Imported chats waiting to be indexed, and the pass working through them. */
  readonly #imported: SessionId[] = [];
  #draining: Promise<void> | undefined;

  constructor(deps: ChatMessageIndexDeps) {
    this.#deps = deps;
  }

  /** Follow the bus: a done compaction, an answer settling in a compacted chat, a deleted chat. Returns the stop. */
  start(): () => void {
    const { bus } = this.#deps;
    const stops = [
      bus.subscribe('compaction', ({ compaction }) => { if (compaction.status === 'done' && !compaction.undone) this.#soon(compaction.session); }),
      bus.subscribe('message', ({ message }) => { if (message.role === 'assistant' && message.status === 'done') this.#soon(message.session, true, message); }),
      bus.subscribe('session.deleted', ({ session }) => { this.#changed.delete(session); void this.forget(session).catch((error: unknown) => { this.#failed(session, error); }); }),
      bus.subscribe('session.imported', ({ session }) => { this.#queueImported(session); }),
    ];
    return () => { for (const stop of stops) stop(); };
  }

  /** Index a chat soon (only a compacted one when `ifCompacted`), with a message that settled in it. */
  #soon(session: SessionId, ifCompacted = false, settled?: ChatMessage): void {
    if (settled !== undefined) this.#changed.set(session, [...(this.#changed.get(session) ?? []), settled]);
    const run = async (): Promise<void> => {
      const changed = this.#changed.get(session) ?? [];
      this.#changed.delete(session);
      await this.index(session, { changed, ifCompacted });
    };
    if (this.#running.has(session)) { this.#again.add(session); return; }
    const pass = run().catch((error: unknown) => { this.#failed(session, error); }).finally(() => {
      this.#running.delete(session);
      if (this.#again.delete(session)) this.#soon(session, ifCompacted);
    });
    this.#running.set(session, pass);
  }

  /**
   * Index an imported chat (`session.imported`): one at a time, in the order they came, as an import makes many chats at
   * once and each pass reads a whole chat.
   */
  #queueImported(session: SessionId): void {
    this.#imported.push(session);
    this.#drainImported();
  }

  /**
   * Start a pass over the imported chats waiting, unless one is running. The pass is cleared a microtask after its loop
   * ends, so a chat queued in that gap is picked up by a fresh pass started when the old one clears.
   */
  #drainImported(): void {
    if (this.#draining !== undefined || this.#imported.length === 0) return;
    this.#draining = (async () => {
      for (let next = this.#imported.shift(); next !== undefined; next = this.#imported.shift()) {
        const id = next;
        await this.index(id).catch((error: unknown) => { this.#failed(id, error); });
      }
    })().finally(() => {
      this.#draining = undefined;
      this.#drainImported();
    });
  }

  /** Resolves once the passes running now (and the imported chats waiting) are done (tests). */
  async idle(): Promise<void> {
    while (this.#running.size > 0 || this.#draining !== undefined) await Promise.all([...this.#running.values(), this.#draining]);
  }

  /**
   * Index a chat's exchanges from where its index stands (`Session.messagesIndexed`) on, so a pass reads what was said
   * since the last one, not the whole chat: the newest exchange indexed again (its answers may have grown), each newer
   * one, and the exchanges of `changed` messages older than that. The first pass of a chat reads it all. An exchange
   * that is gone (its person's message removed) or has no text any more is dropped. Answers how many were indexed.
   */
  async index(session: SessionId, options: { readonly changed?: readonly ChatMessage[]; readonly ifCompacted?: boolean } = {}): Promise<number> {
    const { store } = this.#deps;
    const chat = await store.table('sessions').get(session);
    if (chat === undefined || (options.ifCompacted === true && chat.compacted === undefined)) return 0;
    const mark = chat.messagesIndexed;
    const tally: PassTally = { indexed: 0, gone: [], firsts: new Set() };
    const names = new Map<string, string>();
    await this.#scan(session, mark?.at, tally, names);
    // the newest exchange indexed before is gone (an undone turn's messages removed): its item goes, and the index
    // stands at the exchange before it
    let next: IndexMark | undefined = tally.newest === undefined ? mark : { message: tally.newest.id, at: tally.newest.createdAt };
    if (mark !== undefined && !tally.firsts.has(mark.message)) {
      tally.gone.push(exchangeKey(session, mark.message));
      if (tally.newest === undefined) {
        const before = await this.#startOf(session, { lt: mark.at });
        next = before === undefined ? mark : { message: before.id, at: before.createdAt };
      }
    }
    // older messages that changed: each one's exchange, read on its own
    for (const message of options.changed ?? []) {
      if (mark === undefined || message.createdAt >= mark.at || message.session !== session) continue;
      const first = message.role === 'user' ? message : await this.#startOf(session, { lte: message.createdAt });
      if (first === undefined || tally.firsts.has(first.id)) continue;
      await this.#scan(session, first.createdAt, tally, names, first.id);
    }
    const indexer = this.#deps.indexer();
    await indexer.remove(MESSAGE_KIND, tally.gone);
    if (next !== undefined && (next.message !== mark?.message || next.at !== mark.at)) {
      await store.table('sessions').update(session, { messagesIndexed: next }).catch((error: unknown) => {
        // a chat deleted meanwhile has nothing to keep a mark on
        if (!(error instanceof StoreError && error.code === 'missing')) throw error;
      });
    }
    this.#deps.log.debug('chat.messages.indexed', { session, exchanges: tally.indexed, removed: tally.gone.length });
    return tally.indexed;
  }

  /**
   * Read a chat's messages oldest first from `from` (all of them without), a page at a time, and index each exchange as
   * it ends; with `only`, stop once the exchange that message starts has ended.
   */
  async #scan(session: SessionId, from: number | undefined, tally: PassTally, names: Map<string, string>, only?: MessageId): Promise<void> {
    const { store } = this.#deps;
    const indexer = this.#deps.indexer();
    const items: Array<{ kind: typeof MESSAGE_KIND; key: string; text: string }> = [];
    const flush = async (): Promise<void> => {
      if (items.length === 0) return;
      await indexer.upsert(items.splice(0), { vectors: 'background' });
    };
    const end = async (exchange: { first: ChatMessage; messages: ChatMessage[] } | undefined): Promise<void> => {
      if (exchange === undefined) return;
      tally.firsts.add(exchange.first.id);
      if (only === undefined) tally.newest = exchange.first;
      for (const author of new Set(exchange.messages.map((m) => m.author))) {
        if (!names.has(author)) names.set(author, (await store.table('actors').get(author))?.name ?? 'someone');
      }
      const key = exchangeKey(session, exchange.first.id);
      const text = exchangeText(exchange, (message) => names.get(message.author) ?? 'someone');
      if (text === '') { tally.gone.push(key); return; }
      items.push({ kind: MESSAGE_KIND, key, text });
      tally.indexed += 1;
      if (items.length >= UPSERT_BATCH) await flush();
    };
    let current: { first: ChatMessage; messages: ChatMessage[] } | undefined;
    let cursor: string | undefined;
    reading: do {
      const page = await store.table('messages').find({
        where: { session, ...(from === undefined ? {} : { createdAt: { gte: from } }) }, order: [['createdAt', 'asc']], limit: only === undefined ? READ_PAGE : EXCHANGE_PAGE, ...(cursor === undefined ? {} : { cursor }),
      });
      for (const message of page.items) {
        if (message.status === 'streaming') continue;
        if (message.role === 'user') {
          if (only !== undefined && current?.first.id === only) break reading;
          await end(current);
          current = { first: message, messages: [message] };
        } else if (message.role === 'assistant') current?.messages.push(message);
      }
      cursor = page.cursor;
    } while (cursor !== undefined);
    await end(current);
    await flush();
  }

  /** The person's message that starts the exchange at or before a time (`lte`), or before it (`lt`): read back a page at a time. */
  async #startOf(session: SessionId, at: { readonly lt: number } | { readonly lte: number }): Promise<ChatMessage | undefined> {
    let cursor: string | undefined;
    do {
      const page = await this.#deps.store.table('messages').find({
        where: { session, createdAt: at }, order: [['createdAt', 'desc']], limit: EXCHANGE_PAGE, ...(cursor === undefined ? {} : { cursor }),
      });
      const found = page.items.find((message) => message.role === 'user' && message.status !== 'streaming');
      if (found !== undefined) return found;
      cursor = page.cursor;
    } while (cursor !== undefined);
    return undefined;
  }

  /** Take a chat's exchanges out of the index. */
  async forget(session: SessionId): Promise<void> {
    await this.#deps.indexer().remove(MESSAGE_KIND, await this.keys(session));
  }

  /** The keys of a chat's exchanges in the index (in every space). */
  async keys(session: SessionId): Promise<string[]> {
    const prefix = exchangePrefix(session);
    const keys = new Set<string>();
    // in key order from the prefix on: the chat's keys come together, so the read stops at the first that isn't one;
    // the exchanges' text is left unread
    for await (const row of rows(this.#deps.store.table('index'), { where: { kind: MESSAGE_KIND, key: { gte: prefix } }, order: [['key', 'asc']], unread: { text: '', embedText: undefined } })) {
      if (!row.key.startsWith(prefix)) break;
      keys.add(row.key);
    }
    return [...keys];
  }

  #failed(session: SessionId, error: unknown): void {
    this.#deps.log.warn('chat.messages.index-failed', { session, error: error instanceof Error ? error.message : String(error) });
  }
}
