/**
 * Every model call, of every modality, made through the hub. A system never calls a provider: chat goes through the
 * `llm` link endpoint and every other modality (embeddings, images, transcription, speech) through `model`. Each call
 * is one `ModelCall` record with what it used, cost and took, attributed to the run that made it, so performance and
 * spend show for all of them. A chat call also keeps its whole request and response as an `LlmInteraction`.
 *
 * Model roles say which model (and provider) the hub uses for each job that isn't an agent's own choice:
 * transcribing audio, dictation in the composer, speaking answers, describing images, reading text in images.
 */
import { z } from 'zod';
import { DecisionAnswers, DecisionInput, DecisionQuestions, DEFAULT_DECIDE_THRESHOLD } from './decisions.ts';
import { ModelChoice } from './llm.ts';
import {
  ActorId, Duration, LlmInteractionId, ModelCallId, Priority, ProviderId, QualifiedName, RunId, type Same, SessionId, SystemName, Timestamp, TurnId, Usd,
} from './primitives.ts';
import { ContentRef } from './resources.ts';
import { ContextAttribution } from './context-costs.ts';
import { ModelCallFailure } from './model-failure.ts';

// ─── Modalities ───────────────────────────────────────────────────────────────

/** What a model call does. */
export const MODALITIES = ['chat', 'embed', 'image', 'transcribe', 'speech', 'decide'] as const;
export const Modality = z.enum(MODALITIES);
export type Modality = z.infer<typeof Modality>;

/** What a chat call used: tokens in and out. */
/**
 * Whether a chat model reads a prompt cache: `yes` from its aeye model info (cached-input pricing or a cache
 * capability), `no` when the info says it has none, `unknown` when there is no info. The cache-miss line needs `yes`.
 */
export const CacheSupport = z.enum(['yes', 'no', 'unknown']);
export type CacheSupport = z.infer<typeof CacheSupport>;

/**
 * A chat call's tokens, each counted once (as aeye's `Usage`): the prompt is `input + cached + cacheWrite`. `cached`:
 * prompt read from the prompt cache; `cacheWrite`: prompt written to it; `caching`: whether the model can.
 */
export const ChatUnits = z.object({
  modality: z.literal('chat'), input: z.number().int().min(0), output: z.number().int().min(0), cached: z.number().int().min(0).optional(),
  cacheWrite: z.number().int().min(0).optional(), reasoning: z.number().int().min(0).optional(), caching: CacheSupport.optional(),
});
/** What an embedding call used: texts, their characters, the images (absent when none), and the vectors' size. */
export const EmbedUnits = z.object({
  modality: z.literal('embed'), texts: z.number().int().min(0), characters: z.number().int().min(0), images: z.number().int().min(1).optional(),
  tokens: z.number().int().min(0).optional(), dimensions: z.number().int().min(1),
});
/** The qualities an image call asks for, cheapest to best (aeye's `ImageQuality` without its model-specific extras). */
export const IMAGE_QUALITIES = ['low', 'medium', 'high'] as const;
export const ImageQuality = z.enum(IMAGE_QUALITIES);
export type ImageQuality = z.infer<typeof ImageQuality>;

/** What an image call used: images made, their size and quality, and how many pictures were sent in (an edit's image and references). */
export const ImageUnits = z.object({
  modality: z.literal('image'), images: z.number().int().min(0), size: z.string().optional(), quality: ImageQuality.optional(), inputs: z.number().int().min(0).optional(),
});
/**
 * What a transcription used: the seconds of audio heard (what a model billed by duration bills; 0 when it reported
 * none), its bytes, and the tokens billed when the model bills tokens (the audio read, any prompt and the transcript).
 */
export const TranscribeUnits = z.object({ modality: z.literal('transcribe'), seconds: z.number().min(0), bytes: z.number().int().min(0), tokens: z.number().int().min(0).optional() });
/** What a speech call used: characters read, and the seconds of audio made. */
export const SpeechUnits = z.object({ modality: z.literal('speech'), characters: z.number().int().min(0), seconds: z.number().min(0).optional() });

/** What a decision call used: the questions asked, the input's characters, the images shared, and the tokens billed when known. */
export const DecideUnits = z.object({
  modality: z.literal('decide'), questions: z.number().int().min(0), characters: z.number().int().min(0), images: z.number().int().min(0).optional(), tokens: z.number().int().min(0).optional(),
});

/** What a call used, by modality: the units its price and its speed are measured in. */
export const ModelUnits = z.discriminatedUnion('modality', [ChatUnits, EmbedUnits, ImageUnits, TranscribeUnits, SpeechUnits, DecideUnits]);
export type ModelUnits = z.infer<typeof ModelUnits>;

/** The formats speech audio comes in. */
export const SPEECH_FORMATS = ['mp3', 'wav', 'ogg'] as const;
export const SpeechFormat = z.enum(SPEECH_FORMATS);
export type SpeechFormat = z.infer<typeof SpeechFormat>;

/** Where a model call is. */
export const ModelCallStatus = z.enum(['running', 'done', 'failed', 'aborted']);
export type ModelCallStatus = z.infer<typeof ModelCallStatus>;

/** The fields every model call has, whatever its modality. */
const ModelCallBase = z.object({
  id: ModelCallId,
  provider: z.string(),
  model: z.string(),
  /** The run it was made for; absent only for the hub's own background work (indexing, conversions). */
  run: RunId.optional(),
  turn: TurnId.optional(),
  session: SessionId.optional(),
  /** The system whose code asked (through `ctx.llm` or the forwarding provider); absent when the hub asked. */
  system: SystemName.optional(),
  fn: QualifiedName.optional(),
  /** What the hub's own work was for, when no run asked: `index`, `form:description`, `contextor`. */
  purpose: z.string().optional(),
  /** What context work it was for (`context-costs.ts`). */
  attribution: ContextAttribution.optional(),
  /** The chat call's whole request and response. */
  interaction: LlmInteractionId.optional(),
  cost: Usd,
  status: ModelCallStatus,
  /** The provider's words when it failed, or what stopped it. */
  error: z.string().optional(),
  /** Why it failed or was stopped, in the hub's terms (`model-failure.ts`). */
  failure: ModelCallFailure.optional(),
  /** The agent step (iteration) it was made for: calls of one step are tries of the same step (a retry, a refused schema). */
  iteration: z.number().int().min(0).optional(),
  priority: Priority.optional(),
  /** Bytes sent and received, for calls whose size matters (audio, images, embeddings). */
  sent: z.number().int().min(0),
  received: z.number().int().min(0),
  queued: Duration,
  firstByte: Duration.optional(),
  total: Duration.optional(),
  startedAt: Timestamp,
  endedAt: Timestamp.optional(),
});
/** A call's modality with its units, which the schema keeps in step (units always carry their own modality). */
const usageOf = <U extends typeof ModelUnits.options[number]>(units: U) => z.object({ modality: units.shape.modality, units });

/** The part of a `ModelCall` that varies by modality: the modality and what the call used, in its units. */
export const ModelUsage = z.discriminatedUnion('modality', [usageOf(ChatUnits), usageOf(EmbedUnits), usageOf(ImageUnits), usageOf(TranscribeUnits), usageOf(SpeechUnits), usageOf(DecideUnits)]);
export type ModelUsage = z.infer<typeof ModelUsage>;

/** The usage of a call that used `units`: their modality with them. */
export function usageFor(units: ModelUnits): ModelUsage {
  return ModelUsage.parse({ modality: units.modality, units });
}

/** A call of one modality. */
const callOf = <U extends typeof ModelUsage.options[number]>(usage: U) => ModelCallBase.extend(usage.shape);

/**
 * One call to a model, of any modality. `queued` is how long it waited for a slot (rate limits, concurrency);
 * `firstByte` how long until the provider answered; `total` from start to end. A discriminated union on `modality`,
 * so a call's units are always its own modality's.
 */
export const ModelCall = z.discriminatedUnion('modality', [
  callOf(ModelUsage.options[0]), callOf(ModelUsage.options[1]), callOf(ModelUsage.options[2]), callOf(ModelUsage.options[3]), callOf(ModelUsage.options[4]),
  callOf(ModelUsage.options[5]),
]);
export type ModelCall = z.infer<typeof ModelCall>;

// Every modality has its units and its call shape, and nothing else does.
true satisfies Same<ModelCall['modality'], Modality>;

// ─── Non-chat calls over the link ─────────────────────────────────────────────

/**
 * An image call a system forwards: a picture made from `prompt`, or, with `image`, an edit of that picture (aeye's
 * `ai.image.edit`). `mask`: a PNG at the picture's size, transparent where it may change (a model that takes no real
 * mask gets it described, or not at all: `ImageMaskUse`); `references`: more pictures to combine or copy from;
 * `fidelity`: how closely the edit keeps the input pictures. `drafts`: how many partial pictures to stream while it
 * works, where the provider streams them (they reach the caller as they come, never in the result). The call's own
 * `model` wins over the `image` role.
 */
export const ImageForwardShape = z.object({
  modality: z.literal('image'),
  prompt: z.string().min(1),
  model: ModelChoice.optional(),
  size: z.string().optional(),
  count: z.number().int().min(1).max(10).optional(),
  quality: ImageQuality.optional(),
  background: z.enum(['opaque', 'transparent', 'auto']).optional(),
  format: z.enum(['png', 'jpeg', 'webp']).optional(),
  seed: z.number().int().optional(),
  image: ContentRef.optional(),
  mask: ContentRef.optional(),
  references: z.array(ContentRef).max(16).optional(),
  fidelity: z.enum(['low', 'high']).optional(),
  drafts: z.number().int().min(0).max(3).optional(),
});
export type ImageForward = z.infer<typeof ImageForwardShape>;

/**
 * How an edit's mask reached the model: `real` (the model took the mask itself), `described` (the provider described
 * the area to the model and sent the mask as a picture after it), `dropped` (the provider sent no mask), `none` (no
 * mask was given).
 */
export const ImageMaskUse = z.enum(['real', 'described', 'dropped', 'none']);
export type ImageMaskUse = z.infer<typeof ImageMaskUse>;

/**
 * What an image call would cost before it runs: aeye's priced estimate (by picture, quality and size, or by output
 * tokens) for the model the hub would pick, and how that model would take a mask.
 */
export const ImageEstimate = z.object({ cost: Usd, model: z.string(), provider: z.string(), mask: ImageMaskUse });
export type ImageEstimate = z.infer<typeof ImageEstimate>;

/** A non-chat model call a system forwards to the hub (the `model` link endpoint), by modality. */
export const ModelForward = z.discriminatedUnion('modality', [
  z.object({ modality: z.literal('embed'), texts: z.array(z.string()).min(1), model: ModelChoice.optional() }),
  ImageForwardShape,
  z.object({ modality: z.literal('transcribe'), audio: ContentRef, model: ModelChoice.optional(), language: z.string().optional() }),
  z.object({ modality: z.literal('speech'), text: z.string().min(1), model: ModelChoice.optional(), voice: z.string().optional(), format: SpeechFormat.optional() }),
  /**
   * Typed answers about `input` (and `images`, in order, for a model that sees) from a decision model (the `decide`
   * role's unless `model` names one), within its `maxQuestions` and `maxRequestBytes`: a caller with more splits its questions.
   */
  z.object({ modality: z.literal('decide'), input: DecisionInput, images: z.array(ContentRef).max(256).optional(), questions: DecisionQuestions, model: ModelChoice.optional() }),
]).and(z.object({ run: RunId.optional() }));
export type ModelForward = z.infer<typeof ModelForward>;

/** What a forwarded non-chat call gives back, by modality, with its record and cost. Large outputs come by ref. */
export const ModelForwardResult = z.discriminatedUnion('modality', [
  z.object({ modality: z.literal('embed'), vectors: z.array(z.array(z.number())) }),
  z.object({ modality: z.literal('image'), images: z.array(ContentRef), mask: ImageMaskUse.optional() }),
  z.object({ modality: z.literal('transcribe'), text: z.string(), segments: z.array(z.object({ start: z.number().min(0), end: z.number().min(0), text: z.string() })).optional() }),
  z.object({ modality: z.literal('speech'), audio: ContentRef }),
  z.object({ modality: z.literal('decide'), answers: DecisionAnswers }),
]).and(z.object({ call: ModelCallId, cost: Usd, model: z.string() }));
export type ModelForwardResult = z.infer<typeof ModelForwardResult>;

/** An image call a system sends on its own (its drafts streamed, or only its estimate): the image forward and the run that pays. */
export const ImageForwardRequest = ImageForwardShape.extend({ run: RunId.optional() });
export type ImageForwardRequest = z.infer<typeof ImageForwardRequest>;

/**
 * What an image call streams (the `modelImage` link endpoint): each draft picture as it comes (`index` counts them from
 * 0; stored in the content store like the result), then the call's result with its record and cost.
 */
export const ImageForwardEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('draft'), image: ContentRef, index: z.number().int().min(0) }),
  z.object({ type: z.literal('done'), result: ModelForwardResult }),
]);
export type ImageForwardEvent = z.infer<typeof ImageForwardEvent>;

// ─── Model roles ──────────────────────────────────────────────────────────────

/**
 * The jobs the hub picks a model for itself. `chat`: the default agent model (an agent's own `model` wins).
 * `transcribe`: audio resources and recordings. `dictate`: the composer's voice input. `speak`: reading answers aloud.
 * `describe`: describing images. `ocr`: reading the text in images and scanned pages. `decide`: a decision model
 * (aeye's `ai.decide`) for typed answers: suggestions when set to it, `ctx_crawl`'s links, and systems' `decide`.
 * `metadata`: fills context items' metadata (their question, when they apply, who asked) and splits an item that
 * answers several questions; without a model of its own (a setting, or `FNLOOM_METADATA_MODEL`) it uses the decide
 * role's model when that model can chat, else the chat role's. `plan`: `hub/plan`'s model, which lists the
 * questions a plan needs answered and the options for each; it has no default.
 * `plan_agent`: the plan agent (`hub/plan_agent`), which researches a plan with read fns and stages cited context into
 * it (a model that uses tools); without a model of its own (or one pinned in its settings) it uses the chat role's.
 * `sweep_check`: the context sweep's checks (a decision model: same, contradicts, related, should split, misfiled); without a model of its own it uses the
 * decide role's. `sweep_write`: the context sweep's merged and split texts; without one it uses the metadata role's.
 * `compact`: chat compaction's summaries when a set model should write them instead of the chat's own (always, or only
 * when the chat's prompt cache is likely cold: `records/compaction.ts`); it has no default. `image`: making and editing
 * pictures (systems' image calls; a call's own `model` wins); fns that need it are unavailable, with why, while it is
 * unset. `source_pick`: the Source file picker, a decision model that decides from file names which files a context
 * source imports (`context-sources.ts`); without a model of its own it uses the decide role's. `chat_suggest`: Chat
 * suggestions, the short next messages offered to a person when an agent's turn ends (`chat-suggestions.ts`); without a
 * model of its own it uses the chat role's. `action_messages`: writes the status words of actions that don't come from
 * fns (an MCP server's tools: `action-messages.ts`); without a model of its own it uses the metadata role's.
 */
export const MODEL_ROLES = ['chat', 'transcribe', 'dictate', 'speak', 'describe', 'ocr', 'decide', 'metadata', 'plan', 'plan_agent', 'sweep_check', 'sweep_write', 'compact', 'image', 'source_pick', 'chat_suggest', 'action_messages'] as const;
export const ModelRole = z.enum(MODEL_ROLES);
export type ModelRole = z.infer<typeof ModelRole>;

/**
 * The ability each role's model needs, in aeye's capability words (`ModelInfo.capabilities`). The hub pins these to
 * aeye's `ModelCapability` at compile time; the admin's role editor offers the able models first.
 */
export const ROLE_CAPABILITY = {
  chat: 'chat', transcribe: 'hearing', dictate: 'hearing', speak: 'audio', describe: 'vision', ocr: 'vision', decide: 'decision', metadata: 'chat', plan: 'chat', plan_agent: 'chat',
  sweep_check: 'decision', sweep_write: 'chat', compact: 'chat', image: 'image', source_pick: 'decision', chat_suggest: 'chat', action_messages: 'chat',
} as const satisfies Record<ModelRole, string>;

/** A model for a role, optionally pinned to one configured provider (when several serve the same model). */
export const RoleModel = z.object({ model: ModelChoice, provider: ProviderId.optional() });
export type RoleModel = z.infer<typeof RoleModel>;

/** Dictation runs in the browser (its speech recognition, no model call) or through a transcription model. */
export const DictationEngine = z.discriminatedUnion('engine', [
  z.object({ engine: z.literal('browser') }),
  RoleModel.extend({ engine: z.literal('model') }),
]);
export type DictationEngine = z.infer<typeof DictationEngine>;
/** The ways dictation can run: exactly `DictationEngine`'s engines (a new one fails to compile here until listed). */
export const DICTATION_ENGINES = ['browser', 'model'] as const;
true satisfies Same<(typeof DICTATION_ENGINES)[number], DictationEngine['engine']>;

/**
 * How a transcription model's text comes back (aeye's `transcriptionStreaming`, from the model's data): `live`: the
 * audio streams to it while it is spoken and its text streams back (`transcribeLive`); `text`: the whole clip goes
 * when it ends and its text streams back (`transcribeStream`); `none`: the whole clip goes and its text comes in one
 * piece.
 */
export const TranscriptionStreaming = z.enum(['live', 'text', 'none']);
export type TranscriptionStreaming = z.infer<typeof TranscriptionStreaming>;

/**
 * The rate of the PCM the composer streams for dictation (16-bit little-endian, mono): OpenAI's Realtime API hears
 * 24 kHz, and aeye resamples for a model that hears another rate.
 */
export const DICTATION_SAMPLE_RATE = 24000;

/** One piece of a recording streamed for dictation (`dictate`): base64 PCM at `DICTATION_SAMPLE_RATE`. */
export const DictationAudio = z.object({ pcm: z.string() });
export type DictationAudio = z.infer<typeof DictationAudio>;

/**
 * What dictation has heard (`dictate`): `heard` while the person speaks (all the text so far, when the model hears
 * live), then one `done` with the final text, the model call it was recorded as and what it cost.
 */
export const DictationHeard = z.discriminatedUnion('type', [
  z.object({ type: z.literal('heard'), text: z.string() }),
  z.object({ type: z.literal('done'), text: z.string(), call: ModelCallId.optional(), cost: Usd.optional() }),
]);
export type DictationHeard = z.infer<typeof DictationHeard>;

/** The roles whose setting is a model alone (every role but dictation, which has an engine, and decide, which has a threshold). */
export const ModelOnlyRole = ModelRole.exclude(['dictate', 'decide']);
export type ModelOnlyRole = z.infer<typeof ModelOnlyRole>;

/**
 * The decide role's setting: its decision model, and the probability (0 to 1) a yes/no answer must reach to count as
 * yes in the hub's own decisions (`ctx_crawl`'s links, suggestions by decision model, systems' `decide`).
 */
export const DecideRoleChoice = RoleModel.extend({ role: z.literal('decide'), threshold: z.number().min(0).max(1).default(DEFAULT_DECIDE_THRESHOLD) });
export type DecideRoleChoice = z.infer<typeof DecideRoleChoice>;

/**
 * The setting of one role: dictation has its engine, decide its model and threshold, every other role its model.
 * `language` is a BCP 47 hint.
 */
export const RoleChoice = z.discriminatedUnion('role', [
  z.object({ role: z.literal('dictate'), engine: DictationEngine, language: z.string().optional() }),
  DecideRoleChoice,
  RoleModel.extend({ role: ModelOnlyRole, language: z.string().optional() }),
]);
export type RoleChoice = z.infer<typeof RoleChoice>;

/** A stored role setting, keyed by its choice's role. Without one, a role falls back to the hub's env default (or is off). */
export const ModelRoleRecord = z.object({ choice: RoleChoice, setBy: ActorId, updatedAt: Timestamp });
export type ModelRoleRecord = z.infer<typeof ModelRoleRecord>;

/**
 * What a role's choice resolves to now: the model and the provider (aeye's provider name, as `ModelInfo.provider`)
 * that serves it, or why the choice can't be used (no provider, no such model, a model that can't do the job).
 */
export const RoleResolution = z.union([z.object({ model: z.string(), provider: z.string() }), z.object({ problem: z.string() })]);
export type RoleResolution = z.infer<typeof RoleResolution>;
/** A resolution that found its model. */
export type ResolvedRole = Extract<RoleResolution, { model: string }>;

/** A role as the settings page shows it: its choice (stored, or from env), and whether it can be used now. */
export const ModelRoleView = z.object({
  role: ModelRole,
  choice: RoleChoice.optional(),
  from: z.enum(['setting', 'env', 'none']),
  /** What the choice resolves to now; absent without a choice, or for dictation in the browser (no model). */
  resolved: RoleResolution.optional(),
  /**
   * When the role has no model of its own and borrows another role's (only `metadata` does: the decide role's model
   * when that model can chat, else the chat role's): the role it borrows from, and why, in words for the roles page.
   */
  fallback: z.object({ role: ModelRole, reason: z.string() }).optional(),
});
export type ModelRoleView = z.infer<typeof ModelRoleView>;
