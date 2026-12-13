/**
 * Chat modes and contextors as the chat's settings show them: each variant's words, its settings as a gin type (read
 * off core's zod schema, without the `type` it is picked by) for the value editor, its defaults, and a choice read
 * back into the core config. And the context inspector's reading of a `SelectionReport`: how the window was split,
 * and the chosen items ranked by weight. Pure, so it is tested alone.
 */
import {
  BUDGET_POOLS, CHAT_FN_MODES, ChatModeConfig, FN_MODE_LABELS, type ChatFnMode, ContextorConfig, isJsonObject, Json, type ChatModeType, type ContextorType, type Detail, type GinTypeDef, type SelectionReport, type SelectedItem,
} from '@fnloom/core';
import { ginOf, wireType } from '@fnloom/sdk';
import type { z } from 'zod';
import type { IconName } from '../../ui/index.ts';

/** One variant as the settings show it. */
export interface VariantChoice<T extends string> {
  readonly type: T;
  readonly label: string;
  readonly about: string;
  /** The variant's settings without `type`, for the value editor; absent when it has none. */
  readonly settings: GinTypeDef | undefined;
}

/** What each chat mode is, in plain words. */
const MODE_WORDS = {
  tools: { label: 'Strict tools', about: 'Every fn the agent may use is a native tool. Exact, but costs more tokens.' },
  static: { label: 'Static toolset', about: 'Five fixed tools; fns show as cards and the agent runs any with run(). Cheaper, looser.' },
} as const satisfies Record<ChatModeType, { label: string; about: string }>;

/**
 * How far a chat lets its agent go with fns, in plain words, mildest first (`Session.fnMode`). Read only, Up to write
 * and Up to delete are ceilings: they limit what the agent may run and approve nothing, so a call still asks when the
 * rules say so. Auto has a model decide; Full access lets every call go ahead.
 */
export const FN_MODE_WORDS = {
  none: { ...FN_MODE_LABELS.none, about: 'The agent only talks: it runs no fns.' },
  read: { ...FN_MODE_LABELS.read, about: 'A limit, not an approval: the agent may run only fns that read.' },
  write: { ...FN_MODE_LABELS.write, about: 'A limit, not an approval: fns that add or change things, never delete. Each still asks you when your rules say so.' },
  delete: { ...FN_MODE_LABELS.delete, about: 'A limit, not an approval: any fn, deleting included. Each still asks you when your rules say so.' },
  auto: { ...FN_MODE_LABELS.auto, about: 'Reads go ahead; a model checks each call that writes or deletes and asks you only when it isn\'t plainly what you asked. With sensitive files it asks you when a secret could be shown, not when one is only used.' },
  full: { ...FN_MODE_LABELS.full, about: 'Every call goes ahead without asking, sensitive files included. Only an admin\'s rules and fns that always ask (installs) still stop it.' },
} as const satisfies Record<ChatFnMode, { label: string; short: string; about: string }>;

/**
 * How each fn mode looks on the composer's button and in its menu: its own icon, so the mode reads even where the row
 * has room for no words, and a tone for the risky ones (Up to delete warns, Full access is red).
 */
export const FN_MODE_LOOKS = {
  none: { icon: 'chat' },
  read: { icon: 'eye' },
  write: { icon: 'edit' },
  delete: { icon: 'trash', tone: 'warn' },
  auto: { icon: 'shield' },
  full: { icon: 'unlock', tone: 'danger' },
} as const satisfies Record<ChatFnMode, { icon: IconName; tone?: 'warn' | 'danger' }>;

/** A fn mode's tone on the composer's button: none for the safer modes. */
export function fnModeTone(mode: ChatFnMode): 'warn' | 'danger' | undefined {
  const look: { readonly icon: IconName; readonly tone?: 'warn' | 'danger' } = FN_MODE_LOOKS[mode];
  return look.tone;
}

/** The short word after each mode in the picker: the ceilings only limit, the others decide for you. */
export const FN_MODE_HINTS: Partial<Record<ChatFnMode, string>> = { read: 'limit', write: 'limit', delete: 'limit', auto: 'a model asks', full: 'never asks' };

/** A chat's fn mode, where none is set: as far as the policies allow. */
export const DEFAULT_FN_MODE: ChatFnMode = 'delete';

/** The fn modes a chat can pick, mildest first. */
export const FN_MODE_CHOICES: readonly ChatFnMode[] = CHAT_FN_MODES;

/** What each contextor is, in plain words. */
const CONTEXTOR_WORDS = {
  plain: { label: 'Whole conversation', about: 'Sends the whole conversation, trimmed oldest first only when it would not fit.' },
  suggest: { label: 'Suggestions', about: 'Adds suggested fns and context to each message, and can put the best context in the prompt.' },
  graph: { label: 'Context graph', about: 'A fresh prompt each message: the relevant history and the likely context and fns, chosen by weight to fit the model.' },
} as const satisfies Record<ContextorType, { label: string; about: string }>;

/** The settings of a variant, without its `type`, as a gin type (or none when `type` is all it has). */
function settingsOf(option: z.ZodObject): GinTypeDef | undefined {
  const rest = option.omit({ type: true });
  return Object.keys(rest.shape).length === 0 ? undefined : wireType(ginOf(rest));
}

/** The chat modes, in the order core lists them. */
export const MODE_CHOICES: readonly VariantChoice<ChatModeType>[] = ChatModeConfig.options.map((option) => {
  const type = option.shape.type.value;
  return { type, ...MODE_WORDS[type], settings: settingsOf(option) };
});

/** The contextors, in the order core lists them. */
export const CONTEXTOR_CHOICES: readonly VariantChoice<ContextorType>[] = ContextorConfig.options.map((option) => {
  const type = option.shape.type.value;
  return { type, ...CONTEXTOR_WORDS[type], settings: settingsOf(option) };
});

/** A variant's defaults: the config core makes of its `type` alone. */
export function defaultMode(type: ChatModeType): ChatModeConfig {
  return ChatModeConfig.parse({ type });
}

/** A contextor's defaults: the config core makes of its `type` alone. */
export function defaultContextor(type: ContextorType): ContextorConfig {
  return ContextorConfig.parse({ type });
}

/** A config's settings without its `type`, as the value editor edits them. */
export function settingsValue(config: ChatModeConfig | ContextorConfig): Json {
  const { type: _type, ...rest } = config;
  return Json.parse(rest);
}

/** A mode read back from its type and edited settings; undefined when they don't make a valid mode. */
export function modeFrom(type: ChatModeType, settings: Json): ChatModeConfig | undefined {
  const parsed = ChatModeConfig.safeParse({ ...(isJsonObject(settings) ? settings : {}), type });
  return parsed.success ? parsed.data : undefined;
}

/** A contextor read back from its type and edited settings; undefined when they don't make a valid contextor. */
export function contextorFrom(type: ContextorType, settings: Json): ContextorConfig | undefined {
  const parsed = ContextorConfig.safeParse({ ...(isJsonObject(settings) ? settings : {}), type });
  return parsed.success ? parsed.data : undefined;
}

/** A mode's or contextor's label. */
export const modeLabel = (type: ChatModeType): string => MODE_WORDS[type].label;
export const contextorLabel = (type: ContextorType): string => CONTEXTOR_WORDS[type].label;

// ─── The context inspector ────────────────────────────────────────────────────

/** The parts a prompt's window is split into, in the order the budget bar draws them. */
export const BUDGET_PARTS = ['fixed', ...BUDGET_POOLS, 'margin', 'reasoning', 'output', 'free'] as const;
export type BudgetPart = (typeof BUDGET_PARTS)[number];

/** What each part of the window is, in plain words. */
export const BUDGET_WORDS = {
  fixed: { label: 'Fixed', about: 'Instructions, the mode’s tools and the current message.' },
  history: { label: 'History', about: 'Earlier messages of this chat.' },
  context: { label: 'Context', about: 'Context items the contextor chose.' },
  fns: { label: 'Fns', about: 'Fns shown as tools or cards.' },
  margin: { label: 'Margin', about: 'Kept free in case the estimate is low.' },
  reasoning: { label: 'Reasoning', about: 'Kept for the model to think.' },
  output: { label: 'Reply', about: 'Kept for the answer.' },
  free: { label: 'Unused', about: 'Room nothing needed.' },
} as const satisfies Record<BudgetPart, { label: string; about: string }>;

/** One part of the window, in tokens and as a share of it. */
export interface BudgetSlice {
  readonly part: BudgetPart;
  readonly tokens: number;
  readonly share: number;
  /** For history, context and fns: how much it asked for. */
  readonly asked?: number;
}

/** How a prompt's window was spent, part by part (parts with no tokens left out), adding up to the window. */
export function budgetSlices(budget: SelectionReport['budget']): BudgetSlice[] {
  const { window, output, reasoning, margin, fixed, pools } = budget;
  const used = fixed + pools.history.got + pools.context.got + pools.fns.got;
  const free = Math.max(0, window - output - reasoning - margin - used);
  const tokens: Record<BudgetPart, number> = { fixed, history: pools.history.got, context: pools.context.got, fns: pools.fns.got, margin, reasoning, output, free };
  const total = Math.max(1, window);
  return BUDGET_PARTS.filter((part) => tokens[part] > 0).map((part) => ({
    part, tokens: tokens[part], share: tokens[part] / total,
    ...(part === 'history' || part === 'context' || part === 'fns' ? { asked: pools[part].asked } : {}),
  }));
}

/** The prompt's budget for input: the window less the reply, reasoning and margin. */
export function inputBudget(budget: SelectionReport['budget']): number {
  return Math.max(0, budget.window - budget.output - budget.reasoning - budget.margin);
}

/** How full the input budget the request's estimate came to (0 to 1). */
export function budgetFill(budget: SelectionReport['budget']): number {
  const room = inputBudget(budget);
  return room === 0 ? 1 : Math.min(1, budget.estimate / room);
}

/** Detail levels, most first, for ordering. */
const DETAIL_RANK = { full: 0, signature: 1, listed: 2 } as const satisfies Record<Detail, number>;

/** What each detail level means for an item, in plain words. */
export const DETAIL_WORDS = {
  listed: 'Name only',
  signature: 'Signature',
  full: 'In full',
} as const satisfies Record<Detail, string>;

/** A chosen item as the inspector lists it: its weight as a share of the strongest one's. */
export interface RankedItem extends SelectedItem {
  readonly weight: number;
}

/** Items most detailed and strongest first, each with its activation relative to the strongest. */
export function rankItems(items: readonly SelectedItem[]): RankedItem[] {
  const top = Math.max(0, ...items.map((item) => item.activation));
  return [...items]
    .sort((a, b) => DETAIL_RANK[a.detail] - DETAIL_RANK[b.detail] || b.activation - a.activation || a.name.localeCompare(b.name))
    .map((item) => ({ ...item, weight: top === 0 ? 0 : item.activation / top }));
}
