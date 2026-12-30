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
 * A fnloom chat exported with its history (version 2) is imported as the same chat instead (`restore.ts`): its runs and
 * their cards, approvals, model calls, subagents' chats, people and cost, as history only (nothing runs again, nothing is
 * charged). Its files come from the export zip (their bytes checked against their hashes), or from this hub when it
 * has them and the person may hand them over; a file it can't get shows by its name and size.
 *
 * Nothing calls a model: no memories are proposed from imported chats (that would cost a model call for each).
 */
import { createHash } from 'node:crypto';
import type { Logger } from '@ayepi/log';
import {
  ActorId, CHAT_IMPORT_FOLDERS, CHAT_IMPORT_PROBLEMS_MAX, CHAT_IMPORT_SOURCE_NAMES, restoreChat, SESSION_IMPORTED_MAX, mintId, type RestoredChat,
  type ChatImportResult, type ChatImportSource, type ChatMessage, type ContentRef, type LlmMessage, type MessagePart, type QualifiedName, type Session, type SessionId,
} from '@fnloom/core';
import type { ContentStore } from '../../api/index.ts';
import type { EventBus } from '../../bus.ts';
import type { AttachedFiles } from '../deps.ts';
import type { Catalog } from '../../catalog/index.ts';
import { AGENT_KIND } from '../../execution/index.ts';
import type { HubStore } from '../../store/index.ts';
import { yieldToLoop } from '../../store/rows.ts';
import { DEFAULT_AGENT } from '../sessions.ts';
import { ensureAgentActor } from '../support.ts';
import { ImportRefused, parseExport, type ExportFile, type ImportedChat, type ImportedMessage, type ParsedExport } from './sources.ts';
import { zipFilePath } from './paths.ts';

/** What importing uses. */
export interface ChatImportDeps {
  readonly store: HubStore;
  readonly bus: EventBus;
  readonly log: Logger;
  readonly clock: () => number;
  readonly catalog: Pick<Catalog, 'fn'>;
  /** Read an uploaded file's bytes. */
  readonly read: (ref: ContentRef) => Promise<Uint8Array>;
  /**
   * A restored chat's files: the content store (to put a zip's files and see which the hub has), keeping a message's
   * file as the importer's (`AttachedFiles`), and whether the importer may hand over content the hub has
   * (`mayGiveContent`). Absent (some tests): a restored chat's files show by name and size only.
   */
  readonly files?: {
    readonly content: Pick<ContentStore, 'put' | 'has'>;
    readonly keep: AttachedFiles;
    readonly mayGive: (hash: string, actor: ActorId) => Promise<boolean>;
  };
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

/** Every actor id an export's rows name (`act_…`). */
function personIds(exported: NonNullable<ImportedChat['exported']>): ActorId[] {
  const out = new Set<ActorId>();
  for (const match of JSON.stringify([exported.messages, exported.history]).matchAll(/"(act_[^"\\]+)"/g)) {
    const id = ActorId.safeParse(match[1]);
    if (id.success) out.add(id.data);
  }
  return [...out];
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

  /** Write a chat built from another app's conversation. */
  async #write(built: BuiltChat): Promise<BuiltChat> {
    await this.#deps.store.tx(async (tx) => {
      await tx.table('sessions').insert(built.session);
      await tx.table('messages').putAll(built.messages);
    });
    return built;
  }

  /**
   * Restore a fnloom chat exported with its history and write every row of it in one transaction: the chats, their
   * messages (each file kept as the importer's when its bytes can be had), turns, runs, approvals, questions, model
   * calls, state and compactions, and an actor for each agent this hub has none of.
   */
  async #restore(exported: NonNullable<ImportedChat['exported']>, input: { owner: ActorId; folder: string; archive: boolean; mark: string; now: number; file: ExportFile }): Promise<BuiltChat> {
    const { store, catalog } = this.#deps;
    const ids = new Set(exported.history.actors.map((a) => a.id));
    // and every person-like id the rows name: the import must know which of them are someone of this hub's
    for (const id of personIds(exported)) ids.add(id);
    const known = new Map<string, string>();
    for (const id of ids) {
      const actor = await store.table('actors').get(id);
      if (actor !== undefined) known.set(id, actor.kind);
    }
    // the chat answers with its own agent where this hub has it, else the hub's chat agent
    const own = await catalog.fn(exported.history.session.agent);
    const agent = own?.decl.kind === AGENT_KIND ? exported.history.session.agent : DEFAULT_AGENT;
    const restored = restoreChat(exported, { owner: input.owner, folder: input.folder, archive: input.archive, mark: input.mark, agent, known, now: input.now });
    const messages = await this.#files(restored, exported, input.owner, input.file);
    await store.tx(async (tx) => {
      for (const actor of restored.agents) {
        if ((await tx.table('actors').get(actor.id)) === undefined) {
          await tx.table('actors').put({ id: actor.id, kind: 'agent', fn: actor.fn, name: actor.name, about: actor.about, createdAt: input.now, disabled: false });
        }
      }
      await tx.table('sessions').insert(restored.session);
      for (const session of restored.sessions) await tx.table('sessions').insert(session);
      await tx.table('messages').putAll(messages);
      await tx.table('turns').putAll(restored.turns);
      await tx.table('runs').putAll(restored.runs);
      await tx.table('approvals').putAll(restored.approvals);
      await tx.table('handlerCalls').putAll(restored.handlerCalls);
      await tx.table('stateFields').putAll(restored.stateFields);
      await tx.table('llmInteractions').putAll(restored.llmCalls);
      await tx.table('compactions').putAll(restored.compactions);
    });
    return { session: restored.session, messages };
  }

  /**
   * A restored chat's messages with their files kept as the importer's: the bytes from the export zip (only when they
   * hash to the file's ref) or this hub's own copy (only when the importer may hand it over). A file it can't get
   * loses the old hub's uri and shows by its name and size.
   */
  async #files(restored: RestoredChat, exported: NonNullable<ImportedChat['exported']>, owner: ActorId, file: ExportFile): Promise<ChatMessage[]> {
    const deps = this.#deps.files;
    const paths = new Map(exported.history.files.map((f) => [f.ref.hash, f.path]));
    const usable = new Map<string, Promise<boolean>>();
    const have = (ref: ContentRef, name: string): Promise<boolean> => {
      let got = usable.get(ref.hash);
      if (got === undefined) {
        got = (async () => {
          if (deps === undefined) return false;
          const bytes = await file(paths.get(ref.hash) ?? zipFilePath(ref, name));
          if (bytes !== undefined) {
            const put = await deps.content.put(bytes, ref.mime);
            if (put.hash === ref.hash) return true;
          }
          return (await deps.content.has(ref)) && deps.mayGive(ref.hash, owner);
        })();
        usable.set(ref.hash, got);
      }
      return got;
    };
    // a file that can't be kept shows by its name and size (logged), as a sent one does
    const keep = async (file: Parameters<AttachedFiles['keep']>[0], session: SessionId): Promise<Awaited<ReturnType<AttachedFiles['keep']>> | undefined> => {
      try {
        return await deps?.keep.keep(file, { actor: owner, session }, 0);
      } catch (error) {
        this.#deps.log.warn('chat.import.file-keep-failed', { session, name: file.name, hash: file.ref.hash, error: error instanceof Error ? error.message : String(error) });
        return undefined;
      }
    };
    return Promise.all(restored.messages.map(async (message): Promise<ChatMessage> => {
      if (!message.parts.some((p) => p.type === 'file' || (p.type === 'link' && 'file' in p.link))) return message;
      const parts = await Promise.all(message.parts.map(async (part): Promise<MessagePart> => {
        if (part.type === 'link' && 'file' in part.link) {
          const { uri: _uri, ...link } = part.link;
          if (deps === undefined || !(await have(part.link.file, part.link.title))) return { ...part, link };
          const kept = await keep({ ref: part.link.file, name: part.link.title }, message.session);
          return kept === undefined ? { ...part, link } : { ...part, link: { ...link, uri: kept.uri } };
        }
        if (part.type !== 'file') return part;
        const { uri: _uri, markupUri: _markupUri, markedUri: _markedUri, ...bare } = part;
        if (deps === undefined || !(await have(part.ref, part.name))) return bare;
        const marked = part.marked !== undefined && await have(part.marked, `${part.name}.marked`) ? { marked: part.marked } : {};
        const { marked: _marked, ...plain } = bare;
        const kept = await keep({ ref: part.ref, name: part.name, ...(part.markup === undefined ? {} : { markup: part.markup }), ...marked }, message.session);
        if (kept === undefined) return bare;
        return {
          ...plain, ...marked, uri: kept.uri, ...(kept.markupUri === undefined ? {} : { markupUri: kept.markupUri }), ...(kept.markedUri === undefined ? {} : { markedUri: kept.markedUri }),
        };
      }));
      return { ...message, parts };
    }));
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
      if (chat.exported === undefined && !chat.messages.some((m) => importedText(m) !== '')) { empty += 1; continue; }
      known.add(mark);
      let built: BuiltChat;
      try {
        built = chat.exported === undefined
          ? await this.#write(buildChat(chat, { owner: input.owner, agent, agentActor, source: parsed.source, folder, archive, now }))
          : await this.#restore(chat.exported, { owner: input.owner, folder, archive, mark, now, file: parsed.file });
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
