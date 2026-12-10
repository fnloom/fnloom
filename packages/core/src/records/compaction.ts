/**
 * Chat compaction: when a chat's prompt grows near its model's window, the chat's own
 * model writes a summary of the conversation so far, and from then on the model reads that summary, as the first user
 * message, in place of the messages it covers. Nothing is deleted: the full transcript stays (`Session.transcript`),
 * the chat still shows every message, and the compaction can be undone.
 *
 * Settings resolve chat › person › admin › hub default: the share of the window that triggers it (`threshold`), the
 * summary's size, how long a chat's prompt cache counts as warm after its last model call (`oldChatMinutes`), and
 * whether the Compaction role's model always writes the summary (`alwaysCompactionModel`).
 *
 * Which model writes it, and how, is picked by estimated cost (`CompactionOption`): the chat's own model sent the chat's
 * own request with its fns declared but not callable, so its prompt cache is read (`cached`, only while that cache is
 * likely warm); the chat's own model with no fns (`plain`); or the Compaction role's model with no fns (`role`).
 */
import { z } from 'zod';
import type { LlmMessage } from '../llm.ts';
import { ActorId, CompactionId, MessageId, ModelCallId, QualifiedName, RunId, SessionId, Timestamp, TurnId, Usd } from '../primitives.ts';

/** What started a compaction: the person (Compact now), the next message over the threshold, a step of a turn over it, or a model switch. */
export const COMPACTION_TRIGGERS = ['manual', 'threshold', 'mid-turn', 'model-switch'] as const;
export const CompactionTrigger = z.enum(COMPACTION_TRIGGERS);
export type CompactionTrigger = z.infer<typeof CompactionTrigger>;

/**
 * Why a compaction used the model it did: the cheapest by estimate (`cheapest`), the Compaction role's because a
 * setting says always (`always`), the chat's own when nothing could be priced and its cache is warm or no role is set
 * (`chat-model`), the role's when the chat's cache is likely cold and nothing could be priced (`old-chat`), or the
 * role's because the chat's model can't be told (`role`).
 */
export const CompactionModelWhy = z.enum(['cheapest', 'always', 'chat-model', 'old-chat', 'role']);
export type CompactionModelWhy = z.infer<typeof CompactionModelWhy>;

/** The fewest and most tokens a summary may be asked to be. */
export const MIN_COMPACTION_TOKENS = 256;
export const MAX_COMPACTION_TOKENS = 200_000;

/** A summary's size: a number of tokens, or a share of the model's window (held between the hub's least and most). */
export const CompactionSize = z.union([
  z.object({ tokens: z.number().int().min(MIN_COMPACTION_TOKENS).max(MAX_COMPACTION_TOKENS) }),
  z.object({ share: z.number().min(0.01).max(0.5) }),
]);
export type CompactionSize = z.infer<typeof CompactionSize>;

/**
 * Compaction settings at one level (a chat, a person, the hub): each field left out goes to the next level.
 * `threshold`: the percent of the model's window the last prompt must reach (also checked between a turn's steps).
 * `oldChatMinutes`: how long after a chat's last model call its prompt cache counts as warm (0: never).
 * `alwaysCompactionModel`: the Compaction role's model writes every summary, whatever the estimates say.
 */
export const CompactionSettings = z.object({
  threshold: z.number().int().min(10).max(100).optional(),
  size: CompactionSize.optional(),
  oldChatMinutes: z.number().int().min(0).max(10_080).optional(),
  alwaysCompactionModel: z.boolean().optional(),
});
export type CompactionSettings = z.infer<typeof CompactionSettings>;

/** Where a resolved setting came from. */
export const CompactionSettingFrom = z.enum(['chat', 'person', 'admin', 'default']);
export type CompactionSettingFrom = z.infer<typeof CompactionSettingFrom>;

/** The settings a chat compacts by, each with where it came from. */
export const ResolvedCompaction = z.object({
  threshold: z.number().int().min(10).max(100),
  size: CompactionSize,
  oldChatMinutes: z.number().int().min(0),
  alwaysCompactionModel: z.boolean(),
  /** The least and most a `share` size is held to, in tokens. */
  minTokens: z.number().int().min(1),
  maxTokens: z.number().int().min(1),
  from: z.object({ threshold: CompactionSettingFrom, size: CompactionSettingFrom, oldChatMinutes: CompactionSettingFrom, alwaysCompactionModel: CompactionSettingFrom }),
});
export type ResolvedCompaction = z.infer<typeof ResolvedCompaction>;

/** The hub option the admin's compaction defaults are kept under, and the actor setting a person's are. */
export const COMPACTION_OPTION = 'compaction';
export const COMPACTION_SETTING = QualifiedName.parse('hub/compaction');

/** The tag the summary is wrapped in, as the model reads it. */
export const COMPACTION_TAG = 'compaction';

/** The purpose a compaction's model call is recorded and budgeted under. */
export const COMPACTION_PURPOSE = 'compaction';

/** The fns a compacted chat offers its model to find what the summary left out. */
export const CHAT_SEARCH_FN = QualifiedName.parse('hub/chat_search');
export const CHAT_READ_FN = QualifiedName.parse('hub/chat_read');

/**
 * The first user message of a compacted chat as the model reads it: a line saying earlier messages were compacted and
 * how to search them, then the summary in `<compaction>`.
 */
export function compactionMessage(summary: string): string {
  return [
    `<${COMPACTION_TAG}>`,
    'The earlier part of this conversation was compacted into the summary below, so it fits your window. The full messages are kept: search them with hub/chat_search and read around a hit with hub/chat_read when you need an exact word, value or detail the summary leaves out.',
    '',
    summary.trim(),
    `</${COMPACTION_TAG}>`,
  ].join('\n');
}

/** Whether a message's text is a compaction message (`compactionMessage`). */
export function isCompactionText(text: string): boolean {
  return text.trimStart().startsWith(`<${COMPACTION_TAG}>`);
}

/**
 * Where a compacted chat's working transcript starts: the compaction in force, the transcript messages it stands for
 * (`[0, upTo)` of `Session.transcript`), and its message as the model reads it.
 */
export const SessionCompacted = z.object({ compaction: CompactionId, upTo: z.number().int().min(0), text: z.string() });
export type SessionCompacted = z.infer<typeof SessionCompacted>;

/** A chat's working transcript: the compaction's message in place of the messages it stands for, then the rest. */
export function workingTranscript(session: { readonly transcript: readonly LlmMessage[]; readonly compacted?: SessionCompacted | undefined }): LlmMessage[] {
  const { compacted } = session;
  if (compacted === undefined) return [...session.transcript];
  return [{ role: 'user', content: compacted.text }, ...session.transcript.slice(compacted.upTo)];
}

/**
 * How a compaction's summary was asked for: the chat's own model with the chat's own request, its fns declared but not
 * callable, so the provider's prompt cache reads the prefix (`cached`); the chat's own model with no fns, each call
 * written out as text (`plain`); or the Compaction role's model with no fns (`role`).
 */
export const CompactionOption = z.enum(['cached', 'plain', 'role']);
export type CompactionOption = z.infer<typeof CompactionOption>;

/**
 * One way a compaction could be written, with its estimated cost: `input` prompt tokens (of them `cached` read from the
 * prompt cache) and `output` tokens (the summary's size) at the model's prices; no cost when its prices are unknown.
 */
export const CompactionEstimate = z.object({
  option: CompactionOption,
  model: z.string(),
  input: z.number().int().min(0),
  cached: z.number().int().min(0),
  output: z.number().int().min(0),
  cost: Usd.optional(),
});
export type CompactionEstimate = z.infer<typeof CompactionEstimate>;

/** A compaction's state: being written, written (in force unless undone), or failed (the chat fell back). */
export const CompactionStatus = z.enum(['running', 'done', 'failed']);
export type CompactionStatus = z.infer<typeof CompactionStatus>;

/** One compaction of a chat, kept whether it worked or not, so the chat draws its line and can undo it. */
export const Compaction = z.object({
  id: CompactionId,
  session: SessionId,
  status: CompactionStatus,
  trigger: CompactionTrigger,
  /** Who it was for: the person who asked, or whose message (or turn) went over the threshold. */
  by: ActorId,
  /** The transcript messages it stands for: `[0, upTo)` of the full transcript. */
  upTo: z.number().int().min(0),
  /** The compaction in force before, whose summary this one folds in. */
  previous: CompactionId.optional(),
  /** The chat message the line is drawn before (the first one the summary doesn't cover); after the last when absent. */
  before: MessageId.optional(),
  /** The turn and run it ran in (a send over the threshold, or a step of a turn). */
  turn: TurnId.optional(),
  run: RunId.optional(),
  /** The summary, as the model wrote it (empty while running or when it failed). */
  summary: z.string(),
  /** The size asked for, and the reply cap it was sent with (the size and a quarter, held to the model's most). */
  target: z.number().int().min(1),
  maxOutput: z.number().int().min(1),
  /** The model it went to, and why that one. */
  model: z.string(),
  provider: z.string().optional(),
  why: CompactionModelWhy,
  /** Why, in words ("Compacted with gpt-x: cheapest (est. $0.012 vs $0.041)"). */
  whyText: z.string(),
  /** How it was asked for, and the ways it could have been with their estimated costs (absent on older records). */
  option: CompactionOption.optional(),
  estimates: z.array(CompactionEstimate).optional(),
  /** The prompt's size before (the last call's, as the provider reported it) and after, as estimated. */
  tokensBefore: z.number().int().min(0),
  tokensAfter: z.number().int().min(0).optional(),
  /** The model's window when it ran. */
  window: z.number().int().min(0),
  /** What the call read from the prompt cache, as the provider reported it. */
  cached: z.number().int().min(0).optional(),
  cost: Usd,
  modelCall: ModelCallId.optional(),
  /** The reply stopped at its cap: the summary is kept, marked cut short. */
  cutShort: z.boolean(),
  /** Why it failed, and that the chat fell back to fitting its history without a model. */
  error: z.string().optional(),
  undone: z.boolean(),
  undoneBy: ActorId.optional(),
  undoneAt: Timestamp.optional(),
  createdAt: Timestamp,
  endedAt: Timestamp.optional(),
});
export type Compaction = z.infer<typeof Compaction>;

/** What switching a chat to another model would take: whether it must be compacted first, and what that would cost. */
export const CompactionCheck = z.object({
  /** It must be compacted first: its prompt is over the threshold of the new model's window. */
  needed: z.boolean(),
  /** The chat's prompt now, in tokens (the last call's, as reported, or the estimate after a compaction). */
  tokens: z.number().int().min(0),
  /** The new model's window and the threshold of it the chat must stay under. */
  window: z.number().int().min(0),
  threshold: z.number().int().min(0),
  /** The model the compaction would go to (the one being switched from, which can hold the chat), and the estimated cost. */
  model: z.string().optional(),
  estimatedCost: Usd.optional(),
  /** The summary's size it would ask for. */
  target: z.number().int().min(0).optional(),
});
export type CompactionCheck = z.infer<typeof CompactionCheck>;

/** A chat's compactions and its settings, for its thread lines and its settings panel. */
export const CompactionsView = z.object({
  compactions: z.array(Compaction),
  settings: ResolvedCompaction,
  /** The chat's own settings (each field it doesn't set comes from the person, the admin or the hub). */
  own: CompactionSettings,
  /** The chat's prompt now, in tokens, and the window of its model, for "Compact now". */
  tokens: z.number().int().min(0),
  window: z.number().int().min(0),
});
export type CompactionsView = z.infer<typeof CompactionsView>;
