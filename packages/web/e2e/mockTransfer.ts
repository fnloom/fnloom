/**
 * Chat export and import in the mock hub, the way the hub does them for a chat the mock holds: a chat's JSON export
 * with its history (`ChatExportHistory`, version 2: its chats, messages, runs, model calls, approvals and questions),
 * and an uploaded export restored as the same chat under ids of its own (`restoreChat`, the hub's own code), so the
 * app draws the copy exactly as the original. Anything else falls through to the fakes.
 */
import {
  ActorId, CHAT_EXPORT_KIND, CHAT_EXPORT_VERSION, ChatExport, restoreChat, TurnId,
  type ChatExportFile, type ChatExportHistory, type ChatImportResult, type ChatMessage, type RunId, type Session, type SessionId,
} from '@fnloom/core';
import type { MockChat } from './mockChat.ts';

/** The mock's agent and its person, by name. */
const AGENT = ActorId.parse('act_agent');

/** The chats a chat holds besides itself: its subagents' (at any depth) and its compare variants'. */
function otherChats(chat: MockChat, main: SessionId): Session[] {
  const found = new Map<SessionId, Session>();
  let level: SessionId[] = [main];
  while (level.length > 0) {
    const runs = new Set<string>([...chat.runs.values()].filter((r) => r.session !== undefined && level.includes(r.session)).map((r) => r.id));
    const next = [...chat.sessions.values()].filter((s) => s.id !== main && !found.has(s.id) && ((s.subagentOf !== undefined && runs.has(s.subagentOf)) || (s.forkOf !== undefined && level.includes(s.forkOf))));
    for (const s of next) found.set(s.id, s);
    level = next.map((s) => s.id);
  }
  return [...found.values()];
}

/** A chat the mock holds as its JSON export, with its history. */
export function mockChatExport(chat: MockChat, session: SessionId, owner: { id: ActorId; name: string; email: string }, now: number): ChatExportFile {
  const main = chat.session(session);
  const others = otherChats(chat, session);
  const ids = new Set<SessionId>([session, ...others.map((s) => s.id)]);
  const messages: ChatMessage[] = chat.messages.get(session) ?? [];
  const otherMessages = others.flatMap((s) => chat.messages.get(s.id) ?? []);
  const named = new Set<RunId>([...messages, ...otherMessages].flatMap((m) => [...m.runs, ...m.parts.flatMap((p) => (p.type === 'call' || p.type === 'invocation' ? [p.run] : []))]));
  const runs = [...chat.runs.values()].filter((r) => (r.session !== undefined && ids.has(r.session)) || named.has(r.id)).sort((a, b) => a.createdAt - b.createdAt);
  const runIds = new Set<string>(runs.map((r) => r.id));
  const history: ChatExportHistory = {
    session: main, sessions: others, messages: otherMessages, turns: [], runs,
    approvals: [...chat.approvals.values()].map((a) => a.approval).filter((a) => runIds.has(a.run)),
    handlerCalls: [...chat.handlers.values()].map((h) => h.call).filter((c) => runIds.has(c.run)),
    stateFields: [], llmCalls: [...chat.calls.values()].filter((c) => runIds.has(c.run)), compactions: [],
    actors: [{ id: owner.id, kind: 'user', name: owner.name, email: owner.email }, { id: AGENT, kind: 'agent', name: 'Agent', fn: main.agent }],
    costs: {}, files: [],
  };
  const exported: ChatExport = {
    kind: CHAT_EXPORT_KIND, version: CHAT_EXPORT_VERSION, exportedAt: now, exportedBy: owner.id,
    chat: { id: main.id, title: main.title, agent: main.agent, owner: main.owner, archived: main.archived, createdAt: main.createdAt, updatedAt: main.updatedAt },
    people: main.participants.map((p) => ({ actor: p.actor, name: p.actor === owner.id ? owner.name : 'Agent', role: p.role })),
    messages, runs: runs.map((r) => ({ id: r.id, fn: r.fn, status: r.status, args: r.args, cost: r.cost, totalCost: r.totalCost, createdAt: r.createdAt })), history,
  };
  return { name: `${main.title}.json`, mime: 'application/json', text: `${JSON.stringify(exported, null, 2)}\n`, messages: messages.length };
}

/** An uploaded fnloom chat export with its history restored as the same chat in the mock; undefined for anything else. */
export function mockChatImport(chat: MockChat, bytes: Uint8Array, input: { owner: ActorId; folder?: string | undefined; archive?: boolean | undefined; now: number }): ChatImportResult | undefined {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { return undefined; }
  const parsed = ChatExport.safeParse(value);
  if (!parsed.success || parsed.data.history === undefined) return undefined;
  const exported = { ...parsed.data, history: parsed.data.history };
  const folder = input.folder ?? 'Imported';
  const archive = input.archive ?? true;
  const restored = restoreChat(exported, {
    owner: input.owner, folder, archive, mark: `fnloom:${exported.chat.id}`, agent: exported.history.session.agent, known: new Map([[AGENT, 'agent']]), now: input.now,
  });
  const stories: TurnId[] = [];
  for (const [old, fresh] of restored.ids) {
    const turn = TurnId.safeParse(old);
    if (turn.success && chat.isStoryTurn(turn.data)) stories.push(TurnId.parse(fresh));
  }
  chat.adopt({
    sessions: [restored.session, ...restored.sessions], messages: restored.messages, runs: restored.runs, calls: restored.llmCalls,
    approvals: restored.approvals, handlers: restored.handlerCalls,
  }, stories);
  return { source: 'fnloom', found: 1, imported: 1, skipped: 0, empty: 0, problems: [], folder, archived: archive, newest: restored.session.id };
}
