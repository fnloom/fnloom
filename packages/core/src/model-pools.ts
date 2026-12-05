/**
 * Model pools (admins' view): every connected instance of provably the same model (one system, the same model id and
 * the same version, Ollama's digest) is one model to the hub, whose chat calls, decisions and picture descriptions are
 * spread over the instances and move to another when one fails (`hub/models/pools.ts`). Embedding pools are the
 * embedder's (`embedders.ts`).
 */
import { z } from 'zod';
import { PoolMemberState } from './embedders.ts';
import { Timestamp } from './primitives.ts';

/** One instance of a model pool. */
export const ModelPoolMemberView = z.object({
  /** The provider that serves it (`ollama/desk`): its calls are model calls of this provider. */
  provider: z.string(),
  /** The system instance it runs on, when an instance owns it. */
  instance: z.string().optional(),
  /** Where its models run, as the provider describes itself. */
  about: z.string().optional(),
  state: PoolMemberState,
  /** Calls running on it now. */
  inFlight: z.number().int().min(0),
  /** Calls it answered, and calls that failed on it, since the hub started. */
  done: z.number().int().min(0),
  failed: z.number().int().min(0),
  /** Measured milliseconds per call (a moving average), absent before its first answer. */
  latency: z.number().min(0).optional(),
  /** When a backed-off instance is tried again. */
  until: Timestamp.optional(),
  lastError: z.string().optional(),
});
export type ModelPoolMemberView = z.infer<typeof ModelPoolMemberView>;

/** A pool: one model of one system at one version, and its instances (two or more). */
export const ModelPoolView = z.object({
  /** Its system and model id (`ollama/qwen3:8b`). */
  pool: z.string(),
  system: z.string(),
  model: z.string(),
  name: z.string().optional(),
  /** The build every instance serves (Ollama's digest). */
  version: z.string().optional(),
  members: z.array(ModelPoolMemberView),
});
export type ModelPoolView = z.infer<typeof ModelPoolView>;
