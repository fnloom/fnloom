/**
 * A chat's history for its JSON export (`ChatExportHistory`, version 2): everything the chat shows, read so that an
 * import makes the same chat. Besides the chat's own messages (the export's `messages`) that is the chat's record, the
 * chats of its subagents and A/B compare variants with their messages, every turn and run they hold (and those a
 * branch's copied cards read in the chat it came from) with their approvals, questions, model calls and session
 * state, the chat's compactions, everyone the rows name by name, each chat's cost, and the files the rows hold.
 *
 * The model calls are the chat's own record of what each agent was asked and answered (`llmInteractions`), not the
 * hub's spend (`modelCalls`, the ledger): an import shows them, and charges nothing.
 */
import {
  ActorId, CONTENT_HASH, ContentRef,
  type Approval, type ChatExportActor, type ChatExportHistory, type ChatExportHistoryFile, type ChatMessage, type Compaction, type HandlerCall, type ImportedLastCall,
  type LlmInteraction, type Run, type RunId, type Session, type SessionCost, type SessionId, type StateField, type Turn, type TurnId,
} from '@fnloom/core';
import { subagentChats } from '../../metrics/spending.ts';
import type { HubStore } from '../../store/index.ts';
import { allRows } from '../../store/rows.ts';
import { zipFilePath } from './paths.ts';

/** Ids read at once with `in`. */
const BATCH = 200;
/** How deep subagents' and variants' chats are followed. */
const DEPTH = 8;

/** Rows of a table whose field is one of some values, a batch at a time. */
async function rowsWhereIn<Value extends string, Row>(values: readonly Value[], read: (batch: Value[]) => Promise<Row[]>): Promise<Row[]> {
  const out: Row[] = [];
  const unique = [...new Set(values)];
  for (let at = 0; at < unique.length; at += BATCH) out.push(...await read(unique.slice(at, at + BATCH)));
  return out;
}

/** Rows by key, once each, in the order first seen. */
function unique<Row>(rows: readonly Row[], key: (row: Row) => string): Row[] {
  const seen = new Map<string, Row>();
  for (const row of rows) if (!seen.has(key(row))) seen.set(key(row), row);
  return [...seen.values()];
}

/** The runs a message names: its own and those its parts call, show or link to. */
export function runsNamedBy(message: ChatMessage): RunId[] {
  const out = [...message.runs];
  for (const part of message.parts) {
    if (part.type === 'call' || part.type === 'invocation') out.push(part.run);
    else if (part.type === 'attachment' && part.run !== undefined) out.push(part.run);
    else if (part.type === 'link' && 'run' in part.link) out.push(part.link.run);
    else if (part.type === 'input-answer') out.push(part.run);
  }
  return out;
}

/** Whether a value is a content ref (`{ hash, size, mime }`). */
function asRef(value: unknown): ContentRef | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  if (!('hash' in value) || typeof value.hash !== 'string' || !CONTENT_HASH.test(value.hash)) return undefined;
  const parsed = ContentRef.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** A name for a file found in a value: the `name` or `title` beside its ref, else its hash's start. */
function nameBeside(holder: object, ref: ContentRef): string {
  for (const key of ['name', 'title', 'fileName']) {
    const value: unknown = Reflect.get(holder, key);
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return `file-${ref.hash.slice(0, 12)}`;
}

/**
 * Every file a value holds (a message's file and its marked copy, a link's file, a picture or file a fn gave back, a
 * preview's), once each by hash, with a name for each: walked through objects and arrays at any depth.
 */
export function filesIn(values: readonly unknown[]): ChatExportHistoryFile[] {
  const found = new Map<string, ChatExportHistoryFile>();
  const walk = (value: unknown, holder: object | undefined, depth: number): void => {
    if (depth > 64 || typeof value !== 'object' || value === null) return;
    const ref = asRef(value);
    if (ref !== undefined) {
      if (!found.has(ref.hash)) {
        const name = nameBeside(holder ?? value, ref);
        found.set(ref.hash, { ref, name, path: zipFilePath(ref, name) });
      }
      return;
    }
    if (Array.isArray(value)) { for (const item of value) walk(item, undefined, depth + 1); return; }
    for (const item of Object.values(value)) walk(item, value, depth + 1);
  };
  for (const value of values) walk(value, undefined, 0);
  return [...found.values()];
}

/** What reading a chat's history needs. */
export interface HistoryDeps {
  readonly store: HubStore;
  /** A chat's cost as its status bar shows it, or undefined to leave costs out (the hub doesn't show this person spending). */
  readonly costOf?: ((session: SessionId) => Promise<SessionCost>) | undefined;
}

/** The chats a chat's history holds besides itself: its subagents' (at any depth) and its A/B compare variants'. */
async function otherChats(store: HubStore, main: Session): Promise<Session[]> {
  const found = new Map<SessionId, Session>([[main.id, main]]);
  let level: SessionId[] = [main.id];
  for (let depth = 0; depth < DEPTH && level.length > 0; depth++) {
    const runIds = (await rowsWhereIn(level, (batch) => allRows(store.table('runs'), { where: { session: { in: batch } } }))).map((run) => run.id);
    const [bySubagent, byRun, forks] = await Promise.all([
      Promise.all(level.map((id) => subagentChats(store, id))).then((lists) => lists.flat()),
      rowsWhereIn(runIds, (batch) => allRows(store.table('sessions'), { where: { subagentOf: { in: batch } } })),
      rowsWhereIn(level, (batch) => allRows(store.table('sessions'), { where: { forkOf: { in: batch } } })),
    ]);
    const next: SessionId[] = [];
    const add = (session: Session): void => { if (!found.has(session.id)) { found.set(session.id, session); next.push(session.id); } };
    for (const session of [...byRun, ...forks]) add(session);
    for (const id of bySubagent) {
      if (found.has(id)) continue;
      const session = await store.table('sessions').get(id);
      if (session !== undefined) add(session);
    }
    level = next;
  }
  found.delete(main.id);
  return [...found.values()].sort((a, b) => a.createdAt - b.createdAt);
}

/** Every actor id a history's rows name (authors, participants, who ran, decided or stopped something). */
function actorIdsIn(values: readonly unknown[]): Set<ActorId> {
  const ids = new Set<ActorId>();
  const text = JSON.stringify(values);
  for (const match of text.matchAll(/"(act_[^"\\]+)"/g)) {
    const id = ActorId.safeParse(match[1]);
    if (id.success) ids.add(id.data);
  }
  return ids;
}

/** The model a chat's agent last called, as its model tag says it (`chatModel`): its newest model call's, else what an import kept. */
async function lastCallOf(store: HubStore, session: Session): Promise<ImportedLastCall | undefined> {
  const [newest] = (await store.table('modelCalls').find({
    where: { session: session.id, purpose: { exists: false }, system: { exists: false }, status: 'done', interaction: { exists: true } }, order: [['startedAt', 'desc']], limit: 1,
  })).items;
  if (newest === undefined) return session.importedView?.lastCall;
  const interaction = newest.interaction === undefined ? undefined : await store.table('llmInteractions').get(newest.interaction);
  return { model: newest.model, provider: newest.provider, at: newest.startedAt, ...(interaction?.routedTo === undefined ? {} : { routedTo: interaction.routedTo }) };
}

/** A chat's history (`ChatExportHistory`): the chat, the chats it started, everything they ran, and who was in them. */
export async function chatHistory(deps: HistoryDeps, session: Session, messages: readonly ChatMessage[]): Promise<ChatExportHistory> {
  const { store } = deps;
  const others = await otherChats(store, session);
  const chats = [session.id, ...others.map((s) => s.id)];
  const otherMessages = await rowsWhereIn(others.map((s) => s.id), (batch) => allRows(store.table('messages'), { where: { session: { in: batch } }, order: [['createdAt', 'asc'], ['id', 'asc']] }));
  const allMessages = [...messages, ...otherMessages];
  // the chats' turns, and those their messages name elsewhere (a branch's copies) with the turns those copy
  const ownTurns = await rowsWhereIn(chats, (batch) => allRows(store.table('turns'), { where: { session: { in: batch } } }));
  const known = new Set<string>(ownTurns.map((t) => t.id));
  const elsewhere: TurnId[] = allMessages.map((m) => m.turn).filter((t) => !known.has(t));
  let turns: Turn[] = [...ownTurns, ...await rowsWhereIn(elsewhere, (batch) => allRows(store.table('turns'), { where: { id: { in: batch } } }))];
  const copied: TurnId[] = turns.flatMap((t) => (t.copyOf !== undefined && !turns.some((u) => u.id === t.copyOf) ? [t.copyOf] : []));
  turns = unique([...turns, ...await rowsWhereIn(copied, (batch) => allRows(store.table('turns'), { where: { id: { in: batch } } }))], (t) => t.id);
  const turnIds = turns.map((t) => t.id);
  const named = allMessages.flatMap(runsNamedBy);
  const runs: Run[] = unique([
    ...await rowsWhereIn(chats, (batch) => allRows(store.table('runs'), { where: { session: { in: batch } } })),
    ...await rowsWhereIn(turnIds, (batch) => allRows(store.table('runs'), { where: { turn: { in: batch } } })),
    ...await rowsWhereIn(named, (batch) => allRows(store.table('runs'), { where: { id: { in: batch } } })),
  ], (r) => r.id).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const runIds = runs.map((r) => r.id);
  const [approvals, handlerCalls, stateFields, llmCalls, compactions]: [Approval[], HandlerCall[], StateField[], LlmInteraction[], Compaction[]] = await Promise.all([
    rowsWhereIn(runIds, (batch) => allRows(store.table('approvals'), { where: { run: { in: batch } } })),
    rowsWhereIn(runIds, (batch) => allRows(store.table('handlerCalls'), { where: { run: { in: batch } } })),
    rowsWhereIn(chats, (batch) => allRows(store.table('stateFields'), { where: { session: { in: batch } } })),
    rowsWhereIn(runIds, (batch) => allRows(store.table('llmInteractions'), { where: { run: { in: batch } } })),
    rowsWhereIn(chats, (batch) => allRows(store.table('compactions'), { where: { session: { in: batch } } })),
  ]);
  const rows: unknown[] = [session, others, allMessages, turns, runs, approvals, handlerCalls, stateFields, llmCalls, compactions];
  const actors: ChatExportActor[] = [];
  for (const id of actorIdsIn(rows)) {
    const actor = await store.table('actors').get(id);
    if (actor === undefined) continue;
    actors.push({ id: actor.id, kind: actor.kind, name: actor.name, ...(actor.kind === 'agent' ? { fn: actor.fn, about: actor.about } : {}), ...(actor.kind === 'user' ? { email: actor.email } : {}) });
  }
  // an imported chat's people who aren't on this hub keep their names
  for (const chat of [session, ...others]) {
    for (const person of chat.importedView?.people ?? []) {
      if (!actors.some((a) => a.id === person.actor)) actors.push({ id: person.actor, kind: 'user', name: person.name, ...(person.email === undefined ? {} : { email: person.email }) });
    }
  }
  const costs: Record<string, SessionCost> = {};
  if (deps.costOf !== undefined) for (const id of chats) costs[id] = await deps.costOf(id);
  const lastCalls: Record<string, ImportedLastCall> = {};
  for (const chat of [session, ...others]) {
    const last = await lastCallOf(store, chat);
    if (last !== undefined) lastCalls[chat.id] = last;
  }
  return {
    session, sessions: others, messages: otherMessages, turns: turns.sort((a, b) => a.createdAt - b.createdAt), runs,
    approvals: approvals.sort((a, b) => a.createdAt - b.createdAt), handlerCalls: handlerCalls.sort((a, b) => a.createdAt - b.createdAt), stateFields,
    llmCalls: llmCalls.sort((a, b) => a.queuedAt - b.queuedAt), compactions: compactions.sort((a, b) => a.createdAt - b.createdAt),
    actors, costs, lastCalls, files: filesIn([allMessages, runs, approvals, handlerCalls, stateFields]),
  };
}
