/**
 * Why a model call failed or was stopped, as the run tree, the run details and the model-call pages show it: what went
 * wrong in a word, the provider's status code, what stopped an aborted call, and how long the hub waits before trying
 * the step again. The provider's own words are the call's `error`.
 */
import { z } from 'zod';
import { Duration } from './primitives.ts';

/**
 * What went wrong: `rate-limit` (429) and `overloaded` (529) wait and try again; `connection` (the stream dropped or
 * never connected) and `timeout` try again; `server` (5xx); `refused` (the provider refused the request, 400) and
 * `schema` (it refused a tool's or the answer's schema; the hub fixes the request rather than retry it as it was);
 * `context` (the prompt is bigger than the model takes); `auth` (bad key); `quota` (a spend limit); `ended` (the
 * stream ended before it finished, with no error); `stopped` (an aborted call, `by` says what stopped it); `other`.
 */
export const ModelFailureKind = z.enum(['rate-limit', 'overloaded', 'connection', 'timeout', 'server', 'refused', 'schema', 'context', 'auth', 'quota', 'ended', 'stopped', 'other']);
export type ModelFailureKind = z.infer<typeof ModelFailureKind>;

/** What stopped an aborted call: the person, a newer message that took over, a limit, a lost connection, the hub. */
export const ModelStopper = z.enum(['person', 'newer-message', 'limit', 'connection', 'hub', 'caller']);
export type ModelStopper = z.infer<typeof ModelStopper>;

/** Why a model call failed or was stopped. */
export const ModelCallFailure = z.object({
  kind: ModelFailureKind,
  /** The provider's HTTP status, when it answered with one. */
  status: z.number().int().optional(),
  /** What stopped it, for an aborted call. */
  by: ModelStopper.optional(),
  /** How long the hub waits before it tries the step again (rate limits, overload, a dropped stream). */
  retryIn: Duration.optional(),
});
export type ModelCallFailure = z.infer<typeof ModelCallFailure>;

/** The words for what stopped a call ("a newer message"). */
export const STOPPER_WORDS: Record<ModelStopper, string> = {
  person: 'stopped by the person', 'newer-message': 'a newer message took over', limit: 'stopped by a limit', connection: 'the connection was lost', hub: 'the hub was stopping',
  caller: 'stopped by its caller',
};

/** The words for what went wrong ("rate limited"). */
export const FAILURE_WORDS: Record<ModelFailureKind, string> = {
  'rate-limit': 'rate limited', overloaded: 'provider overloaded', connection: 'connection dropped', timeout: 'timed out', server: 'provider error', refused: 'request refused',
  schema: 'schema refused', context: 'prompt too long', auth: 'key refused', quota: 'spend limit reached', ended: 'ended early', stopped: 'stopped', other: 'failed',
};

/** A failure in a few words: "429 · rate limited · retrying in 12s", "stopped · a newer message took over". */
export function failureLine(failure: ModelCallFailure): string {
  const parts: string[] = [];
  if (failure.status !== undefined) parts.push(String(failure.status));
  parts.push(failure.kind === 'stopped' && failure.by !== undefined ? STOPPER_WORDS[failure.by] : FAILURE_WORDS[failure.kind]);
  if (failure.retryIn !== undefined) parts.push(`retrying in ${Math.max(1, Math.round(failure.retryIn / 1_000))}s`);
  return parts.join(' · ');
}
