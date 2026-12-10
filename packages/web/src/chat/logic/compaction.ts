/**
 * Chat compaction as the chat shows it (`core/records/compaction.ts`): the line a compaction draws in the thread, the
 * one in force, where each line sits among the messages, what each setting resolves to in words, and the settings
 * forms' fields read and written back. Pure, so it is tested alone.
 */
import type {
  ChatMessage, Compaction, CompactionCheck, CompactionEstimate, CompactionSettingFrom, CompactionSettings, CompactionSize, CompactionTrigger, MessageId, ResolvedCompaction,
} from '@fnloom/core';
import { formatCost, formatTokens } from './format.ts';

/** What started a compaction, in words, as the line says it after "Compacted …". */
export const TRIGGER_WORDS = {
  manual: 'Compact now',
  threshold: 'the next message went over the threshold',
  'mid-turn': 'during a turn',
  'model-switch': 'before switching model',
} as const satisfies Record<CompactionTrigger, string>;

/** Where a setting came from, in words. */
export const FROM_WORDS = {
  chat: 'this chat',
  person: 'your settings',
  admin: 'the hub’s settings',
  default: 'the hub’s default',
} as const satisfies Record<CompactionSettingFrom, string>;

/** The compaction in force: the latest one written and not undone (the hub puts the one before back on undo). */
export function inForce(compactions: readonly Compaction[]): Compaction | undefined {
  return [...compactions].reverse().find((c) => c.status === 'done' && !c.undone);
}

/** How a compaction line reads, and its tone. */
export interface CompactionLine {
  readonly text: string;
  readonly tone: 'running' | 'done' | 'failed' | 'undone';
}

/** A compaction's line in the thread: "Compacted 142k → 6k tokens · Compact now · gpt-4.1", "Compacting…", or why it failed. */
export function compactionLine(c: Compaction): CompactionLine {
  if (c.status === 'running') { return { text: 'Compacting…', tone: 'running' }; }
  if (c.status === 'failed') { return { text: `Couldn’t compact: ${c.error ?? 'the model call failed'}. The chat carried on with its history as it was.`, tone: 'failed' }; }
  const sizes = `Compacted ${formatTokens(c.tokensBefore)} → ${formatTokens(c.tokensAfter ?? 0)} tokens`;
  const parts = [sizes, TRIGGER_WORDS[c.trigger], c.model, ...(c.cutShort ? ['cut short'] : []), ...(c.undone ? ['Undone'] : [])];
  return { text: parts.join(' · '), tone: c.undone ? 'undone' : 'done' };
}

/** How each way a compaction could be written reads in its estimates. */
const OPTION_WORDS = {
  cached: 'own model, cache warm',
  plain: 'own model, no fns',
  role: 'compaction model',
} as const satisfies Record<CompactionEstimate['option'], string>;

/** A compaction's estimates in words: "own model, cache warm (gpt-x): $0.0012 · compaction model (mini): $0.0004". */
export function estimatesText(estimates: readonly CompactionEstimate[]): string {
  return estimates.map((one) => `${OPTION_WORDS[one.option]} (${one.model}): ${one.cost === undefined ? 'no price' : formatCost(one.cost)}`).join(' · ');
}

/** The facts the compaction dialog lists, as label and value. */
export function compactionFacts(c: Compaction): ReadonlyArray<{ readonly label: string; readonly value: string }> {
  return [
    { label: 'When', value: TRIGGER_WORDS[c.trigger] === 'Compact now' ? 'Compact now' : `When ${TRIGGER_WORDS[c.trigger]}` },
    { label: 'Prompt', value: `${formatTokens(c.tokensBefore)} → ${c.tokensAfter === undefined ? '…' : formatTokens(c.tokensAfter)} tokens of ${formatTokens(c.window)}` },
    { label: 'Summary', value: `asked for ${formatTokens(c.target)} tokens, capped at ${formatTokens(c.maxOutput)}${c.cutShort ? ' (cut short at the cap)' : ''}` },
    { label: 'Model', value: c.model },
    { label: 'Why', value: c.whyText },
    ...(c.estimates === undefined || c.estimates.length === 0 ? [] : [{ label: 'Estimates', value: estimatesText(c.estimates) }]),
    { label: 'Cost', value: `${formatCost(c.cost)}${c.cached === undefined ? '' : ` · ${formatTokens(c.cached)} read from the cache`}` },
  ];
}

/**
 * Where each compaction's line goes: before the message it names (`before`), or, when that message isn't in the list,
 * before the first message made after it; lines after every message go last. By the message they precede (`undefined`:
 * at the end), each list in time order.
 */
export function placeCompactions(compactions: readonly Compaction[], messages: readonly Pick<ChatMessage, 'id' | 'createdAt'>[]): ReadonlyMap<MessageId | undefined, readonly Compaction[]> {
  const ids = new Set(messages.map((m) => m.id));
  const placed = new Map<MessageId | undefined, Compaction[]>();
  for (const c of [...compactions].sort((a, b) => a.createdAt - b.createdAt)) {
    const anchor = c.before !== undefined && ids.has(c.before) ? c.before : messages.find((m) => m.createdAt > c.createdAt)?.id;
    placed.set(anchor, [...(placed.get(anchor) ?? []), c]);
  }
  return placed;
}

/** The chat's size against its model's window: "62k of 128k tokens". */
export function sizeText(tokens: number, window: number): string {
  return window > 0 ? `${formatTokens(tokens)} of ${formatTokens(window)} tokens` : `${formatTokens(tokens)} tokens`;
}

/** A summary size in words: "10% of the window" or "6k tokens". */
export function sizeWords(size: CompactionSize): string {
  return 'tokens' in size ? `${formatTokens(size.tokens)} tokens` : `${Math.round(size.share * 100)}% of the window`;
}

/** What each setting resolves to, in words, with where it came from. */
export function resolvedWords(resolved: ResolvedCompaction): { readonly threshold: string; readonly size: string; readonly oldChat: string; readonly always: string } {
  const size = 'share' in resolved.size ? `${sizeWords(resolved.size)}, between ${formatTokens(resolved.minTokens)} and ${formatTokens(resolved.maxTokens)} tokens` : sizeWords(resolved.size);
  return {
    threshold: `${resolved.threshold}% of the window, from ${FROM_WORDS[resolved.from.threshold]}`,
    size: `${size}, from ${FROM_WORDS[resolved.from.size]}`,
    oldChat: `${resolved.oldChatMinutes} minutes, from ${FROM_WORDS[resolved.from.oldChatMinutes]}`,
    always: `${resolved.alwaysCompactionModel ? 'On' : 'Off'}, from ${FROM_WORDS[resolved.from.alwaysCompactionModel]}`,
  };
}

/** A settings form's fields as typed: blank leaves a field to the next level. */
export interface SettingsDraft {
  readonly threshold: string;
  readonly sizeKind: 'share' | 'tokens';
  /** A percent of the window for `share`, a number of tokens for `tokens`. */
  readonly size: string;
  readonly oldChatMinutes: string;
  /** "Always use compaction model for compaction": left to the next level (''), on or off. */
  readonly always: '' | 'on' | 'off';
}

/** The form's fields for settings at one level. */
export function settingsDraft(settings: CompactionSettings | undefined): SettingsDraft {
  const size = settings?.size;
  return {
    threshold: settings?.threshold === undefined ? '' : String(settings.threshold),
    sizeKind: size !== undefined && 'tokens' in size ? 'tokens' : 'share',
    size: size === undefined ? '' : 'tokens' in size ? String(size.tokens) : String(Math.round(size.share * 100)),
    oldChatMinutes: settings?.oldChatMinutes === undefined ? '' : String(settings.oldChatMinutes),
    always: settings?.alwaysCompactionModel === undefined ? '' : settings.alwaysCompactionModel ? 'on' : 'off',
  };
}

/** The settings a form's fields make, or a sentence saying what is wrong. */
export function settingsOf(draft: SettingsDraft): { readonly ok: true; readonly value: CompactionSettings } | { readonly ok: false; readonly problem: string } {
  const number = (text: string): number | undefined => (text.trim() === '' ? undefined : Number(text.trim()));
  const threshold = number(draft.threshold);
  if (threshold !== undefined && (!Number.isInteger(threshold) || threshold < 10 || threshold > 100)) { return { ok: false, problem: 'The threshold is a whole percent from 10 to 100.' }; }
  const size = number(draft.size);
  if (size !== undefined && draft.sizeKind === 'share' && (!Number.isFinite(size) || size < 1 || size > 50)) { return { ok: false, problem: 'The size is a percent of the window from 1 to 50.' }; }
  if (size !== undefined && draft.sizeKind === 'tokens' && (!Number.isInteger(size) || size < 256 || size > 200_000)) { return { ok: false, problem: 'The size is a whole number of tokens from 256 to 200,000.' }; }
  const old = number(draft.oldChatMinutes);
  if (old !== undefined && (!Number.isInteger(old) || old < 0 || old > 10_080)) { return { ok: false, problem: 'The prompt cache lasts a whole number of minutes from 0 to 10,080 (a week).' }; }
  return {
    ok: true,
    value: {
      ...(threshold === undefined ? {} : { threshold }),
      ...(size === undefined ? {} : { size: draft.sizeKind === 'tokens' ? { tokens: size } : { share: size / 100 } }),
      ...(old === undefined ? {} : { oldChatMinutes: old }),
      ...(draft.always === '' ? {} : { alwaysCompactionModel: draft.always === 'on' }),
    },
  };
}

/** What the model-switch dialog says: the chat's size, the new window and threshold, the cost, and who compacts. */
export function switchText(check: CompactionCheck, from: string, to: string): string {
  const cost = check.estimatedCost === undefined ? '' : ` It costs about ${formatCost(check.estimatedCost)}.`;
  return `This chat is about ${formatTokens(check.tokens)} tokens, over the ${formatTokens(check.threshold)} it may be with ${to} (its window is ${formatTokens(check.window)}). `
    + `${from} will compact it into a summary of about ${formatTokens(check.target ?? 0)} tokens first, then the chat switches.${cost} The earlier messages stay in the chat and can be searched.`;
}
