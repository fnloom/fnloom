/**
 * A chat's reasoning controls (`Session.reasoning`, chat settings › Model & reasoning): how hard the model thinks
 * before it answers (`effort`), and whether its reasoning from earlier turns is sent back to it (`keep`). Both go to
 * aeye as the request's `reason` (`reasonRequest`): aeye maps them to each provider's own knobs (OpenAI's
 * `reasoning_effort`, Anthropic's thinking budget, OpenRouter's `reasoning`) and leaves out what a model doesn't take,
 * so a setting a model can't use changes nothing. Whether reasoning shows in the chat is not here: that is the
 * person's Detail level (`chat-settings.ts`).
 */
import { z } from 'zod';

/** How hard the model reasons: `off` asks for none (where the model can skip it), then low, medium, high. */
export const REASONING_EFFORTS = ['off', 'low', 'medium', 'high'] as const;
export const ReasoningEffortChoice = z.enum(REASONING_EFFORTS);
export type ReasoningEffortChoice = z.infer<typeof ReasoningEffortChoice>;

/**
 * Whether the model's reasoning from earlier turns is sent back to it: `auto` (the provider's default), `keep` (every
 * turn's), `drop` (only the current turn's). Only some providers take it (OpenAI's Responses models); elsewhere it
 * changes nothing.
 */
export const REASONING_KEEPS = ['auto', 'keep', 'drop'] as const;
export const ReasoningKeep = z.enum(REASONING_KEEPS);
export type ReasoningKeep = z.infer<typeof ReasoningKeep>;

/** A chat's reasoning controls; each left out is the model's own default. */
export const ChatReasoning = z.object({ effort: ReasoningEffortChoice.optional(), keep: ReasoningKeep.optional() });
export type ChatReasoning = z.infer<typeof ChatReasoning>;

/** The words each effort shows as. */
export const REASONING_EFFORT_WORDS = {
  off: { label: 'Off', about: 'No reasoning where the model can skip it: fastest and cheapest.' },
  low: { label: 'Low', about: 'A little thinking before it answers.' },
  medium: { label: 'Medium', about: 'The usual amount of thinking.' },
  high: { label: 'High', about: 'Thinks longest: slower and costs more, for hard questions.' },
} as const satisfies Record<ReasoningEffortChoice, { label: string; about: string }>;

/** The words each keep choice shows as. */
export const REASONING_KEEP_WORDS = {
  auto: { label: 'Model default', about: 'As the model’s provider does it.' },
  keep: { label: 'Keep', about: 'Earlier turns’ reasoning goes back to the model, so it remembers how it got there.' },
  drop: { label: 'This turn only', about: 'Only the current turn’s reasoning goes back: smaller prompts.' },
} as const satisfies Record<ReasoningKeep, { label: string; about: string }>;

/** aeye's `Reason` as the hub sends it: the effort in aeye's words, and its reasoning context. */
export interface ReasonRequest {
  readonly effort?: 'none' | 'low' | 'medium' | 'high';
  readonly context?: 'all_turns' | 'current_turn';
}

/** A chat's reasoning controls as the request's `reason`; undefined when it sets none (the model's own default). */
export function reasonRequest(reasoning: ChatReasoning | undefined): ReasonRequest | undefined {
  if (reasoning === undefined) return undefined;
  const effort = reasoning.effort === undefined ? undefined : reasoning.effort === 'off' ? 'none' as const : reasoning.effort;
  const context = reasoning.keep === 'keep' ? 'all_turns' as const : reasoning.keep === 'drop' ? 'current_turn' as const : undefined;
  if (effort === undefined && context === undefined) return undefined;
  return { ...(effort === undefined ? {} : { effort }), ...(context === undefined ? {} : { context }) };
}
