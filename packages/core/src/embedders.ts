/**
 * The embedder setting (admins): which embedding models the index uses, `document` for what is stored and `query` for
 * what is searched for, in one vector space. It is one `hubOptions` row (`embedder`); without it the env pair
 * (`FNLOOM_EMBEDDER_DOCUMENT`, `FNLOOM_EMBEDDER_QUERY`) is used, so env is only the first-start default.
 *
 * The index serves one space (the document embedder's name, persisted as `hubOptions['indexSpace']`) and, when the
 * setting names another document embedder, builds the new one in the background (every item embedded again) while
 * search keeps reading the served one; once nothing waits there it is served and the old one is dropped.
 *
 * An embedder may be a **pool**: several instances serving provably the same model (one system, same model id,
 * dimensions, prefixes and version), whose work the hub spreads across them (`hub/index/pool.ts`).
 */
import { z } from 'zod';
import { EmbedderAbilities } from './image-embeddings.ts';
import { ActorId, QualifiedName, Timestamp } from './primitives.ts';
import { EmbedPrefixes } from './system-providers.ts';

/** The pair the index embeds with. */
export const EmbedderChoice = z.object({ document: QualifiedName, query: QualifiedName });
export type EmbedderChoice = z.infer<typeof EmbedderChoice>;

/** The stored space the index serves search from: the document and query embedders it was built with. */
export const IndexSpace = EmbedderChoice;
export type IndexSpace = z.infer<typeof IndexSpace>;

/** Where one pool instance is: taking work, backed off after a failure, or trying one batch after its wait. */
export const POOL_MEMBER_STATES = ['up', 'down', 'probing'] as const;
export const PoolMemberState = z.enum(POOL_MEMBER_STATES);
export type PoolMemberState = z.infer<typeof PoolMemberState>;

/** One instance of a pool, as the admin page shows it. */
export const PoolMemberStatus = z.object({
  /** The provider that serves it (`ollama/desk`): its embed calls are model calls of this provider. */
  provider: z.string(),
  state: PoolMemberState,
  /** Inputs it embedded, and batches that failed, since the hub started. */
  done: z.number().int().min(0),
  failed: z.number().int().min(0),
  /** Batches running on it now, and how many it takes at once. */
  inFlight: z.number().int().min(0),
  concurrency: z.number().int().min(1),
  maxBatch: z.number().int().min(1),
  /** Measured inputs per second (a moving average), absent before its first batch. */
  throughput: z.number().min(0).optional(),
  /** Measured milliseconds per batch (a moving average). */
  latency: z.number().min(0).optional(),
  /** When a backed-off instance is tried again. */
  until: Timestamp.optional(),
  lastError: z.string().optional(),
});
export type PoolMemberStatus = z.infer<typeof PoolMemberStatus>;

/** A pool's instances and its queues: the inputs waiting in each lane (`EmbedLane`). */
export const PoolStatus = z.object({
  embedder: QualifiedName,
  members: z.array(PoolMemberStatus),
  queued: z.object({ chat: z.number().int().min(0), 'chat-work': z.number().int().min(0), background: z.number().int().min(0) }),
});
export type PoolStatus = z.infer<typeof PoolStatus>;

/** An embedder an admin may pick, and why not when it can't be. */
export const EmbedderOption = EmbedderAbilities.extend({
  embedder: QualifiedName,
  name: z.string(),
  /** Numbers in each vector; 0 when unknown (then it is `unavailable`). */
  dimensions: z.number().int().min(0),
  /** The providers serving it (more than one: a pool). */
  providers: z.array(z.string()),
  prefixes: EmbedPrefixes.optional(),
  space: z.string().optional(),
  version: z.string().optional(),
  /** Why it can't be picked (it embeds no text; aeye doesn't say its vector size); absent when it can. */
  unavailable: z.string().optional(),
});
export type EmbedderOption = z.infer<typeof EmbedderOption>;

/** A model that would be an embedder but can't be, and why (an instance left out of a pool, a configured provider's model). */
export const EmbedderLeftOut = z.object({ embedder: z.string(), provider: z.string(), reason: z.string() });
export type EmbedderLeftOut = z.infer<typeof EmbedderLeftOut>;

/** The space being built: its embedders and how far it has got. */
export const IndexBuild = z.object({
  space: EmbedderChoice,
  items: z.number().int().min(0),
  pending: z.number().int().min(0),
  startedAt: Timestamp.optional(),
});
export type IndexBuild = z.infer<typeof IndexBuild>;

/** The embedder setting for the admin page. */
export const EmbedderView = z.object({
  value: EmbedderChoice,
  from: z.enum(['setting', 'env']),
  setBy: ActorId.optional(),
  updatedAt: Timestamp.optional(),
  /** Every connected embedder, pickable or not. */
  options: z.array(EmbedderOption),
  leftOut: z.array(EmbedderLeftOut),
  /** The space search reads now; absent before anything was indexed with meaning. */
  serving: EmbedderChoice.optional(),
  /** Whether the served pair is connected now (search by meaning works). */
  meaning: z.boolean(),
  building: IndexBuild.optional(),
  /** Why the chosen pair isn't in use, when it isn't. */
  problem: z.string().optional(),
  pools: z.array(PoolStatus),
});
export type EmbedderView = z.infer<typeof EmbedderView>;

/** A candidate as `embedderPairProblem` reads it. */
export interface EmbedderCandidate {
  readonly embedder: string;
  readonly dimensions: number;
  readonly text: boolean;
  readonly space?: string | undefined;
  readonly unavailable?: string | undefined;
}

/**
 * Why a document and query embedder can't be the index's pair, or undefined when they can: both connected, both
 * embedding text, and one space (the same embedder, or two that name one `space` with the same dimensions).
 */
export function embedderPairProblem(choice: EmbedderChoice, options: readonly EmbedderCandidate[]): string | undefined {
  const document = options.find((o) => o.embedder === choice.document);
  const query = options.find((o) => o.embedder === choice.query);
  if (document === undefined) return `${choice.document} is not connected.`;
  if (query === undefined) return `${choice.query} is not connected.`;
  for (const one of [document, query]) {
    if (one.unavailable !== undefined) return `${one.embedder}: ${one.unavailable}`;
    if (!one.text) return `${one.embedder} doesn't embed text.`;
  }
  if (document.embedder === query.embedder) return undefined;
  if (document.dimensions !== query.dimensions) return `${document.embedder} gives ${document.dimensions} numbers and ${query.embedder} ${query.dimensions}: they aren't one space.`;
  if (document.space === undefined || document.space !== query.space) return `${document.embedder} and ${query.embedder} don't declare the same vector space: pick one model for both.`;
  return undefined;
}
