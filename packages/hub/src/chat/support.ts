/** Small helpers the chat services share: a monotonic clock, agent actors, session scoping, paging and system calls. */
import {
  IDS, QualifiedName, splitName, subagentAllows, type SystemName, type ActorId, type AgentActor, type FnRecord, type Json, type ManifestSection, type Participant, type Session, type SessionId,
  type TurnId, type ChatMessage,
} from '@fnloom/core';
import { canonicalJson } from '@fnloom/sdk';
import { HUB_SYSTEM, systemOf } from '../catalog/availability.ts';
import type { Catalog, CatalogEntry } from '../catalog/index.ts';
import type { SystemConnection, LinkService } from '../link/index.ts';
import type { HubStore } from '../store/index.ts';
import { ChatError } from './errors.ts';

// ─── Time ─────────────────────────────────────────────────────────────────────

/**
 * A clock that never repeats or goes back: each reading is at least 1 ms after the last. Messages created in the
 * same millisecond then still sort in the order they were made.
 */
export function monotonic(clock: () => number): () => number {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    last = Math.max(clock(), last + 1);
    return last;
  };
}

// ─── Actors and sessions ──────────────────────────────────────────────────────

/** The actor id of an agent fn. Stable, so every module finds the same actor for the same fn without a lookup. */
export function agentActorId(fn: QualifiedName): ActorId {
  return IDS.actor.parse(`act_agent.${fn}`);
}

/**
 * The actor of an agent fn, made on first use: the author of its messages and the caller of its tools, whether it
 * answers a session or was run directly. The one place agent actors are made.
 */
export async function ensureAgentActor(deps: { readonly store: HubStore; readonly clock: () => number }, fn: Pick<FnRecord, 'name' | 'decl'>): Promise<AgentActor> {
  const id = agentActorId(fn.name);
  const existing = await deps.store.table('actors').get(id);
  if (existing?.kind === 'agent') return existing;
  const agent: AgentActor = { id, kind: 'agent', fn: fn.name, name: agentName(fn.name), about: fn.decl.description, createdAt: deps.clock(), disabled: false };
  await deps.store.table('actors').put(agent);
  return agent;
}

/** A person-readable name for an agent fn: `hub/chat` → "Chat", `crm/deal_coach` → "Deal coach". */
export function agentName(fn: QualifiedName): string {
  const words = splitName(fn).local.replace(/[_.-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The scope key for state of a run outside any session: its turn, under a session id no real session has, so
 * sessionless runs keep durable, undoable state like every other run.
 */
export function turnScope(turn: TurnId): SessionId {
  return IDS.session.parse(`ses_turn.${turn}`);
}

/** A name as a qualified name, when it is one (`system/name`). */
export function asQualified(name: string): QualifiedName | undefined {
  const parsed = QualifiedName.safeParse(name);
  return parsed.success ? parsed.data : undefined;
}

/**
 * What an agent run a new message took over settles with (`execution/agent.ts`): in its run details only. Its answer in
 * the chat says nothing about it (`ChatMessage.takenOver`); older answers may still hold it as their text.
 */
export const INTERRUPTED = 'A new message came in; carrying on there.';

/** How many of a chat's latest messages a new message looks back through for ones still unanswered. */
export const UNANSWERED_SCAN = 50;

/**
 * The user messages of a chat still unanswered, oldest first: those after its last answer that settled (done or
 * failed, never one a newer message took over), that an agent was to answer, and whose turn wasn't undone. A new
 * message that wakes an agent takes over from them, and its answer covers them (`ChatMessage.covers`): the newest
 * still takes over, but its answer addresses every unanswered message, by name.
 */
export async function unansweredMessages(store: HubStore, session: Session['id']): Promise<ChatMessage[]> {
  const recent = await store.table('messages').find({ where: { session }, order: [['createdAt', 'desc']], limit: UNANSWERED_SCAN });
  const out: ChatMessage[] = [];
  for (const message of recent.items) {
    if (message.role === 'assistant') {
      const text = message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
      if (message.status === 'streaming' || message.takenOver === true || text === INTERRUPTED) continue;
      break;
    }
    if (message.role !== 'user' || message.answerers.length === 0 || message.compared === true) continue;
    // a held message called off was never read by the AI, so nothing answers it
    if (message.hold?.state === 'cancelled') continue;
    // a message that joined a turn is answered by that turn's answer (once it is no longer running)
    if (message.joined === true && (await store.table('turns').get(message.turn))?.status !== 'running') continue;
    if ((await store.table('turns').get(message.turn))?.status === 'undone') continue;
    out.push(message);
  }
  return out.reverse();
}

/** A session's participant entry for an actor. */
export function participantOf(session: Session, actor: ActorId): Participant | undefined {
  return session.participants.find((p) => p.actor === actor);
}

/**
 * Refuse someone a chat is shared with only to read (a `viewer`): sending, stopping, undoing, choosing and acting are
 * for its owner and the people it is shared with to send (`member`).
 */
export function refuseViewer(session: Session, actor: ActorId): void {
  if (participantOf(session, actor)?.role === 'viewer') { throw new ChatError('forbidden', 'This chat is shared with you to read, not to send in or change.'); }
}

/** The people (not agents) in a session. */
export function peopleOf(session: Session): Participant[] {
  return session.participants.filter((p) => p.role !== 'agent');
}

/** Whether a session lets a system's fns, context, mentions and hooks apply. The hub's own always do. */
export function allowsSystem(session: Pick<Session, 'systems'>, system: string): boolean {
  return system === HUB_SYSTEM || session.systems === 'all' || session.systems.some((s) => s === system);
}

/**
 * Whether a session lets its agent use a fn by name, as far as a subagent's fn lists go (`subagentAllows`): any fn in a
 * chat that isn't a subagent's. The systems, the person's access and the fn's availability are asked separately.
 */
export function allowsFn(session: Pick<Session, 'subagent'>, fn: string): boolean {
  return subagentAllows(session.subagent, fn);
}

/** The systems an index search for a session covers: the ones it enables, and always the hub's own. */
export function searchSystems(session: Pick<Session, 'systems'>): readonly SystemName[] | 'all' {
  return session.systems === 'all' ? 'all' : [...new Set<SystemName>([HUB_SYSTEM, ...session.systems])];
}

// ─── Values ───────────────────────────────────────────────────────────────────

/** Whether two JSON values are equal, ignoring key order. Absent equals absent only. */
export function sameJson(a: Json | undefined, b: Json | undefined): boolean {
  if (a === undefined || b === undefined) { return a === b; }
  return canonicalJson(a) === canonicalJson(b);
}

/** Escape text for an attribute of an LLM tag. */
export function escapeAttribute(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, ' ');
}

/** Escape text inside an LLM tag, so it can't close the tag it is in. */
export function escapeBody(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Markdown as the plain text it reads as, for places that can't render it (notifications, push): code fences and
 * inline code keep their text, links their label, and heading, quote and list markers and emphasis go.
 */
export function unmark(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])[*_](\S(?:.*?\S)?)[*_](?=[^\w*]|$)/gm, '$1$2')
    .replace(/`([^`]+)`/g, '$1');
}

/** Shorten text to at most `max` characters on a word boundary, with an ellipsis when cut. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) { return flat; }
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// ─── Systems ──────────────────────────────────────────────────────────────────

/** Call a connected system with a deadline; refused as `unavailable` when it isn't connected. */
export async function callSystem<T>(
  link: Pick<LinkService, 'connection'>, system: SystemName, timeout: number, call: (connection: SystemConnection, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const connection = link.connection(system);
  if (connection === undefined) { throw new ChatError('unavailable', `The ${system} system is not connected.`); }
  return call(connection, AbortSignal.any([connection.signal, AbortSignal.timeout(timeout)]));
}

/** One manifest entry by its qualified name, from the catalog. */
export async function entryOf<S extends ManifestSection>(catalog: Pick<Catalog, 'entries'>, section: S, name: QualifiedName): Promise<CatalogEntry<S> | undefined> {
  const system = systemOf(name);
  if (system === undefined) { return undefined; }
  return (await catalog.entries(section, { system })).find((entry) => entry.name === name);
}
