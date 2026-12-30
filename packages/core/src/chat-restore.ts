/**
 * A fnloom chat's JSON export with its history (`ChatExportHistory`, version 2) made into the same chat again, on this
 * hub or another: every row it holds, with fresh ids, so importing it twice, or into the hub it came from, never
 * touches the chat it was exported from. Nothing is written here: the hub's import (`hub/src/chat/transfer/import.ts`)
 * writes the rows in one transaction, and the web's mock hub keeps them in memory.
 *
 * - **Ids.** Every id of the chat's own things (chats, messages, turns, runs, approvals, questions, model calls,
 *   compactions, deliveries) is swapped for a fresh one wherever it stands, in text too, so the rows keep pointing at
 *   each other.
 * - **People.** The person who exported it is the person importing it, the new chat's owner. Everyone else in it
 *   stands under an id of their own that no one signs in as, with the name they had (`Session.importedView`), so their
 *   messages show under their names and the chat is shared with no one. Agents, systems and MCP servers keep their ids
 *   (an agent's actor is made from its snapshot when this hub has none).
 * - **History only.** Nothing runs again and nothing is charged: what was still going when it was exported ends
 *   cancelled (its card says so), approvals still waiting end expired, questions unanswered end failed. No run can be
 *   undone or resumed (their undo and resume data are dropped), and the model calls' spend stays out of this hub's
 *   ledger and spending reports: the chat's cost shows as it was there (`ImportedView.cost`).
 */
import { z } from 'zod';
import { ChatExportHistory, type ChatExport } from './chat-transfer.ts';
import { ActorId, ID_PREFIXES, isIdKind, mintId, type IdKind, type QualifiedName, type SessionId } from './primitives.ts';
import { ChatMessage, type ImportedView, type Participant, type Session } from './records/chat.ts';
import type { Approval } from './records/actors.ts';
import type { Compaction } from './records/compaction.ts';
import type { HandlerCall, LlmInteraction, Run, StateField, Turn } from './records/runs.ts';
import { isSettled } from './run.ts';

/** The kinds of id an imported chat gets fresh ones of: those of its own things. */
const OWN_KINDS: readonly IdKind[] = ['session', 'turn', 'run', 'message', 'approval', 'handlerCall', 'llmInteraction', 'compaction', 'delivery'];

/** Prefix → kind, for the kinds an import swaps. */
const KIND_OF_PREFIX = new Map<string, IdKind>(OWN_KINDS.map((kind) => [ID_PREFIXES[kind], kind]));

/** Any id (of those kinds, or a person's) inside text: a prefix, `_`, letters and digits, not inside a longer word. */
const ID_IN_TEXT = new RegExp(`(?<![A-Za-z0-9_])(?:${[...OWN_KINDS.map((k) => ID_PREFIXES[k]), ID_PREFIXES.actor].join('|')})_[A-Za-z0-9]+(?![A-Za-z0-9])`, 'g');

/** The kinds of actor that are people (or groups of them). */
const PEOPLE_KINDS: ReadonlySet<string> = new Set(['user', 'group']);

/** A person's random id (a deterministic id, an agent's `act_agent.<fn>`, holds a `.`). */
const PERSON_ID = /^act_[A-Za-z0-9]+$/;

/** Every string a value holds (object keys too). */
function strings(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 200) return;
  if (typeof value === 'string') { out.add(value); return; }
  if (typeof value !== 'object' || value === null) return;
  if (Array.isArray(value)) { for (const item of value) strings(item, out, depth + 1); return; }
  for (const [key, item] of Object.entries(value)) { out.add(key); strings(item, out, depth + 1); }
}

/** A fresh id of the kind an id's prefix names. */
function freshLike(id: string): string | undefined {
  const kind = KIND_OF_PREFIX.get(id.slice(0, id.indexOf('_')));
  return kind === undefined || !isIdKind(kind) ? undefined : mintId(kind);
}

/** What restoring needs to know of the import. */
export interface RestoreInput {
  /** The person importing it: the new chat's owner. */
  readonly owner: ActorId;
  readonly folder: string;
  readonly archive: boolean;
  /** The chat's mark (`Session.imported`). */
  readonly mark: string;
  /** The agent the chat answers with here: its own when this hub has it, else the hub's chat agent. */
  readonly agent: QualifiedName;
  /** The actors this hub has, of those the export names, with their kinds (`user`, `agent`, …). */
  readonly known: ReadonlyMap<string, string>;
  readonly now: number;
}

/** The rows of a restored chat, ready to write. */
export interface RestoredChat {
  readonly session: Session;
  /** Its subagents' and variants' chats. */
  readonly sessions: readonly Session[];
  /** Every message, the chat's own and the other chats'. */
  readonly messages: readonly ChatMessage[];
  readonly turns: readonly Turn[];
  readonly runs: readonly Run[];
  readonly approvals: readonly Approval[];
  readonly handlerCalls: readonly HandlerCall[];
  readonly stateFields: readonly StateField[];
  readonly llmCalls: readonly LlmInteraction[];
  readonly compactions: readonly Compaction[];
  /** The agents the chat names that this hub has no actor for: made from the export's snapshot. */
  readonly agents: ReadonlyArray<{ readonly id: ActorId; readonly fn: QualifiedName; readonly name: string; readonly about: string }>;
  /** Old id → new id, for every id swapped (people too). */
  readonly ids: ReadonlyMap<string, string>;
}

/** What the export carries besides its version and summary: the chat's messages and its history. */
type Payload = { readonly messages: ChatMessage[]; readonly history: ChatExportHistory };

/** The people of a chat after the import: the importer as owner, everyone else as they map, each once. */
function participantsOf(session: Session, owner: ActorId, isMain: boolean, now: number): Participant[] {
  const out: Participant[] = [];
  for (const p of session.participants) {
    if (out.some((q) => q.actor === p.actor)) continue;
    if (p.actor === owner) {
      out.push({ ...p, role: isMain || p.role === 'owner' ? 'owner' : p.role });
      continue;
    }
    // the owner it had there is a member here: the chat has one owner, the importer
    out.push({ ...p, role: p.role === 'owner' ? 'member' : p.role });
  }
  if (!out.some((p) => p.actor === owner)) out.unshift({ actor: owner, role: 'owner', notify: 'all', joinedAt: session.createdAt || now });
  // the importer first, as a chat lists its owner
  return [...out.filter((p) => p.actor === owner), ...out.filter((p) => p.actor !== owner)];
}

/** Restore an export's chat (its history): every row with fresh ids, settled, owned by the importer. */
export function restoreChat(exported: ChatExport & { readonly history: ChatExportHistory }, input: RestoreInput): RestoredChat {
  const payload: Payload = { messages: exported.messages, history: exported.history };
  const history = exported.history;
  const exporter = exported.exportedBy ?? history.session.owner;
  // ids: the id of every thing of the chat's own (each row's, and each message's turn), and every person but the
  // exporter (who is the importer); an id of something outside the chat (a run named in an fn's args) stays
  const ids = new Map<string, string>();
  const own = [
    history.session.id, ...history.sessions.map((s) => s.id), ...payload.messages.flatMap((m) => [m.id, m.turn]), ...history.messages.flatMap((m) => [m.id, m.turn]),
    ...history.turns.map((t) => t.id), ...history.runs.map((r) => r.id), ...history.approvals.map((x) => x.id), ...history.handlerCalls.map((c) => c.id),
    ...history.llmCalls.map((c) => c.id), ...history.compactions.map((c) => c.id),
  ];
  for (const id of own) {
    if (!ids.has(id)) {
      const fresh = freshLike(id);
      if (fresh !== undefined) ids.set(id, fresh);
    }
  }
  const found = new Set<string>();
  strings(payload, found);
  const actorKinds = new Map(history.actors.map((a) => [a.id, a]));
  const people: Array<ImportedView['people'][number]> = [];
  for (const value of found) {
    if (!PERSON_ID.test(value) || ids.has(value)) continue;
    if (value === exporter) { ids.set(value, input.owner); continue; }
    // an agent, a system or an MCP server this hub has keeps its id; anyone else stands under an id of their own, whatever
    // the export says they are (so an export can never name someone of this hub into the chat)
    const here = input.known.get(value);
    if (here !== undefined && !PEOPLE_KINDS.has(here)) continue;
    const stand = mintId('actor');
    ids.set(value, stand);
    const snapshot = actorKinds.get(ActorId.parse(value));
    people.push({ actor: stand, name: snapshot?.name ?? 'Someone', ...(snapshot?.email === undefined ? {} : { email: snapshot.email }) });
  }
  // people an imported chat already named by name keep those names
  for (const chat of [history.session, ...history.sessions]) {
    for (const person of chat.importedView?.people ?? []) {
      const mapped = ids.get(person.actor);
      if (mapped !== undefined && mapped !== input.owner && !people.some((p) => p.actor === mapped)) people.push({ ...person, actor: ActorId.parse(mapped) });
    }
  }
  // agents, systems and MCP servers this hub doesn't have keep their names too
  for (const actor of history.actors) {
    if (!PEOPLE_KINDS.has(actor.kind) && !PERSON_ID.test(actor.id) && !input.known.has(actor.id) && !people.some((p) => p.actor === actor.id)) people.push({ actor: actor.id, name: actor.name });
  }
  const restored = parseSwapped(JSON.parse(JSON.stringify(payload).replace(ID_IN_TEXT, (id) => ids.get(id) ?? id)));
  const sessionIds = new Set<string>([restored.history.session.id, ...restored.history.sessions.map((s) => s.id)]);
  const mainId = restored.history.session.id;
  const exportedAt = exported.exportedAt;
  const cost = (old: SessionId): Pick<ImportedView, 'cost'> => {
    const was = history.costs[old];
    return was === undefined ? {} : { cost: was };
  };
  const view = (old: SessionId): ImportedView => {
    const lastCall = history.lastCalls?.[old];
    return { people: people.slice(0, 500), ...cost(old), ...(lastCall === undefined ? {} : { lastCall }) };
  };
  const tidy = (session: Session, isMain: boolean, old: SessionId): Session => {
    const {
      messagesIndexed: _indexed, branchOf: _branchOf, branchAt: _branchAt, importedView: _view, imported: _imported, ...rest
    } = session;
    const base: Session = {
      ...rest, owner: input.owner, participants: participantsOf(session, input.owner, isMain, input.now), status: 'idle', importedView: view(old),
    };
    if (!isMain) return base;
    const { forkOf: _forkOf, fork: _fork, subagentOf: _subagentOf, subagent: _subagent, plan: _plan, ...own } = base;
    return { ...own, agent: input.agent, folder: input.folder, archived: input.archive, imported: input.mark };
  };
  const session = tidy(restored.history.session, true, history.session.id);
  const sessions = restored.history.sessions.map((s, i) => tidy(s, false, history.sessions[i]?.id ?? s.id));
  const inChats = (id: SessionId | undefined): SessionId => (id !== undefined && sessionIds.has(id) ? id : mainId);
  const messages = [...restored.messages, ...restored.history.messages].map((m): ChatMessage => (m.status === 'streaming' ? { ...m, status: 'done' } : m));
  // a turn copies (a branch's card) or answers under (a subagent's) only a turn of the chat's own: one the export names
  // outside it would read another chat's runs
  const fresh = new Set(ids.values());
  const turns = restored.history.turns.map((turn): Turn => {
    const { copyOf, parentTurn, ...rest } = turn;
    return {
      ...rest, session: inChats(turn.session), ...(copyOf !== undefined && fresh.has(copyOf) ? { copyOf } : {}), ...(parentTurn !== undefined && fresh.has(parentTurn) ? { parentTurn } : {}),
      ...(turn.status === 'running' || turn.status === 'paused' ? { status: 'cancelled' } : {}),
    };
  });
  const runs = restored.history.runs.map((run): Run => {
    const { undo: _undo, resume: _resume, awaitingSystem: _awaiting, ...rest } = run;
    const outcome = run.outcome?.status === 'done' ? (({ undo: _u, ...done }) => done)(run.outcome) : run.outcome;
    const settled = isSettled(run.status);
    return {
      ...rest, session: inChats(run.session), ...(outcome === undefined ? {} : { outcome }),
      ...(settled ? {} : { status: 'cancelled', endedAt: run.endedAt ?? exportedAt }),
    };
  });
  const approvals = restored.history.approvals.map((a): Approval => (a.status === 'pending' ? { ...a, status: 'expired' } : a));
  const handlerCalls = restored.history.handlerCalls.map((c): HandlerCall => (c.status === 'pending' ? { ...c, status: 'failed' } : c));
  const llmCalls = restored.history.llmCalls.map((call): LlmInteraction => {
    // the hub's spend record of the call isn't imported: the call names none
    const { modelCall: _modelCall, ...rest } = call;
    return rest.status === 'queued' || rest.status === 'streaming' ? { ...rest, status: 'aborted', endedAt: rest.endedAt ?? exportedAt } : rest;
  });
  // an agent's actor is made only under the id this hub gives that agent (`act_agent.<fn>`)
  const agents = history.actors.flatMap((a) => (a.kind === 'agent' && a.fn !== undefined && a.id === `act_agent.${a.fn}` && !input.known.has(a.id) ? [{ id: ActorId.parse(a.id), fn: a.fn, name: a.name, about: a.about ?? '' }] : []));
  return {
    session, sessions, messages, turns, runs, approvals, handlerCalls, stateFields: restored.history.stateFields, llmCalls, compactions: restored.history.compactions, agents, ids,
  };
}

/** The payload's shape, to read it again once its ids are swapped. */
const SwappedPayload = z.object({ messages: z.array(ChatMessage), history: ChatExportHistory });

/** The swapped payload, read again: swapping ids for ids of the same kinds keeps every row's shape, and reading checks it. */
function parseSwapped(value: unknown): Payload {
  const parsed = SwappedPayload.parse(value);
  return { messages: parsed.messages, history: parsed.history };
}

