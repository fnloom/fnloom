/**
 * Facts about a session the chat shows around the thread: who will answer the next message (the hub's reply rule,
 * worked out the same way before sending), the agent and model it answers with, the budget meter, and what the
 * embedding index suggested for a message.
 * Pure, so they are tested alone.
 */
import { addressesAgent, SKIP_REASON_LABELS, type ActorId, type ChatCapabilities, type ChatMessage, type LimitScope, type ModelChoice, type QualifiedName, type ResolvedLimits, type Session, type SessionCost, type SkipReason, type SuggestionDecider } from '@fnloom/core';
import type { Tone } from '../../ui/index.ts';
import { formatCost } from './format.ts';
import { agentName, fnLabel, humanize, localName, systemOf } from './labels.ts';

/** Who will answer a message, by the hub's reply rule, and the words that say so. */
export interface Answerers {
  readonly agents: readonly ActorId[];
  readonly text: string;
  /** Only the session's own agent, as always with one person: the agent shown beside the box already says so. */
  readonly usual: boolean;
}

/**
 * The reply rule (the hub's `chat/reply.ts`): the session's agent answers every person's message, with one person in
 * the chat or several. A reply to an agent's message is answered by that agent, every agent answers a reply-all, and
 * a reply to another person's message is between people: no agent answers it (unless it is a reply-all). With the
 * chat's "Only answer when someone addresses it" on, the agent answers only a message that addresses it: a reply to
 * its message, Reply all, or `@agent` (or `@` and its name) in the words being written (`text`).
 */
export function whoAnswers(
  session: Pick<Session, 'agent' | 'participants'> & Partial<Pick<Session, 'addressedOnly'>>, replyTo: Pick<ChatMessage, 'author'> & Partial<Pick<ChatMessage, 'role'>> | undefined,
  replyAll: boolean, me?: string, text = '',
): Answerers {
  const people = session.participants.filter((p) => p.role !== 'agent');
  const agents = session.participants.filter((p) => p.role === 'agent').map((p) => p.actor);
  const name = agentName(session.agent);
  const quiet = session.addressedOnly === true;
  if (!quiet && people.length <= 1) { return { agents: agents.slice(0, 1), text: `${name} will answer`, usual: true }; }
  if (replyAll) { return { agents, text: agents.length === 1 ? `${name} will answer` : `${agents.length} agents will answer`, usual: false }; }
  if (replyTo !== undefined && agents.includes(replyTo.author)) { return { agents: [replyTo.author], text: 'The agent you reply to will answer', usual: false }; }
  if (quiet) {
    return addressesAgent(text, session.agent) ? { agents: agents.slice(0, 1), text: `${name} will answer: you addressed it with @`, usual: false }
      : { agents: [], text: 'No agent will answer: it answers only when addressed (reply to its message, Reply all, or write @agent)', usual: false };
  }
  if (replyTo !== undefined && replyTo.role !== 'assistant' && replyTo.author !== me) { return { agents: [], text: 'No agent will answer a reply to a person; use Reply all to ask them too', usual: false }; }
  return { agents: agents.slice(0, 1), text: `${name} will answer`, usual: true };
}

/** A budget's scope for people: "Session", "Your budget", "Group", "Hub". */
export function scopeLabel(scope: LimitScope): string {
  switch (scope.scope) {
    case 'hub': return 'Hub';
    case 'work': return 'Hub work';
    case 'group': return 'Group';
    case 'user': return 'Your budget';
    case 'session': return 'This session';
    case 'turn': return 'This turn';
    case 'system': return `System ${scope.system}`;
    case 'fn': return fnLabel(scope.fn);
    case 'model': return `Model ${scope.model}`;
    case 'contextGroup': return 'Context group';
    case 'source': return 'Context source';
  }
}

/** One limit in the meter's tooltip: a budget rule (keyed by its id), or the cap every turn gets (keyed `turn`). */
export interface BudgetRow {
  readonly key: string;
  readonly label: string;
  readonly left: number;
  readonly tightest: boolean;
}

/** The budget meter: how much of the tightest budget is used, its tone, and every budget for the tooltip. */
export interface BudgetMeter {
  readonly label: string;
  /** Spent over spent-plus-left, 0 to 1. */
  readonly fraction: number;
  readonly tone: Tone;
  readonly text: string;
  readonly rows: readonly BudgetRow[];
}

/** When the meter turns amber, as a share used. */
export const BUDGET_WARN_AT = 0.8;

/**
 * The meter for `limits` (what was left when they were read) after `spentSince` more was spent, with the cap each
 * turn gets as a limit too (`turnSpent` is what the turn going now has spent). Undefined when nothing limits. The hub
 * reports what is left, not each budget's size, so "used" is the spend against it plus what is left.
 */
export function budgetMeter(limits: ResolvedLimits | undefined, spent: number, spentSince: number, turnSpent = 0): BudgetMeter | undefined {
  if (limits === undefined) { return undefined; }
  const rows = [
    ...limits.budgets.map((b) => ({ key: b.rule, label: scopeLabel(b.scope), left: Math.max(0, b.remaining - spentSince), used: spent })),
    ...(limits.turn.cost > 0 ? [{ key: 'turn', label: 'Each turn', left: Math.max(0, limits.turn.cost - turnSpent), used: turnSpent }] : []),
  ];
  const tightestKey: string | undefined = limits.limitedBy ?? [...rows].sort((a, b) => a.left - b.left)[0]?.key;
  const marked = rows.map(({ used: _, ...row }) => ({ ...row, tightest: row.key === tightestKey }));
  const tight = rows.find((row) => row.key === tightestKey) ?? rows[0];
  if (tight === undefined) { return undefined; }
  const fraction = tight.left <= 0 ? 1 : tight.used <= 0 ? 0 : tight.used / (tight.used + tight.left);
  const tone: Tone = tight.left <= 0 ? 'danger' : fraction >= BUDGET_WARN_AT ? 'warn' : 'ok';
  return { label: tight.label, fraction, tone, text: tight.left <= 0 ? `${tight.label}: budget reached` : `${formatCost(tight.left)} left · ${tight.label}`, rows: marked };
}

/** One line of a chat's cost breakdown. */
export interface CostRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  /** "~": some of it was estimated. */
  readonly estimated?: boolean;
}

/** A chat's cost breakdown: what the total is made of, the turns within it, and the same total by tool and by part. */
export interface CostBreakdown {
  /** The chat's own calls, subagents, summaries, background work: they add up to the total. */
  readonly parts: readonly CostRow[];
  /** This turn and the last, part of the total. */
  readonly turns: readonly CostRow[];
  /** The costliest fns, the rest of the fns, then the system prompt, conversation, reasoning, text and unsplit calls: they add up to the total too. */
  readonly tools: readonly CostRow[];
}

/** How many fns the breakdown lists by name before "Other fns". */
export const BREAKDOWN_TOOLS = 5;

/** A chat's cost broken down twice, each way adding up to its total. Empty when hidden or unknown. */
export function costBreakdown(cost: SessionCost | undefined): CostBreakdown {
  if (cost === undefined || cost.hidden === true) { return { parts: [], turns: [], tools: [] }; }
  const row = (key: string, label: string, usd: number, estimated = false): CostRow => ({ key, label, value: `${estimated ? '~' : ''}${formatCost(usd)}`, ...(estimated ? { estimated } : {}) });
  const parts = [row('chat', 'The chat’s own calls', cost.chat)];
  if (cost.subagents > 0) { parts.push(row('subagents', 'Subagents', cost.subagents)); }
  if (cost.summaries > 0) { parts.push(row('summaries', 'Summaries of older messages', cost.summaries)); }
  if (cost.background > 0) { parts.push(row('background', 'Background work', cost.background)); }
  const turns = [
    ...(cost.thisTurn === undefined ? [] : [row('thisTurn', 'This turn', cost.thisTurn)]),
    ...(cost.lastTurn === undefined ? [] : [row('lastTurn', 'Last turn', cost.lastTurn)]),
  ];
  const named = cost.byTool.filter((tool) => tool.cost > 0).slice(0, BREAKDOWN_TOOLS);
  const others = cost.byTool.filter((tool) => tool.cost > 0).slice(BREAKDOWN_TOOLS);
  const tools = named.map((tool) => row(`fn:${tool.fn}`, tool.fn, tool.cost, tool.estimated));
  if (others.length > 0) { tools.push(row('other-fns', `${String(others.length)} other fns`, others.reduce((sum, tool) => sum + tool.cost, 0), others.some((tool) => tool.estimated))); }
  const rest: readonly [string, string, number][] = [
    ['system', 'System prompt', cost.rest.system], ['history', 'Conversation', cost.rest.history], ['reasoning', 'Reasoning', cost.rest.reasoning], ['text', 'Answer text', cost.rest.text],
    ['unsplit', 'Not split by part (summaries, the hub’s own work)', cost.rest.unsplit],
  ];
  for (const [key, label, usd] of rest) { if (usd > 0) { tools.push(row(key, label, usd)); } }
  return { parts, turns, tools };
}

/** How a suggestion reached the turn: added by itself, only offered, or loaded by the agent. */
export type SuggestionState = 'auto' | 'offered' | 'loaded';

/** A fn or context the hub suggested for a message. */
export interface SuggestionItem {
  readonly name: QualifiedName;
  readonly label: string;
  readonly system: string;
  readonly why: string;
  readonly state: SuggestionState;
  /** How well it matched the message (higher is better); absent for what was added without a match. */
  readonly score: number | undefined;
}

/** A fn or context the hub looked at for a message and left out, with why. */
export interface SkippedItem {
  readonly name: QualifiedName;
  readonly label: string;
  readonly system: string;
  readonly reason: SkipReason;
  /** The decision model's words, or `''`. */
  readonly note: string;
  readonly score: number | undefined;
}

/**
 * What the index suggested for a message (its `extra` and `hook` parts plus the hub's suggestion record) and what it
 * left out (from the record). `by` and `threshold` say who chose, when the hub recorded it.
 */
export interface MessageSuggestions {
  readonly context: readonly SuggestionItem[];
  readonly fns: readonly SuggestionItem[];
  readonly skippedContext?: readonly SkippedItem[];
  readonly skippedFns?: readonly SkippedItem[];
  readonly by?: SuggestionDecider;
  readonly threshold?: number;
}

/** Who chose a message's suggestions, as people read it. */
export const SUGGESTION_DECIDER_LABELS = {
  score: 'Chosen by score', decision: 'Chosen by the decision model', graph: 'Chosen by the context graph',
} as const satisfies Record<SuggestionDecider, string>;

/** A skip reason with the decision model's note when it gave one: "The decision model declined it: off topic". */
export function skipText(skipped: Pick<SkippedItem, 'reason' | 'note'>): string {
  return skipped.note === '' ? SKIP_REASON_LABELS[skipped.reason] : `${SKIP_REASON_LABELS[skipped.reason]}: ${skipped.note}`;
}

const item = (name: QualifiedName, why: string | undefined, state: SuggestionState, label: string, score?: number): SuggestionItem =>
  ({ name, label, system: systemOf(name), why: why ?? '', state, score });

/** Best match first; items without a score after the scored ones, in the order they came. */
function byScore<T extends { readonly score: number | undefined }>(items: Iterable<T>): T[] {
  return [...items].sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
}

/** A match score (the index's relevance, 0 to 1: 1 is the top of every list it searched) as people read it: `0.873` → "87%". */
export function scoreText(score: number): string {
  return `${Math.round(Math.min(1, Math.max(0, score)) * 100)}%`;
}

/** The suggestions of a message; marked loaded when the session's agent has them now. */
export function messageSuggestions(message: Pick<ChatMessage, 'parts' | 'suggestions'>, session: Pick<Session, 'tools' | 'context'> | undefined): MessageSuggestions {
  const context = new Map<QualifiedName, SuggestionItem>();
  const fns = new Map<QualifiedName, SuggestionItem>();
  const loadedFns = new Set(session?.tools ?? []);
  const loadedContext = new Set(session?.context ?? []);
  for (const part of message.parts) {
    // what the suggestions chooser loaded for the turn shows as added
    if (part.type === 'loaded-for-you') {
      for (const c of part.context) { context.set(c.context, item(c.context, c.why, 'auto', c.title ?? humanize(localName(c.context)))); }
      for (const f of part.fns) { fns.set(f.fn, item(f.fn, f.why, 'auto', f.label)); }
      continue;
    }
    if (part.type !== 'extra' && part.type !== 'hook') { continue; }
    for (const block of part.blocks) {
      if (block.type === 'suggest-context') {
        for (const s of block.items) { context.set(s.context, item(s.context, s.why, loadedContext.has(s.context) ? 'loaded' : 'offered', humanize(localName(s.context)), s.score)); }
      } else if (block.type === 'suggest-fns') {
        for (const s of block.items) { fns.set(s.fn, item(s.fn, s.why, loadedFns.has(s.fn) ? 'loaded' : 'offered', fnLabel(s.fn), s.score)); }
      } else if (block.type === 'load') {
        for (const name of block.context ?? []) { context.set(name, item(name, undefined, 'auto', humanize(localName(name)))); }
        for (const name of block.fns ?? []) { fns.set(name, item(name, undefined, 'auto', fnLabel(name))); }
      }
    }
  }
  const record = message.suggestions;
  if (record === undefined) { return { context: byScore(context.values()), fns: byScore(fns.values()) }; }
  const skippedContext: SkippedItem[] = [];
  const skippedFns: SkippedItem[] = [];
  for (const outcome of record.items) {
    const label = outcome.kind === 'fn' ? fnLabel(outcome.name) : humanize(localName(outcome.name));
    if (!outcome.used) {
      (outcome.kind === 'fn' ? skippedFns : skippedContext).push({ name: outcome.name, label, system: systemOf(outcome.name), reason: outcome.reason, note: outcome.note ?? '', score: outcome.score });
      continue;
    }
    const into = outcome.kind === 'fn' ? fns : context;
    const known = into.get(outcome.name);
    const loaded = (outcome.kind === 'fn' ? loadedFns : loadedContext).has(outcome.name);
    into.set(outcome.name, known === undefined
      ? item(outcome.name, outcome.note, loaded ? 'loaded' : 'offered', label, outcome.score)
      : { ...known, why: known.why === '' ? outcome.note ?? '' : known.why, score: known.score ?? outcome.score });
  }
  return {
    context: byScore(context.values()), fns: byScore(fns.values()), skippedContext: byScore(skippedContext), skippedFns: byScore(skippedFns), by: record.by,
    ...(record.threshold === undefined ? {} : { threshold: record.threshold }),
  };
}

/** The words for a suggestion's state. */
export const SUGGESTION_STATE = { auto: 'Added', offered: 'Offered', loaded: 'Loaded' } as const satisfies Record<SuggestionState, string>;

/** A chat's model as a picker's value: `default` for the one its agent's fn chooses, else `model:<id>`. */
export type ModelPick = 'default' | `model:${string}`;

/** The picker value of a chat's model choice. A category or automatic choice shows as the agent's (it isn't one id). */
export function modelPick(choice: ModelChoice | undefined): ModelPick {
  return choice !== undefined && 'model' in choice ? `model:${choice.model}` : 'default';
}

/** The model choice a picker value stands for: `null` goes back to the agent's own. */
export function modelChoiceOf(pick: ModelPick): ModelChoice | null {
  return pick === 'default' ? null : { model: pick.slice('model:'.length) };
}

/** What a chat answers with, in words: the model's name, a category, or the agent's own choice. */
export function modelLabel(choice: ModelChoice | undefined, models: ChatCapabilities['models']): string {
  if (choice === undefined) { return 'Agent’s model'; }
  if ('model' in choice) { return models.find((m) => m.id === choice.model)?.name ?? choice.model; }
  if ('category' in choice) { return `${humanize(choice.category)} models`; }
  return 'Automatic';
}

/** The agents a chat can switch to, as picker options: each agent's name and what it does, the current one first. */
export function agentOptions(agents: ChatCapabilities['agents'], current: QualifiedName | undefined): Array<{ fn: QualifiedName; name: string; description: string }> {
  const listed = agents.some((a) => a.fn === current) || current === undefined ? agents : [{ fn: current, description: '' }, ...agents];
  return [...listed].sort((a, b) => Number(b.fn === current) - Number(a.fn === current)).map((a) => ({ fn: a.fn, name: agentName(a.fn), description: a.description }));
}
