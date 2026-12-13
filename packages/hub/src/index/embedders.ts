/**
 * Embedders come from the model providers systems bring: every declared model with the `embedding` capability (text) or
 * `imageEmbedding` (images), and its `dimensions`, of a provider a connected system offers now (`OfferedProviders`:
 * live, not switched off, and set up on the hub AI: `serves`) is an `Embedder`, named by its system and model id
 * (`ollama/embeddinggemma:latest`).
 *
 * **Configured providers** (OpenAI, Google, OpenRouter… set up under Admin › Models) bring embedders too: every model
 * of theirs with `embedding` or `imageEmbedding` whose vector size aeye's model data gives (`ModelInfo.embedding`),
 * named by the provider and model id (`openai/text-embedding-3-small`, `openrouter/intfloat/e5-base-v2`). Their calls
 * name the task and aeye applies the model's task type or prefixes. One whose size aeye doesn't give is listed as
 * unavailable with that reason. A configured provider is one instance: its embedders never pool.
 *
 * **Pools.** Providers of one system that declare the same model id with the same dimensions, prefixes, abilities and
 * `version` (Ollama's digest) are one embedder whose instances share the work (`EmbedPool`, `pool.ts`): two Ollama
 * instances serving `embeddinggemma:latest` are `ollama/embeddinggemma:latest`, one vector space. The first instance
 * (by provider key, or the pool's as it was) sets what the pool is; one that differs is its own embedder, named
 * `<system>/<model>@<provider name>`, and listed as left out with the reason. Different systems never pool.
 *
 * Every batch embeds through the hub's AI (the LLM gateway), pinned to its model on the instance's provider, so pricing,
 * the live model listing and the `ModelCall` (modality `embed`, provider the instance's, purpose `index` for documents
 * or `search` for queries) are the hub AI's. A system's model gets its declared prefix for the task from the hub
 * (`prefixes`, data on the declaration; never worked out from the model's name); a configured provider's model gets
 * the task itself, which aeye applies from its model data.
 *
 * **Which pair.** The index serves search from one space (`active()`: the served pair) and, when the admin's choice
 * names another document embedder, builds that one (`building()`) until the indexer promotes it (`promote()`); both come
 * from `choices` (the setting and the served space, `embedder-setting.ts`), else the env pair given here.
 *
 * Images go in the image space the admin's setting gives (`hubOptions['imageEmbedding']`, read through `imageSetting`
 * and turned into a space by core's `resolveImageSpace`), beside the served document embedder.
 */
import type { EmbeddingInput } from '@aeye/ai';
import type { Logger } from '@ayepi/log';
import {
  EMBEDDING_CAPABILITIES, IMAGE_EMBEDDING_DEFAULT, type AttributionShare, isEmbedImage, qualify, resolveImageSpace, type EmbedderAbilities, type EmbedderChoice, type EmbedderLeftOut,
  type EmbedderOption, type EmbedInput, type EmbedPrefixes, type EmbedTask, type ImageEmbedderOption, type ImageEmbedding, type ImageSpaceCandidate,
  type ImageSpaceState, type IndexSpace, type PoolStatus, type ProviderModelDecl, type QualifiedName, type SystemName, ProviderKind,
} from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import { messageOf } from '../catalog/scope.ts';
import type { LlmGateway } from '../execution/index.ts';
import type { EngineModel } from '../execution/ports.ts';
import type { OfferedProvider, OfferedProviders } from '../models/remote.ts';
import { lanePriority, type EmbedLane } from './batch.ts';
import type { Embedder, Embedders, ImageSpace } from './index.ts';
import { EmbedPool, PoolPause, PoolRefusal, type EmbedBackground, type PoolMember } from './pool.ts';
import { BudgetRefused, causeOf } from '../execution/errors.ts';

/** The hub's AI as the embedders use it: its LLM gateway's embed, and the models configured providers offer. */
export type HubEmbeds = Pick<LlmGateway, 'embed' | 'serves'> & Partial<Pick<LlmGateway, 'models'>>;

/**
 * The most characters one input of a configured provider's model is cut to when aeye gives no context window: about
 * 8k tokens (OpenAI's embedding models take 8191).
 */
export const CONFIGURED_MAX_INPUT = 24_000;

/** Why a configured provider's embedding model can't be picked. */
export const UNSIZED = "aeye's model data doesn't give its vector size yet, so the index can't use it.";

/** The embedder name of a system's embedding model: its system and model id. */
export function embedderName(system: SystemName, model: string): QualifiedName {
  return qualify(system, model);
}

/** A declared model the index can embed with: an embedding model that says its dimensions. */
type EmbeddingModel = ProviderModelDecl & { readonly dimensions: number };

/** The embedding models (of text or images) of a provider. */
function embeddingModels(provider: OfferedProvider): EmbeddingModel[] {
  return provider.provider.models.filter((model): model is EmbeddingModel => EMBEDDING_CAPABILITIES.some((c) => model.capabilities.includes(c)) && model.dimensions !== undefined);
}

/** What a declared embedding model embeds, from its capabilities. */
export function abilitiesOf(model: Pick<ProviderModelDecl, 'capabilities'>): EmbedderAbilities {
  const has = (capability: string): boolean => model.capabilities.includes(capability);
  return { text: has('embedding'), images: has('imageEmbedding'), crossModal: has('crossModalEmbedding') };
}

/** What an embedder embeds: its own say, else text only. */
export function abilities(embedder: Pick<Embedder, 'abilities'>): EmbedderAbilities {
  return embedder.abilities ?? { text: true, images: false, crossModal: false };
}

/** An embedder as the image space rule reads it. */
function candidate(embedder: Embedder | undefined): ImageSpaceCandidate | undefined {
  return embedder === undefined ? undefined : { name: embedder.name, ...abilities(embedder) };
}

/** What must match for two instances to pool: everything that changes the vectors or how they are asked for. */
export function poolFingerprint(model: EmbeddingModel): string {
  return JSON.stringify([model.dimensions, model.version ?? null, model.prefixes?.document ?? '', model.prefixes?.query ?? '', [...model.capabilities].sort(), model.space ?? null]);
}

/** Why an instance doesn't join a pool, in words. */
function mismatch(pool: EmbeddingModel, model: EmbeddingModel): string {
  if (pool.dimensions !== model.dimensions) return `it gives ${model.dimensions} numbers, the pool ${pool.dimensions}`;
  if ((pool.version ?? '') !== (model.version ?? '')) return `its build (${model.version ?? 'unknown'}) isn't the pool's (${pool.version ?? 'unknown'})`;
  if (JSON.stringify(pool.prefixes ?? {}) !== JSON.stringify(model.prefixes ?? {})) return 'its task prefixes differ';
  return 'its abilities or space differ';
}

/** Text with a task's prefix, cut to fit `maxInput` with the prefix kept. */
export function withPrefix(text: string, prefixes: EmbedPrefixes | undefined, task: EmbedTask, maxInput: number): string {
  const prefix = prefixes?.[task] ?? '';
  return `${prefix}${text.slice(0, Math.max(0, maxInput - prefix.length))}`;
}

/** What a member and the pool take from the settings. */
export interface PoolSettings {
  /** Inputs per call when the model doesn't say (`FNLOOM_EMBED_BATCH`). */
  readonly batch: number;
  /** Calls at once per instance when the model doesn't say (`FNLOOM_EMBED_POOL_CONCURRENCY`). */
  readonly concurrency: number;
  readonly backoff: { readonly first: number; readonly most: number };
  readonly attempts: number;
  /** Background work per instance: inputs per call and calls at once (`FNLOOM_EMBED_BACKGROUND_CHUNK`, `…_IN_FLIGHT`). */
  readonly background: EmbedBackground;
}

/** The pool settings when none are given (tests). */
const POOL_DEFAULTS: PoolSettings = { batch: 32, concurrency: 2, backoff: { first: 2_000, most: 60_000 }, attempts: 3, background: { chunk: 8, inFlight: 1 } };

/**
 * A configured provider's model as the index reads a declaration: its size and prefixes from aeye's model data, and
 * the most characters it reads from its context window (about three a token). Undefined when it doesn't embed.
 */
export function configuredModel(model: EngineModel): (ProviderModelDecl & { dimensions?: number | undefined }) | undefined {
  if (!EMBEDDING_CAPABILITIES.some((c) => model.capabilities.includes(c))) { return undefined; }
  const window = model.contextWindow ?? 0;
  return {
    id: model.id, name: model.name, capabilities: [...model.capabilities], contextWindow: Math.max(1, window), pricing: { input: 0, output: 0 }, caching: false,
    maxInput: window > 0 ? window * 3 : CONFIGURED_MAX_INPUT,
    ...(model.embedding?.dimensions === undefined ? {} : { dimensions: model.embedding.dimensions }),
    ...(model.embedding?.prefixes === undefined ? {} : { prefixes: model.embedding.prefixes }),
  };
}

/** Where a member's calls go: its provider's key, and whether aeye applies the task (a configured provider's model). */
interface MemberSource {
  readonly key: string;
  readonly byTask: boolean;
}

/** One instance as a pool member: its model on its provider, through the hub's AI. */
function providerMember(name: QualifiedName, source: MemberSource, model: EmbeddingModel, settings: PoolSettings, ai: () => HubEmbeds | undefined): PoolMember {
  const maxInput = model.maxInput ?? Number.MAX_SAFE_INTEGER;
  const base = { model: model.id, provider: source.key };
  return {
    provider: source.key,
    maxBatch: model.maxBatch ?? settings.batch,
    concurrency: model.concurrency ?? settings.concurrency,
    ...(model.maxBatchTokens === undefined ? {} : { maxBatchTokens: model.maxBatchTokens }),
    async embed(inputs, lane, task, shares) {
      const hub = ai();
      if (hub === undefined) { throw new Error(`${name}: the hub's AI is not ready`); }
      const chunk = inputs.map((input): EmbeddingInput => {
        if (!isEmbedImage(input)) { return source.byTask ? input.slice(0, maxInput) : withPrefix(input, model.prefixes, task, maxInput); }
        return input.mimeType === undefined ? { image: input.image } : { image: input.image, mimeType: input.mimeType };
      });
      // the lane goes with the call, so a system's provider can serve it in the lane's order (`providerEmbed`)
      const call = { inputs: chunk, metadata: { ...base, lane }, ...(source.byTask ? { task } : {}) };
      // inputs that are context items make the call context spend, each item its share (`core/context-costs.ts`)
      const items = (shares ?? []).filter((share): share is AttributionShare => share !== undefined);
      const site = { purpose: task === 'query' ? 'search' : 'index', ...(items.length === 0 ? {} : { attribution: { op: 'embed' as const }, shares: items }) };
      const { value: vectors } = await hub.embed(call, site, new AbortController().signal, lanePriority(lane)).catch((error: unknown) => {
        // over budget: indexing pauses for the budget's wait (or the pool's longest backoff) and goes on; a search uses words
        const refused = causeOf(error, BudgetRefused);
        throw refused === undefined ? error : new PoolPause(refused.message, refused.wait ?? settings.backoff.most);
      });
      if (vectors.length !== chunk.length) { throw new Error(`${name} returned ${vectors.length} vectors for ${chunk.length} inputs`); }
      for (const vector of vectors) {
        if (vector.length !== model.dimensions) { throw new PoolRefusal(`${name} returned a vector of ${vector.length} numbers, not ${model.dimensions}`); }
      }
      return vectors;
    },
  };
}

/** An embedder: one embedding model served by one or more instances, whose work its pool spreads. */
export class PooledEmbedder implements Embedder {
  readonly name: QualifiedName;
  readonly title: string;
  readonly dimensions: number;
  readonly maxInput: number;
  readonly abilities: EmbedderAbilities;
  readonly prefixes: EmbedPrefixes | undefined;
  readonly space: string | undefined;
  readonly version: string | undefined;
  readonly fingerprint: string;
  /** The declaration that made it (the first instance's). */
  readonly model: EmbeddingModel;
  readonly pool: EmbedPool;
  /** What the members were made from, to tell whether a refresh changed them. */
  #members = '';

  constructor(name: QualifiedName, model: EmbeddingModel, pool: EmbedPool) {
    this.name = name;
    this.title = model.name ?? model.id;
    this.dimensions = model.dimensions;
    this.maxInput = model.maxInput ?? Number.MAX_SAFE_INTEGER;
    this.abilities = abilitiesOf(model);
    this.prefixes = model.prefixes;
    this.space = model.space;
    this.version = model.version;
    this.fingerprint = poolFingerprint(model);
    this.model = model;
    this.pool = pool;
  }

  /** The instances' providers. */
  providers(): string[] {
    return this.pool.providers();
  }

  /** Set the instances; whether anything about them changed. */
  serveWith(members: ReadonlyArray<{ source: MemberSource; model: EmbeddingModel }>, settings: PoolSettings, ai: () => HubEmbeds | undefined): boolean {
    const signature = JSON.stringify(members.map(({ source, model }) => [source, model]));
    if (signature === this.#members) { return false; }
    this.#members = signature;
    this.pool.setMembers(members.map(({ source, model }) => providerMember(this.name, source, model, settings, ai)));
    return true;
  }

  /** How many batches can run at once (a caller may keep that many chunks going). */
  parallel(): number {
    return this.pool.capacity();
  }

  /**
   * Embed texts (with the task's prefix, cut to `maxInput`) and images, spread over the instances in batches: each
   * batch a `ModelCall` of its instance's provider, at the lane's priority.
   */
  embed(inputs: readonly EmbedInput[], lane: EmbedLane = 'background', task: EmbedTask = 'document', shares?: ReadonlyArray<AttributionShare | undefined>): Promise<number[][]> {
    return this.pool.embed(inputs, { lane, task, ...(shares === undefined ? {} : { shares }) });
  }
}

/** Where the pair comes from: the admin's setting and the served space (`embedder-setting.ts`). */
export interface EmbedderChoices {
  /** The pair the admin chose, else the env pair. */
  choice(): Promise<EmbedderChoice>;
  /** The space search is served from, once one was recorded. */
  serving(): Promise<IndexSpace | undefined>;
  /** Serve this space from now on. */
  serve(space: IndexSpace): Promise<void>;
}

/** What the embedders follow. */
export interface SystemEmbeddersOptions {
  /** The providers connected systems offer now. */
  readonly offered: Pick<OfferedProviders, 'list' | 'watch'>;
  readonly bus: Pick<EventBus, 'publish'>;
  readonly log: Logger;
  /** The env pair (`modelEnv.FNLOOM_EMBEDDER_DOCUMENT`, `…_QUERY`): used when `choices` isn't given. */
  readonly document: QualifiedName;
  readonly query: QualifiedName;
  /** Inputs per embed call when a model doesn't say (`modelEnv.FNLOOM_EMBED_BATCH`). */
  readonly batch: number;
  /** The pool's other settings (`indexEnv`). */
  readonly pool?: Omit<PoolSettings, 'batch' | 'background'> & { readonly background?: EmbedBackground };
  /** The hub's AI, looked up when an embed is made (the execution module's LLM gateway; undefined until it is built). */
  readonly ai: () => HubEmbeds | undefined;
  /** Whether connections came or went (the link's `onChange`), so the embedders are worked out again. */
  readonly connections: { onChange(listener: () => void): () => void };
  /** The admin's image embedding setting, read at each refresh (absent: the default, same as text). */
  readonly imageSetting?: () => Promise<ImageEmbedding>;
  /** The admin's pair and the served space; absent, the env pair is both. */
  readonly choices?: EmbedderChoices;
}

/** A pair as embedders, when both are connected and in one space. */
type Pair = { document: Embedder; query: Embedder };

/** The embedding models of offered providers, kept current as systems come and go, and the image space in use. */
export class SystemEmbedders implements Embedders {
  readonly #options: SystemEmbeddersOptions;
  readonly #settings: PoolSettings;
  readonly #embedders = new Map<QualifiedName, PooledEmbedder>();
  readonly #leftOut: EmbedderLeftOut[] = [];
  /** Configured providers' embedding models aeye gives no size for: listed, never picked. */
  readonly #unsized: EmbedderOption[] = [];
  readonly #listeners = new Set<() => void>();
  #refreshing: Promise<void> = Promise.resolve();
  /** The image space the setting gives now, or why there is none. */
  #imageState: ImageSpaceState = { space: 'none', reason: 'The embedders are not worked out yet.' };
  /** The pair chosen and the pair served, as of the last refresh. */
  #choice: EmbedderChoice;
  #serving: IndexSpace;

  constructor(options: SystemEmbeddersOptions) {
    this.#options = options;
    this.#settings = { ...POOL_DEFAULTS, ...options.pool, batch: options.batch };
    this.#choice = { document: options.document, query: options.query };
    this.#serving = this.#choice;
    options.connections.onChange(() => { void this.refresh(); });
    // going live (build 7) changes what is offered without changing a fn: a system that only embeds has none
    options.offered.watch(() => { void this.refresh(); });
  }

  get(name: QualifiedName): Embedder | undefined {
    return this.#embedders.get(name);
  }

  /** A pair as embedders, when both are connected, embed text and share dimensions. */
  #pair(space: EmbedderChoice): Pair | undefined {
    const document = this.#embedders.get(space.document);
    const query = this.#embedders.get(space.query);
    if (document === undefined || query === undefined || document.dimensions !== query.dimensions) { return undefined; }
    return { document, query };
  }

  /** The pair search is served from (the served space). */
  active(): Pair | undefined {
    return this.#pair(this.#serving);
  }

  /** The served space's names (vectors and rows live under its document embedder's name). */
  serving(): IndexSpace {
    return this.#serving;
  }

  /** The chosen pair, as of the last refresh. */
  choice(): EmbedderChoice {
    return this.#choice;
  }

  /** The space being built: the chosen pair when its document embedder isn't the served one. */
  buildingSpace(): IndexSpace | undefined {
    return this.#choice.document === this.#serving.document ? undefined : this.#choice;
  }

  /** The space being built as embedders, while they are connected. */
  building(): (Pair & { space: IndexSpace }) | undefined {
    const space = this.buildingSpace();
    const pair = space === undefined ? undefined : this.#pair(space);
    return pair === undefined || space === undefined ? undefined : { ...pair, space };
  }

  /** Serve the space being built: it is recorded, and listeners hear of it. */
  async promote(): Promise<void> {
    const space = this.buildingSpace();
    if (space === undefined) { return; }
    await this.#options.choices?.serve(space);
    this.#serving = space;
    this.#options.log.info('index.space.served', { document: space.document, query: space.query });
    // after any refresh already running, so the two never work the embedders out at once
    this.#refreshing = this.#refreshing.then(() => this.#rework(true)).catch((error: unknown) => {
      this.#options.log.error('index.embedders.refresh.failed', { error: messageOf(error) });
    });
    await this.#refreshing;
  }

  images(): ImageSpace | undefined {
    const state = this.#imageState;
    if (state.space === 'none') { return undefined; }
    const embedder = this.#embedders.get(state.embedder);
    if (embedder === undefined) { return undefined; }
    return state.space === 'shared' ? { embedder, shared: true, crossModal: true } : { embedder, shared: false, crossModal: state.crossModal };
  }

  /** The image space in use, or why there is none (the admin page). */
  imageState(): ImageSpaceState {
    return this.#imageState;
  }

  /** The embedders connected now that embed images (the admin's choices). */
  imageOptions(): ImageEmbedderOption[] {
    return [...this.#embedders.values()].filter((embedder) => embedder.abilities.images)
      .map((embedder) => ({ embedder: embedder.name, name: embedder.title, dimensions: embedder.dimensions, ...embedder.abilities }));
  }

  /** Every embedder connected now, as the admin picks one. */
  options(): EmbedderOption[] {
    const connected = [...this.#embedders.values()].map((embedder): EmbedderOption => ({
      embedder: embedder.name, name: embedder.title, dimensions: embedder.dimensions, ...embedder.abilities, providers: embedder.providers(),
      ...(embedder.prefixes === undefined ? {} : { prefixes: embedder.prefixes }), ...(embedder.space === undefined ? {} : { space: embedder.space }),
      ...(embedder.version === undefined ? {} : { version: embedder.version }),
      ...(embedder.abilities.text ? {} : { unavailable: 'It embeds pictures only.' }),
    }));
    return [...connected, ...this.#unsized];
  }

  /** Instances that serve an embedding model but couldn't join its pool, and why. */
  leftOut(): EmbedderLeftOut[] {
    return [...this.#leftOut];
  }

  /** Every pool's instances and queues. */
  pools(): PoolStatus[] {
    return [...this.#embedders.values()].map((embedder) => embedder.pool.status());
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** Recompute which embedders are usable and the image space; listeners hear about any change. Resolves once done. */
  refresh(): Promise<void> {
    this.#refreshing = this.#refreshing.then(() => this.#rework(false)).catch((error: unknown) => {
      this.#options.log.error('index.embedders.refresh.failed', { error: messageOf(error) });
    });
    return this.#refreshing;
  }

  /** Stop every pool (what waits is rejected). */
  stop(): void {
    for (const embedder of this.#embedders.values()) { embedder.pool.stop(); }
  }

  async #rework(spaceMoved: boolean): Promise<void> {
    const { offered, log, ai, choices } = this.#options;
    const previous = { choice: this.#choice, serving: this.#serving };
    const wasActive = this.active() !== undefined;
    const hadImages = this.images() !== undefined;
    if (choices !== undefined) {
      this.#choice = await choices.choice();
      this.#serving = (await choices.serving()) ?? this.#choice;
    }
    // the instances of each embedder, in provider order; the first (or the pool as it was) says what the pool is
    const groups = new Map<QualifiedName, Array<{ source: MemberSource; model: EmbeddingModel }>>();
    const leftOut: EmbedderLeftOut[] = [];
    const hub = ai();
    const providers = [...await offered.list()].sort((a, b) => a.key.localeCompare(b.key));
    for (const provider of providers) {
      // a provider is offered a moment before the hub AI is rebuilt with it: its embedders wait until it is set up there
      // (the AI's reload says so with `capabilities.changed`), so nothing is embedded only to be refused as not set up
      if (hub?.serves?.(provider.key) === false) { continue; }
      const seen = new Set<string>();
      for (const model of embeddingModels(provider)) {
        if (seen.has(model.id)) { continue; }
        seen.add(model.id);
        const name = embedderName(provider.system, model.id);
        const group = groups.get(name) ?? [];
        const known = this.#embedders.get(name);
        const first = group[0];
        const fingerprint = known?.fingerprint ?? (first === undefined ? undefined : poolFingerprint(first.model));
        if (fingerprint !== undefined && fingerprint !== poolFingerprint(model)) {
          // not provably the same model: its own embedder, beside the pool
          const own = embedderName(provider.system, `${model.id}@${provider.provider.instance ?? provider.provider.name}`);
          const pool = known?.model ?? first?.model ?? model;
          leftOut.push({ embedder: name, provider: provider.key, reason: `Not pooled with ${name}: ${mismatch(pool, model)}. It is offered as ${own}.` });
          groups.set(own, [...(groups.get(own) ?? []), { source: { key: provider.key, byTask: false }, model }]);
          continue;
        }
        group.push({ source: { key: provider.key, byTask: false }, model });
        groups.set(name, group);
      }
    }
    // configured providers' embedding models: one instance each, the task applied by aeye
    const unsized: EmbedderOption[] = [];
    for (const offeredModel of hub?.models === undefined ? [] : await hub.models()) {
      const kind = ProviderKind.safeParse(offeredModel.provider);
      const model = kind.success ? configuredModel(offeredModel) : undefined;
      if (!kind.success || model === undefined) { continue; }
      const name = qualify(kind.data, model.id);
      if (groups.has(name)) { continue; }
      if (model.dimensions === undefined) {
        unsized.push({
          embedder: name, name: model.name ?? model.id, dimensions: 0, ...abilitiesOf(model), providers: [kind.data],
          ...(model.prefixes === undefined ? {} : { prefixes: model.prefixes }), unavailable: UNSIZED,
        });
        continue;
      }
      groups.set(name, [{ source: { key: kind.data, byTask: true }, model: { ...model, dimensions: model.dimensions } }]);
    }
    let changed = JSON.stringify(unsized) !== JSON.stringify(this.#unsized);
    this.#unsized.splice(0, this.#unsized.length, ...unsized);
    for (const [name, embedder] of [...this.#embedders]) {
      if (!groups.has(name)) { embedder.pool.setMembers([]); this.#embedders.delete(name); changed = true; }
    }
    for (const [name, members] of groups) {
      const first = members[0];
      if (first === undefined) { continue; }
      let embedder = this.#embedders.get(name);
      if (embedder?.fingerprint !== undefined && embedder.fingerprint !== poolFingerprint(first.model)) { embedder.pool.setMembers([]); embedder = undefined; }
      if (embedder === undefined) {
        embedder = new PooledEmbedder(name, first.model, new EmbedPool({
          name, log, backoff: this.#settings.backoff, attempts: this.#settings.attempts, background: this.#settings.background,
          health: (health) => {
            if (health.kind === 'down') this.#options.bus.publish('provider.down', { provider: health.provider, pool: name, error: health.error, until: health.until });
            else this.#options.bus.publish('provider.recovered', { provider: health.provider, pool: name, downFor: health.downFor });
          },
        }));
        this.#embedders.set(name, embedder);
        changed = true;
      }
      if (embedder.serveWith(members, this.#settings, ai)) { changed = true; }
    }
    this.#leftOut.splice(0, this.#leftOut.length, ...leftOut);
    const setting = await this.#options.imageSetting?.() ?? IMAGE_EMBEDDING_DEFAULT;
    const document = this.#serving.document;
    const imageState = resolveImageSpace(setting, candidate(this.#embedders.get(document)), setting.use === 'model' ? candidate(this.#embedders.get(setting.embedder)) : undefined);
    const pairMoved = JSON.stringify(previous) !== JSON.stringify({ choice: this.#choice, serving: this.#serving });
    if (!changed && !spaceMoved && !pairMoved && JSON.stringify(imageState) === JSON.stringify(this.#imageState)) { return; }
    this.#imageState = imageState;
    const active = this.active() !== undefined;
    const images = this.images() !== undefined;
    log.info('index.embedders', {
      embedders: [...this.#embedders.keys()], active, serving: this.#serving.document, building: this.buildingSpace()?.document ?? 'none',
      images: imageState.space === 'none' ? 'none' : `${imageState.space} ${imageState.embedder}`,
    });
    for (const listener of [...this.#listeners]) { listener(); }
    // whether text (and pictures) are searched by meaning is a capability people see (search boxes say it), so they hear of it
    if (active !== wasActive || images !== hadImages || spaceMoved) { this.#options.bus.publish('capabilities.changed', {}); }
  }
}
