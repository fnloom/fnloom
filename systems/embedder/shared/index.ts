/**
 * The embedder system's contract: product's EmbeddingGemma-300m service (768 dimensions) as an aeye provider, `gemma`,
 * with two embedding models in one vector space. `document` embeds what the hub stores; `query` embeds what it searches
 * for (the service adds EmbeddingGemma's task prefix for each). The hub's index embeds with them as `embedder/document`
 * and `embedder/query`, as it does with any system's embedding models. The service's wire shapes are zod schemas here,
 * so the client and its tests share one source of truth.
 */
import type { ProviderModelDecl } from '@fnloom/core';
import { EmbedLane, type Infer, action, g, provider, system } from '@fnloom/sdk';
import { z } from 'zod';

/** EmbeddingGemma-300m's vector size. */
export const GEMMA_DIMENSIONS = 768;
/** About 2048 tokens of input; the service truncates longer text at a token boundary. */
export const GEMMA_MAX_INPUT = 8_000;
/** EmbeddingGemma's window, in tokens. */
export const GEMMA_WINDOW = 2_048;

/** The service's tasks, as the provider's models: `document` for what is stored, `query` for what is searched. */
export const GemmaTask = z.enum(['document', 'query']);
export type GemmaTask = z.infer<typeof GemmaTask>;

/** The vector space both models embed into. */
export const GEMMA_SPACE = 'embeddinggemma-300m';

/** One of the provider's embedding models: local and free, 768 dimensions. */
function gemmaModel(task: GemmaTask): ProviderModelDecl {
  return {
    id: task, name: `EmbeddingGemma (${task}s)`, capabilities: ['embedding'], contextWindow: GEMMA_WINDOW, dimensions: GEMMA_DIMENSIONS, maxInput: GEMMA_MAX_INPUT,
    pricing: { input: 0, output: 0 }, caching: false,
    // the two tasks are one model, so one vector space: either may be the index's document or query embedder (the service adds the prefixes)
    space: GEMMA_SPACE,
  };
}

/** What the config page's `check_service` learns about a service at an address. */
export const ServiceCheck = g.obj({
  url: g.field(g.text(), { docs: 'The address checked.' }),
  state: g.field(g.enum(['ready', 'loading', 'unreachable', 'wrong']), {
    docs: 'ready: EmbeddingGemma answers; loading: it answers but its model is still loading; unreachable: nothing answered; wrong: something answered that is not the EmbeddingGemma service.',
  }),
  model: g.optional(g.text()),
  device: g.field(g.optional(g.text()), { docs: 'Where the model runs: cuda (a graphics card), mps (Apple silicon) or cpu.' }),
  dim: g.field(g.optional(g.num({ min: 0, whole: true })), { docs: 'Numbers per vector (768 for EmbeddingGemma).' }),
  maxBatch: g.field(g.optional(g.num({ min: 0, whole: true })), { docs: 'The most texts it takes in one request.' }),
  problem: g.field(g.optional(g.text()), { docs: 'What went wrong, in words.' }),
});
export type ServiceCheckValue = Infer<typeof ServiceCheck>;

/** The embedder system's contract. */
export const embedderSystem = system('embedder', {
  description: 'Text embeddings from the local EmbeddingGemma service.',
  about: 'Turns text into numbers (embeddings) for the hub\'s search by meaning, on a local EmbeddingGemma service. It has no fns for the chat to call and no fn kinds; it works behind hub/fns_search and the resource search. Nothing to reach for.',
  grants: { hub: [] },
  // its config page (client/EmbedderConfig.vue): where the service is, with a check that asks it what it runs
  configComponent: { component: 'EmbedderConfig', mode: 'replace', actions: ['check_service'] },
}).with({
  config: g.obj({
    // the service's base URL; when absent, the system's FNLOOM_EMBEDDER_URL (default http://127.0.0.1:8760)
    url: g.field(g.optional(g.text({ pattern: '^https?://' })), { docs: 'The EmbeddingGemma service, `http://127.0.0.1:8760`. Leave empty for the system\'s default.' }),
  }),
  // the config page's check (`configComponent.actions`): sent by an admin, before the system has a config
  actions: {
    check_service: action({
      description: 'Ask the EmbeddingGemma service at an address (the system\'s default when `url` is null) whether it answers, and what it runs: model, device, vector size and batch size.',
      input: g.obj({ url: g.field(g.nullable(g.text()), { docs: 'The address to check; null checks the system\'s default (FNLOOM_EMBEDDER_URL).' }) }),
      returns: ServiceCheck,
    }),
  },
  providers: {
    gemma: provider({ description: 'EmbeddingGemma-300m on the local service: documents and queries in one 768-number space.', models: GemmaTask.options.map(gemmaModel) }),
  },
});

/** The embedder contract's type. */
export type EmbedderContract = typeof embedderSystem;

/** `POST /embed` request (see product/services/embedder/README.md). */
export const GemmaEmbedRequest = z.object({
  texts: z.array(z.string()).min(1),
  task: GemmaTask,
  normalize: z.boolean(),
  truncate: z.boolean(),
  /** Who waits (chat, chat-work, background): the service serves its queue in that order; a missing lane is background. */
  lane: EmbedLane.optional(),
});
export type GemmaEmbedRequest = z.infer<typeof GemmaEmbedRequest>;

/** `POST /embed` response. Every vector has `dim` numbers. */
export const GemmaEmbedResponse = z.object({
  embeddings: z.array(z.array(z.number())),
  dim: z.number().int(),
  model: z.string(),
  task: GemmaTask,
  truncated_count: z.number().int().min(0),
});
export type GemmaEmbedResponse = z.infer<typeof GemmaEmbedResponse>;

/** `GET /health` response. */
export const GemmaHealth = z.object({ status: z.enum(['ok', 'loading']), model: z.string(), dim: z.number().int(), device: z.string().optional() });
export type GemmaHealth = z.infer<typeof GemmaHealth>;

/** `GET /info` response: the parts the client sizes its batches by. */
export const GemmaInfo = z.object({ model: z.string(), dim: z.number().int(), max_batch: z.number().int().min(1), device: z.string().optional() });
export type GemmaInfo = z.infer<typeof GemmaInfo>;
