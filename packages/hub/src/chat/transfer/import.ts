/**
 * Importing another app's conversations as chats of the person's own (`core/chat-transfer.ts`): the uploaded export is
 * read (`sources.ts`), and each conversation not imported before becomes a chat in one transaction: the chat, a note
 * saying where it came from, and its messages, the person's as theirs and the answers as the hub's chat agent's, each
 * exchange in a turn of its own. Its transcript holds the conversation as plain text, so the chat can be continued
 * where it ended: the agent reads it as the conversation so far (compacting it first when it is long).
 *
 * Imported chats keep their own times (the list sorts them where they were), go in a folder (`From ChatGPT`, `From
 * Claude`, `Imported`, or one the person names) and are archived unless the person asks otherwise. Each is marked
 * with where it came from (`Session.imported`), so importing the same export again, or a newer one, skips what is
 * already here. Once made, each is handed to the message index (`session.imported`), so `hub/chat_search` finds its
 * exchanges by words and meaning when the chat is continued.
 *
 * Nothing calls a model: no memories are proposed from imported chats (that would cost a model call for each).
 */
import { createHash } from 'node:crypto';
import type { Logger } from '@ayepi/log';
import {
  CHAT_IMPORT_FOLDERS, CHAT_IMPORT_PROBLEMS_MAX, CHAT_IMPORT_SOURCE_NAMES, SESSION_IMPORTED_MAX, mintId,
  type ActorId, type ChatImportResult, type ChatImportSource, type ChatMessage, type ContentRef, type LlmMessage, type MessagePart, type QualifiedName, type Session, type SessionId,
} from '@fnloom/core';
import type { EventBus } from '../../bus.ts';
import type { Catalog } from '../../catalog/index.ts';
import { AGENT_KIND } from '../../execution/index.ts';
import type { HubStore } from '../../store/index.ts';
import { yieldToLoop } from '../../store/rows.ts';
import { DEFAULT_AGENT } from '../sessions.ts';
import { ensureAgentActor } from '../support.ts';
import { ImportRefused, parseExport, type ImportedChat, type ImportedMessage, type ParsedExport } from './sources.ts';

/** What importing uses. */
export interface ChatImportDeps {
  readonly store: HubStore;
  readonly bus: EventBus;
  readonly log: Logger;
  readonly clock: () => number;
  readonly catalog: Pick<Catalog, 'fn'>;
  /** Read an uploaded file's bytes. */
  readonly read: (ref: ContentRef) => Promise<Uint8Array>;
}

/** What one import is asked. */
export interface ChatImportInput {
  readonly owner: ActorId;
  readonly file: ContentRef;
  readonly folder?: string | undefined;
  /** Archive the chats (default true). */
  readonly archive?: boolean | undefined;
}

/** Marks looked up at once. */
const MARK_BATCH = 200;

/** A conversation's mark (`Session.imported`): its source and id, the id hashed when it is too long. */
export function importMark(source: ChatImportSource, id: string): string {
  const mark = `${source}:${id}`;
  return mark.length <= SESSION_IMPORTED_MAX ? mark : `${source}:sha256-${createHash('sha256').update(id).digest('hex')}`;
}

/** What a message says as plain text, its files named under it. */
export function importedText(message: ImportedMessage): string {
  const files = message.files ?? [];
  const named = files.length === 0 ? '' : `[Attached: ${files.join(', ')}]`;
  return [message.text.trim(), named].filter((t) => t !== '').join('\n\n');
}

/** The date of a time as the note says it: `2024-03-03`. */
function day(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** A chat built from one imported conversation: the session row and its messages, oldest first. */
export interface BuiltChat {
  readonly session: Session;
  readonly messages: readonly ChatMessage[];
}

/**
 * Build the chat of one conversation (nothing is written): times run forward (a message the export gives no time, or
 * one earlier than the one before it, is put just after it), every person's message starts a turn its answers share,
 * and the note saying where it came from comes first.
 */
export function buildChat(chat: ImportedChat, input: { readonly owner: ActorId; readonly agent: QualifiedName; readonly agentActor: ActorId; readonly source: ChatImportSource; readonly folder: string; readonly archive: boolean; readonly now: number }): BuiltChat {
  const id: SessionId = mintId('session');
  const firstAt = chat.messages.find((m) => m.at !== undefined)?.at;
  const start = Math.min(chat.createdAt ?? firstAt ?? input.now, firstAt ?? Number.POSITIVE_INFINITY);
  let at = start;
  const note: ChatMessage = {
    id: mintId('message'), session: id, turn: mintId('turn'), author: input.owner, role: 'note',
    parts: [{ type: 'text', text: `Imported from ${CHAT_IMPORT_SOURCE_NAMES[input.source]} on ${day(input.now)}. The conversation started ${day(start)}.` }],
    runs: [], status: 'done', replyAll: false, answerers: [], createdAt: at,
  };
  const messages: ChatMessage[] = [note];
  const transcript: LlmMessage[] = [];
  let turn = mintId('turn');
  for (const message of chat.messages) {
    at = Math.max(at + 1, message.at ?? at + 1);
    const text = importedText(message);
    if (message.role === 'user') turn = mintId('turn');
    const parts: MessagePart[] = [
      ...(message.role === 'assistant' && message.reasoning !== undefined ? [{ type: 'reasoning' as const, text: message.reasoning }] : []),
      { type: 'text', text },
    ];
    messages.push({
      id: mintId('message'), session: id, turn, author: message.role === 'user' ? input.owner : input.agentActor, role: message.role,
      parts, runs: [], status: 'done', replyAll: false, answerers: message.role === 'user' ? [input.agentActor] : [], createdAt: at,
    });
    transcript.push({ role: message.role, content: text });
  }
  const session: Session = {
    id, title: chat.title, owner: input.owner, agent: input.agent,
    participants: [
      { actor: input.owner, role: 'owner', notify: 'all', joinedAt: start },
      { actor: input.agentActor, role: 'agent', notify: 'none', joinedAt: start },
    ],
    systems: 'all', tools: [], context: [], status: 'idle', transcript,
    folder: input.folder, imported: importMark(input.source, chat.id),
    createdAt: start, updatedAt: Math.max(at, chat.updatedAt ?? 0), archived: input.archive,
  };
  return { session, messages };
}

/** Imports exports into chats. */
export class ChatImporter {
  readonly #deps: ChatImportDeps;

  constructor(deps: ChatImportDeps) {
    this.#deps = deps;
  }

  /** The marks of these conversations already imported by this person. */
  async #known(owner: ActorId, marks: readonly string[]): Promise<Set<string>> {
    const known = new Set<string>();
    for (let at = 0; at < marks.length; at += MARK_BATCH) {
      const batch = marks.slice(at, at + MARK_BATCH);
      const page = await this.#deps.store.table('sessions').find({ where: { owner, imported: { in: batch } }, limit: batch.length });
      for (const session of page.items) if (session.imported !== undefined) known.add(session.imported);
    }
    return known;
  }

  /** Read an export, refusing one that isn't. */
  async #parse(file: ContentRef): Promise<ParsedExport> {
    const bytes = await this.#deps.read(file);
    return parseExport(bytes);
  }

  /** Import an uploaded export's conversations as the person's chats. */
  async import(input: ChatImportInput): Promise<ChatImportResult> {
    const { store, bus, log, clock } = this.#deps;
    const parsed = await this.#parse(input.file);
    const agent = DEFAULT_AGENT;
    const record = await this.#deps.catalog.fn(agent);
    if (record?.decl.kind !== AGENT_KIND) throw new ImportRefused('The hub\'s chat agent isn\'t available yet: try again in a moment.');
    const agentActor = (await ensureAgentActor({ store, clock }, record)).id;
    const folder = input.folder ?? CHAT_IMPORT_FOLDERS[parsed.source];
    const archive = input.archive ?? true;
    const known = await this.#known(input.owner, parsed.chats.map((chat) => importMark(parsed.source, chat.id)));
    const problems = [...parsed.problems];
    let imported = 0;
    let skipped = 0;
    let empty = 0;
    let newest: Session | undefined;
    const now = clock();
    for (const chat of parsed.chats) {
      const mark = importMark(parsed.source, chat.id);
      if (known.has(mark)) { skipped += 1; continue; }
      if (!chat.messages.some((m) => importedText(m) !== '')) { empty += 1; continue; }
      known.add(mark);
      const built = buildChat(chat, { owner: input.owner, agent, agentActor, source: parsed.source, folder, archive, now });
      try {
        await store.tx(async (tx) => {
          await tx.table('sessions').insert(built.session);
          await tx.table('messages').putAll(built.messages);
        });
      } catch (error) {
        problems.push(`“${chat.title}” couldn't be saved: ${error instanceof Error ? error.message : String(error)}.`);
        continue;
      }
      imported += 1;
      if (newest === undefined || built.session.updatedAt > newest.updatedAt) newest = built.session;
      bus.publish('session.imported', { session: built.session.id, owner: input.owner });
      // a large export is many writes: let other work in between
      if (imported % 20 === 0) await yieldToLoop();
    }
    log.info('chat.imported', { owner: input.owner, source: parsed.source, found: parsed.found, imported, skipped, empty, problems: problems.length });
    return {
      source: parsed.source, found: parsed.found, imported, skipped, empty, problems: problems.slice(0, CHAT_IMPORT_PROBLEMS_MAX), folder, archived: archive,
      ...(newest === undefined ? {} : { newest: newest.id }),
    };
  }
}
