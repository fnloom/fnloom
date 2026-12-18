/**
 * Suggestions: what the hub offered a user message (fns and context), what it left out and why, and the admin's
 * choice of who picks them: a decision model, an LLM, or no model (the score alone). The record rides on the user message, so the
 * chat shows a compact icon row with counts and, opened, the used and the not-used items with their reasons.
 */
import { SIGN_IN_APPS_OPTION, SignInApps } from './connect-providers.ts';
import { z } from 'zod';
import { LIMITS_OPTION, LimitSettings } from './limits.ts';
import { AutoClassifier, SearchItemKind } from './fn-facts.ts';
import { HUB_NAME_OPTION, HUB_TIME_ZONE_OPTION, HubDisplayName, IanaZone } from './identity.ts';
import { ImageEmbedding } from './image-embeddings.ts';
import { EmbedderChoice, IndexSpace } from './embedders.ts';
import { RoleModel } from './model-calls.ts';
import { HUB_OWNER_OPTION, PROXY_TRUST_OPTION, ProxyTrust, SIGN_IN_LIMITS_OPTION, SIGN_IN_POLICY_OPTION, SignInLimits, SignInPolicy } from './sign-in.ts';
import { OUTSIDE_IMAGES_OPTION, OutsideImages } from './urls.ts';
import { CHAT_SUGGESTIONS_OPTION, ChatSuggestionsSetting } from './chat-suggestions.ts';
import { MODEL_WAIT_OPTION, ModelWaitSetting } from './model-wait.ts';
import { HTTPS_OPTION } from './https.ts';
import { NEW_CONTEXT_STATUS_OPTION, NewContextStatus } from './context-questions.ts';
import { ZDR_OPTION, ZdrSetting } from './zdr.ts';
import { MODELS_FEED_DATA_OPTION, MODELS_FEED_OPTION, MODELS_SYNC_OPTION, ModelsFeedData, ModelsFeedState, ModelsSyncSetting } from './models-sync.ts';
import { WORKER_REMOTES_OPTION, WORKERS_OPTION, WorkerRemotes, WorkersSetting } from './workers.ts';
import { COMPACTION_OPTION, CompactionSettings } from './records/compaction.ts';
import { ACTION_MESSAGES_OPTION, ActionMessagesSettings } from './action-messages.ts';
import { ActorId, ModelCallId, QualifiedName, Timestamp } from './primitives.ts';
import { SPENDING_VISIBILITY_OPTION, SpendingVisibility } from './spending.ts';
import { MODEL_VISIBILITY_OPTION, ModelVisibility } from './model-visibility.ts';
import { REQUEST_WARNING_OPTION, RequestWarning } from './request-warning.ts';
import { RECORDS_QUERY_OPTION, RecordsQuerySettings } from './records-query.ts';
import { NOTIFY_ME_OPTION, NotifyMeSettings } from './notify-me.ts';
import { EVENTS_OPTION, EventsHubSettings } from './events.ts';
import { CHATGPT_HOST_OPTION } from './chatgpt-plan.ts';
import { CHAT_SETTINGS_POLICY_OPTION, ChatSettingsPolicy } from './chat-policy.ts';
import { PLAN_AGENT_OPTION, PlanAgentDef } from './plan-research.ts';

/** Who chose: the score threshold (no model picks), the decision model (or an LLM), or the graph contextor's selection. */
export const SUGGESTION_DECIDERS = ['score', 'decision', 'graph'] as const;
export const SuggestionDecider = z.enum(SUGGESTION_DECIDERS);
export type SuggestionDecider = z.infer<typeof SuggestionDecider>;

/**
 * Why an item was left out. `below-threshold`: its score was under the threshold (or the decision model's floor).
 * `top-n`: more items scored higher than the count allows. `declined`: the decision model chose against it (its words
 * in `note`). `budget`: no room in the prompt's token budget. `rule`: a policy, its audience or an off switch hid it.
 * `failed`: the decision model failed, so the score decided (the item records what the score said).
 */
export const SKIP_REASONS = ['below-threshold', 'top-n', 'declined', 'budget', 'rule', 'failed'] as const;
export const SkipReason = z.enum(SKIP_REASONS);
export type SkipReason = z.infer<typeof SkipReason>;

/** What a skip reason reads as in the chat. */
export const SKIP_REASON_LABELS = {
  'below-threshold': 'Score under the threshold', 'top-n': 'Others scored higher', declined: 'The decision model declined it',
  budget: 'No room in the token budget', rule: 'Hidden by a rule', failed: 'Decision model failed; the score decided',
} as const satisfies Record<SkipReason, string>;

/**
 * What a chooser does with what it picks: `suggest` (cards the model may load: `<suggested_fns>`,
 * `<suggested_ctx>`) or `load` (loaded for the turn, as `hub/fns_load` and `hub/ctx_load` load: the fns join
 * the model's tools from its first step, and context is brought into the user message as its text, with the fns it
 * brings; the message says so in `<loaded_for_you>`). People can choose not only to let a decision model
 * or llm suggest context or fns but to have them added automatically.
 */
export const CHOOSER_ACTIONS = ['suggest', 'load'] as const;
export const ChooserAction = z.enum(CHOOSER_ACTIONS);
export type ChooserAction = z.infer<typeof ChooserAction>;

/** What a setting's chooser does: its `action`, else `suggest` (as every setting stored before 2026-11-22 did). No model, no loading. */
export function actionOf(setting: { readonly by: string; readonly action?: ChooserAction | undefined }): ChooserAction {
  return setting.by === 'none' ? 'suggest' : setting.action ?? 'suggest';
}

/**
 * What became of a pick a chooser with action `load` loaded, or meant to. `loaded`: loaded for the turn. `budget`:
 * its text didn't fit the room the prompt has for it, so it was suggested instead. `blocked`: it can't be loaded now
 * (a fn that can't be used here, a context item with no text of its own yet), so it was suggested instead.
 */
export const LOAD_OUTCOMES = ['loaded', 'budget', 'blocked'] as const;
export const LoadOutcome = z.enum(LOAD_OUTCOMES);
export type LoadOutcome = z.infer<typeof LoadOutcome>;

/** What a load outcome reads as in the chat and the admin's try-out. */
export const LOAD_OUTCOME_LABELS = {
  loaded: 'Loaded for the turn', budget: 'No room to load it, so suggested', blocked: 'Can\'t be loaded now, so suggested',
} as const satisfies Record<LoadOutcome, string>;

/**
 * One candidate fn or context item and what became of it. `note`: the decision model's reason, in its words.
 * `broughtBy`: a fn suggested because a suggested context brings it, at that context's score. `load`: with action
 * `load`, what became of a pick (absent: it was suggested, as the action `suggest` does).
 */
export const SuggestionOutcome = z.discriminatedUnion('used', [
  z.object({ used: z.literal(true), kind: z.enum(['fn', 'context']), name: QualifiedName, score: z.number().optional(), broughtBy: QualifiedName.optional(), note: z.string().optional(), load: LoadOutcome.optional() }),
  z.object({ used: z.literal(false), kind: z.enum(['fn', 'context']), name: QualifiedName, score: z.number().optional(), broughtBy: QualifiedName.optional(), reason: SkipReason, note: z.string().optional() }),
]);
export type SuggestionOutcome = z.infer<typeof SuggestionOutcome>;

/**
 * What the hub suggested for one user message, and what it did not. Absent on messages with no candidates at all. (A
 * record stored before 2026-11-19 named only its first call, `call`, which nothing reads; it is dropped when read.)
 */
export const SuggestionRecord = z.object({
  by: SuggestionDecider,
  /** The score threshold that applied (the decision model's floor when `by` is `decision`). */
  threshold: z.number().optional(),
  /** The model's calls, in order, for the model calls page: more than one when its questions were split across calls. */
  calls: z.array(ModelCallId).min(1).optional(),
  /** `load` when the chooser's action loads what it picks (each used item's `load` says what became of it); absent when it suggests. */
  action: z.literal('load').optional(),
  items: z.array(SuggestionOutcome),
});
export type SuggestionRecord = z.infer<typeof SuggestionRecord>;

/**
 * What a model that picks suggestions reads and may pick: the last `messages` user messages, the candidates scoring at
 * least `floor` (at most `candidates` of them), and at most `cap` picks.
 */
export const SuggestPicking = z.object({
  messages: z.number().int().min(1).max(20).default(3),
  candidates: z.number().int().min(1).max(50).default(20),
  cap: z.number().int().min(0).max(20).default(6),
  /**
   * The least similarity of meaning (cosine, 0 to 1, the same scale as the hub's suggestion threshold, 0.3) a
   * candidate needs to reach the model. Below the threshold, so the model can take a near miss the score alone would
   * drop: measured on 2026-11-22 with EmbeddingGemma, a clearly relevant general fn scores only 0.2 to 0.3 against an
   * ordinary request (`widgets/make_widget` 0.23 for an ordinary keeping-track request), while the median item scores 0.09
   * to 0.19. A test keeps it under the threshold.
   */
  floor: z.number().min(0).max(1).default(0.2),
});
export type SuggestPicking = z.infer<typeof SuggestPicking>;

/** Who picks the suggestions: `none` (no model: the score alone), a decision model, or an LLM. */
export const SUGGESTION_CHOOSERS = ['decision', 'llm', 'none'] as const;
export const SuggestionChooser = z.enum(SUGGESTION_CHOOSERS);
export type SuggestionChooser = z.infer<typeof SuggestionChooser>;

/**
 * The suggestions setting (admins), one choice:
 * - `none`: no model picks (the default): the best candidates by similarity of meaning at or over the hub's
 *   `FNLOOM_SUGGEST_THRESHOLD` are suggested, up to `FNLOOM_SUGGESTIONS`.
 * - `decision`: a decision model (`model`, else the `decide` role's) answers one yes/no question per candidate; those
 *   at or over the decide role's threshold are picked, most likely first. Calls are split by the model's `maxQuestions`.
 * - `llm`: a chat model (`model`) reads the candidates and answers which to pick, as JSON, with reasons.
 * The picks and refusals become the message's `SuggestionRecord`. If the model fails, the score threshold decides.
 *
 * A model chooser's `action` (`ChooserAction`, default `suggest`) says whether its picks are suggested or loaded for
 * the turn. `none` only suggests: similarity alone is too weak a sign to put things in the prompt unasked (a clearly
 * relevant fn scores 0.2 to 0.3, near the median item), and nothing would say why each was loaded. If the model
 * fails, the score's picks are suggested, never loaded.
 */
export const SuggestDecision = z.discriminatedUnion('by', [
  z.object({ by: z.literal('none') }),
  SuggestPicking.extend({ by: z.literal('decision'), model: RoleModel.optional(), action: ChooserAction.optional() }),
  SuggestPicking.extend({ by: z.literal('llm'), model: RoleModel, action: ChooserAction.optional() }),
]);
export type SuggestDecision = z.infer<typeof SuggestDecision>;

/** The setting before any admin chose: no model, the score picks. */
export const SUGGEST_DECISION_DEFAULT: SuggestDecision = { by: 'none' };

/** The setting as it was stored before 2026-11-19: a chat model, on or off. */
const LegacySuggestDecision = SuggestPicking.extend({ enabled: z.boolean(), model: RoleModel.optional() });

/** A legacy setting as today's: on with a model is `llm` (it was always a chat model asked for JSON); otherwise `none`. */
export function upgradeSuggestDecision(legacy: z.infer<typeof LegacySuggestDecision>): SuggestDecision {
  const { enabled, model, ...picking } = legacy;
  return enabled && model !== undefined ? { by: 'llm', model, ...picking } : SUGGEST_DECISION_DEFAULT;
}

/** The stored setting: today's shape, or the legacy one read as today's (rewritten in today's shape when next saved). */
export const StoredSuggestDecision = z.union([SuggestDecision, LegacySuggestDecision.transform(upgradeSuggestDecision)]);

/** The stored setting, who set it and when (the `hubOptions` row keyed `suggestDecision`). */
export const SuggestDecisionView = z.object({ value: SuggestDecision, setBy: ActorId.optional(), updatedAt: Timestamp.optional() });
export type SuggestDecisionView = z.infer<typeof SuggestDecisionView>;

/** Who filters a search's hits: nobody (the default), a decision model, or an LLM. */
export const SEARCH_JUDGES = ['none', 'decision', 'llm'] as const;
export const SearchJudge = z.enum(SEARCH_JUDGES);
export type SearchJudge = z.infer<typeof SearchJudge>;

/**
 * A search decision setting (admins), one per item kind (`SEARCH_DECISION_OPTIONS`): who filters the hits of
 * `hub/fns_search` / `hub/ctx_search` and of the web's search of fns and context (one operation) before they are returned.
 * - `none`: nobody; the hits are returned as ranked (the default).
 * - `decision`: a decision model (`model`, else the `decide` role's) answers one yes/no question per hit, "does it fit
 *   what the search is for?"; those at or over the decide role's threshold are kept, in their order.
 * - `llm`: a chat model (`model`) reads the hits and the search and answers which to keep, as JSON, with reasons.
 * What the search was for is its text and, inside a turn, the turn's latest user message. If the model fails, every
 * hit is kept and the page says so (`SearchFiltered.failed`).
 *
 * A model's `action` (default `suggest`: the kept hits are returned, for the model to load) may be `load`: when
 * `hub/fns_search` / `hub/ctx_search` runs in a chat, the best kept hits that can be used there are loaded too (fns into the tools,
 * context into the session, as `hub/fns_load` and `hub/ctx_load` load them), up to `FNLOOM_SEARCH_LOAD_MAX` of each
 * kind, and the page says what (`FnSearchPage.loaded`). The web's search only filters; a failed filter loads nothing.
 */
export const SearchDecision = z.discriminatedUnion('by', [
  z.object({ by: z.literal('none') }),
  z.object({ by: z.literal('decision'), model: RoleModel.optional(), action: ChooserAction.optional() }),
  z.object({ by: z.literal('llm'), model: RoleModel, action: ChooserAction.optional() }),
]);
export type SearchDecision = z.infer<typeof SearchDecision>;

/** The search decision before any admin chose: nobody filters. */
export const SEARCH_DECISION_DEFAULT: SearchDecision = { by: 'none' };

/** The hub option each item kind's search decision is stored under: fns' and context's. */
export const SEARCH_DECISION_OPTIONS = { fn: 'fnsSearchDecision', context: 'contextSearchDecision' } as const satisfies Record<SearchItemKind, string>;

/** One stored search decision, who set it and when. */
export const SearchDecisionView = z.object({ value: SearchDecision, setBy: ActorId.optional(), updatedAt: Timestamp.optional() });
export type SearchDecisionView = z.infer<typeof SearchDecisionView>;

/** Both search decisions: fns' and context's. */
export const SearchDecisionsView = z.object({ fn: SearchDecisionView, context: SearchDecisionView });
export type SearchDecisionsView = z.infer<typeof SearchDecisionsView>;

/** Setting one item kind's search decision. */
export const SetSearchDecision = z.object({ item: SearchItemKind, value: SearchDecision });
export type SetSearchDecision = z.infer<typeof SetSearchDecision>;

/**
 * A hub-wide option an admin sets, one row per key. A new option is a new variant here (and a slice endpoint pair to
 * read and set it).
 */
export const HubOption = z.discriminatedUnion('key', [
  z.object({ key: z.literal('suggestDecision'), value: StoredSuggestDecision, setBy: ActorId, updatedAt: Timestamp }),
  /** Chat suggestions after an agent's turn: on or off, how many, and how much of the conversation the model reads (`chat-suggestions.ts`). */
  z.object({ key: z.literal(CHAT_SUGGESTIONS_OPTION), value: ChatSuggestionsSetting, setBy: ActorId, updatedAt: Timestamp }),
  /** How long a chat model call may send nothing before it is stopped and its step tried again (`model-wait.ts`). */
  z.object({ key: z.literal(MODEL_WAIT_OPTION), value: ModelWaitSetting, setBy: ActorId, updatedAt: Timestamp }),
  z.object({ key: z.literal('autoClassifier'), value: AutoClassifier, setBy: ActorId, updatedAt: Timestamp }),
  /** Who filters the hits of a search of fns, and of context (`SearchDecision`). */
  z.object({ key: z.literal(SEARCH_DECISION_OPTIONS.fn), value: SearchDecision, setBy: ActorId, updatedAt: Timestamp }),
  z.object({ key: z.literal(SEARCH_DECISION_OPTIONS.context), value: SearchDecision, setBy: ActorId, updatedAt: Timestamp }),
  /** Build 8: the hub's display name, set by an admin (`identity.ts`). */
  z.object({ key: z.literal(HUB_NAME_OPTION), value: HubDisplayName, setBy: ActorId, updatedAt: Timestamp }),
  /** The admin's default time zone for the hub (`identity.ts`); `FNLOOM_TIME_ZONE` and the machine's when unset. */
  z.object({ key: z.literal(HUB_TIME_ZONE_OPTION), value: IanaZone, setBy: ActorId, updatedAt: Timestamp }),
  /** The index's embedder pair (`embedders.ts`); absent, the env pair. */
  z.object({ key: z.literal('embedder'), value: EmbedderChoice, setBy: ActorId, updatedAt: Timestamp }),
  /** The space the index serves search from (`embedders.ts`), kept across restarts while a new one is built. */
  z.object({ key: z.literal('indexSpace'), value: IndexSpace, setBy: ActorId, updatedAt: Timestamp }),
  /** Where the index embeds images (`image-embeddings.ts`). */
  z.object({ key: z.literal('imageEmbedding'), value: ImageEmbedding, setBy: ActorId, updatedAt: Timestamp }),
  /** Who may make an account by signing in through a provider for the first time (`sign-in.ts`, an extension's setting). */
  z.object({ key: z.literal(SIGN_IN_POLICY_OPTION), value: SignInPolicy, setBy: ActorId, updatedAt: Timestamp }),
  /** The hub's owner (`sign-in.ts`): the one person a hub without `people.manage` lets in, kept from first start. */
  z.object({ key: z.literal(HUB_OWNER_OPTION), value: z.object({ user: ActorId }), setBy: ActorId, updatedAt: Timestamp }),
  /** Whether markdown images from outside the hub load at once or wait for a click (`urls.ts`). */
  z.object({ key: z.literal(OUTSIDE_IMAGES_OPTION), value: OutsideImages, setBy: ActorId, updatedAt: Timestamp }),
  /** How many password sign-ins the hub takes (`sign-in.ts`). */
  z.object({ key: z.literal(SIGN_IN_LIMITS_OPTION), value: SignInLimits, setBy: ActorId, updatedAt: Timestamp }),
  /** Whether proxies in front of the hub say where requests come from (`sign-in.ts`). */
  z.object({ key: z.literal(PROXY_TRUST_OPTION), value: ProxyTrust, setBy: ActorId, updatedAt: Timestamp }),
  /** Whether the hub answers https on its port (`https.ts`). */
  z.object({ key: z.literal(HTTPS_OPTION), value: z.boolean(), setBy: ActorId, updatedAt: Timestamp }),
  /** What new context from systems and resources starts as (`context-questions.ts`). */
  z.object({ key: z.literal(NEW_CONTEXT_STATUS_OPTION), value: NewContextStatus, setBy: ActorId, updatedAt: Timestamp }),
  /** Whether every model call must keep no data at its provider (`zdr.ts`). */
  z.object({ key: z.literal(ZDR_OPTION), value: ZdrSetting, setBy: ActorId, updatedAt: Timestamp }),
  /** Whether the hub hands its heavy work to workers (`workers.ts`). */
  z.object({ key: z.literal(WORKERS_OPTION), value: WorkersSetting, setBy: ActorId, updatedAt: Timestamp }),
  /** The join tokens admins made for remote workers, and the workers that joined (`workers.ts`). */
  z.object({ key: z.literal(WORKER_REMOTES_OPTION), value: WorkerRemotes, setBy: ActorId, updatedAt: Timestamp }),
  /** The admin's chat compaction defaults (`records/compaction.ts`); a person's and a chat's own win over them. */
  z.object({ key: z.literal(COMPACTION_OPTION), value: CompactionSettings, setBy: ActorId, updatedAt: Timestamp }),
  /** Whether a model writes the status words of actions that don't come from fns, such as MCP tools (`action-messages.ts`). */
  z.object({ key: z.literal(ACTION_MESSAGES_OPTION), value: ActionMessagesSettings, setBy: ActorId, updatedAt: Timestamp }),
  /** The admins' own OAuth apps by provider (`connect-providers.ts`); a provider with one never goes through fnloom Connect. */
  z.object({ key: z.literal(SIGN_IN_APPS_OPTION), value: SignInApps, setBy: ActorId, updatedAt: Timestamp }),
  /** What people who aren't admins see of spending (`spending.ts`). */
  z.object({ key: z.literal(SPENDING_VISIBILITY_OPTION), value: SpendingVisibility, setBy: ActorId, updatedAt: Timestamp }),
  /** Who sees which model a chat uses (`model-visibility.ts`). */
  z.object({ key: z.literal(MODEL_VISIBILITY_OPTION), value: ModelVisibility, setBy: ActorId, updatedAt: Timestamp }),
  /** The dollar threshold a chat's draft is warned over (`request-warning.ts`). */
  z.object({ key: z.literal(REQUEST_WARNING_OPTION), value: RequestWarning, setBy: ActorId, updatedAt: Timestamp }),
  /** The hub data query's time and cost limits and its types budget (`records-query.ts`). */
  z.object({ key: z.literal(RECORDS_QUERY_OPTION), value: RecordsQuerySettings, setBy: ActorId, updatedAt: Timestamp }),
  /** Whether the hub pulls the model list from fnloom.com each day (`models-sync.ts`). */
  z.object({ key: z.literal(MODELS_SYNC_OPTION), value: ModelsSyncSetting, setBy: ActorId, updatedAt: Timestamp }),
  /** The hub's last pull of the model list and the copy it keeps (`models-sync.ts`). */
  z.object({ key: z.literal(MODELS_FEED_OPTION), value: ModelsFeedState, setBy: ActorId, updatedAt: Timestamp }),
  /** The kept copy of the model list itself, in a row of its own (`models-sync.ts`). */
  z.object({ key: z.literal(MODELS_FEED_DATA_OPTION), value: ModelsFeedData, setBy: ActorId, updatedAt: Timestamp }),
  /** The admin's turn and subagent limit ceilings and subagent defaults (`limits.ts`). */
  z.object({ key: z.literal(LIMITS_OPTION), value: LimitSettings, setBy: ActorId, updatedAt: Timestamp }),
  /** Whether chats' agents may notify their people, how often and how (`notify-me.ts`). */
  z.object({ key: z.literal(NOTIFY_ME_OPTION), value: NotifyMeSettings, setBy: ActorId, updatedAt: Timestamp }),
  /** Who may make hooks, people's daily caps, the cause-chain depth, embedding personal events, pause all hooks (`events.ts`). */
  z.object({ key: z.literal(EVENTS_OPTION), value: EventsHubSettings, setBy: ActorId, updatedAt: Timestamp }),
  /** Admins' defaults, locks and hides for chat settings, for everyone and per person or group (`chat-settings.ts`). */
  z.object({ key: z.literal(CHAT_SETTINGS_POLICY_OPTION), value: ChatSettingsPolicy, setBy: ActorId, updatedAt: Timestamp }),
  /** This hub's id for OpenAI, for people's ChatGPT plans (`chatgpt-plan.ts`). */
  z.object({ key: z.literal(CHATGPT_HOST_OPTION), value: z.string(), setBy: ActorId, updatedAt: Timestamp }),
  /** The plan agent's settings (`plan-research.ts`): its instructions, model, steps, research limits and the uniqueness check. */
  z.object({ key: z.literal(PLAN_AGENT_OPTION), value: PlanAgentDef, setBy: ActorId, updatedAt: Timestamp }),
]);
export type HubOption = z.infer<typeof HubOption>;
