/**
 * Why a model call failed or was stopped, read from what the provider threw (aeye's provider errors and the SDKs'
 * under them) or from what aborted it: the `ModelCallFailure` its records keep, the provider's words, and whether the
 * step is worth trying again after a wait (a rate limit, an overloaded provider, a dropped stream), which the agent
 * loop does instead of failing the run (`transientDelay`).
 */
import { durationWords, FAILURE_WORDS, type ModelCallFailure, type ModelFailureKind, type ModelStopper } from '@fnloom/core';
import { RunStopped } from './errors.ts';

/** The most a provider's own wait (`retry-after`) is waited before the hub tries again. */
export const MAX_RETRY_WAIT = 60_000;


/** A thrown value's fields, read loosely (provider errors carry `status`, `retryAfter` and a `cause`). */
interface Loose {
  readonly name?: unknown;
  readonly message?: unknown;
  readonly status?: unknown;
  readonly code?: unknown;
  readonly retryAfter?: unknown;
  readonly cause?: unknown;
}

/** The error and its causes, outermost first (at most a few deep). */
function chain(error: unknown): Loose[] {
  const out: Loose[] = [];
  let at: unknown = error;
  while (typeof at === 'object' && at !== null && out.length < 5) {
    const link: Loose = at;
    out.push(link);
    at = link.cause;
  }
  return out;
}

/** The provider's HTTP status, from the error or one of its causes. */
export function statusOf(error: unknown): number | undefined {
  for (const link of chain(error)) if (typeof link.status === 'number' && link.status > 0) return link.status;
  return undefined;
}

/** aeye's errors about a person's ChatGPT plan, which say what to do about it, unlike OpenAI's own words under them. */
const PLAN_ERRORS: ReadonlySet<unknown> = new Set(['ChatGPTPlanError', 'ChatGPTAuthError']);

/** The provider's words: the innermost message that says more than aeye's wrapper ("Chat streaming failed"). */
export function providerMessage(error: unknown): string {
  const plan = chain(error).find((link) => PLAN_ERRORS.has(link.name));
  if (typeof plan?.message === 'string') return plan.message.replace(/^\[chatgpt\]\s*/, '');
  const messages = chain(error).flatMap((link) => (typeof link.message === 'string' && link.message !== '' ? [link.message] : []));
  if (messages.length === 0) return typeof error === 'string' ? error : 'the call failed';
  // the API's own words are the deepest; a wrapper's prefix ("[anthropic] ") goes
  return (messages.at(-1) ?? '').replace(/^\[[\w-]+\]\s*/, '').trim() || 'the call failed';
}

/** Whether an error says the connection or the stream was lost. */
function lostConnection(links: readonly Loose[]): boolean {
  return links.some((link) => {
    const name = typeof link.name === 'string' ? link.name : '';
    const code = typeof link.code === 'string' ? link.code : '';
    const message = typeof link.message === 'string' ? link.message : '';
    return /Connection|Socket|Network|FetchError/i.test(name) || /^(ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|UND_ERR_SOCKET|ENOTFOUND)$/.test(code)
      || /terminated|socket hang up|stream (?:ended|closed|dropped)|premature close|network|ECONNRESET|connection (?:reset|closed|lost|error)/i.test(message);
  });
}

/** What went wrong, in the hub's terms. */
export function failureKind(error: unknown): ModelFailureKind {
  const links = chain(error);
  const names = links.map((link) => (typeof link.name === 'string' ? link.name : ''));
  const status = statusOf(error);
  const text = links.map((link) => (typeof link.message === 'string' ? link.message : '')).join(' ');
  // a used-up ChatGPT plan answers 429, which a minute's wait doesn't help
  if (links.some((link) => link.code === 'subscription_sharing_usage_limit_exceeded')) return 'quota';
  if (links.some((link) => link.name === 'ChatGPTAuthError' && Reflect.get(link, 'signInNeeded') === true)) return 'auth';
  if (names.includes('SchemaRejectedError')) return 'schema';
  if (names.includes('ContextWindowError')) return 'context';
  if (names.includes('ProviderAuthError') || status === 401 || status === 403) return 'auth';
  if (names.includes('ProviderQuotaError')) return 'quota';
  if (status === 529 || /overloaded/i.test(text)) return 'overloaded';
  if (names.some((name) => /RateLimit/.test(name)) || status === 429) return 'rate-limit';
  if (names.some((name) => /Timeout/.test(name)) || status === 408) return 'timeout';
  if (names.includes('AbortError') || names.includes('APIUserAbortError')) return 'stopped';
  if (lostConnection(links)) return 'connection';
  if (status !== undefined && status >= 500) return 'server';
  if (status === 400 || status === 404 || status === 413 || status === 422) return 'refused';
  return 'other';
}

/** The kinds worth trying the same step again after a wait. */
const TRANSIENT: ReadonlySet<ModelFailureKind> = new Set(['rate-limit', 'overloaded', 'connection', 'timeout', 'server']);

/** Whether a failure of this kind is worth trying the step again (the request was fine; the provider or the line wasn't). */
export function isTransient(kind: ModelFailureKind): boolean {
  return TRANSIENT.has(kind);
}

/**
 * How long to wait before trying a step again after its `failed`th failed try (1 after the first): what the provider
 * asked for (`retryAfter`, seconds), capped at a minute, else `first` (`FNLOOM_LLM_RETRY_WAIT`), four times longer
 * after each failed try.
 */
export function retryWait(error: unknown, failed: number, first: number): number {
  for (const link of chain(error)) {
    if (typeof link.retryAfter === 'number' && Number.isFinite(link.retryAfter) && link.retryAfter >= 0) return Math.min(MAX_RETRY_WAIT, Math.round(link.retryAfter * 1_000));
  }
  return Math.min(MAX_RETRY_WAIT, first * 4 ** Math.max(0, failed - 1));
}

/** A step to be tried again after `wait` ms: its model call failed for a passing reason (`isTransient`). */
export class StepRetry extends Error {
  override readonly name = 'StepRetry';
  readonly wait: number;

  constructor(wait: number, why: string) {
    super(`the model call failed (${why}); trying again in ${Math.max(1, Math.round(wait / 1_000))}s`);
    this.wait = wait;
  }
}

/**
 * A chat model call the stream guard stopped because the model went quiet (`stream-guard.ts`): it sent nothing at all
 * for the first-token wait (`first`), or nothing more for the gap (`gap`). Its name says timeout, so it is a passing
 * failure (`failureKind` → `timeout`): the step is tried again at most `retries` more times, then the run fails with
 * `message`, which tells the person what to do.
 */
export class ModelStreamTimeout extends Error {
  override readonly name = 'ModelStreamTimeout';
  readonly phase: 'first' | 'gap';
  readonly waited: number;
  readonly retries: number;
  /** The few words the chat shows while the step waits to be tried again. */
  readonly short: string;

  constructor(phase: 'first' | 'gap', waited: number, retries: number) {
    const time = durationWords(waited);
    const short = phase === 'first' ? `The model didn't answer in ${time}` : `The model stopped sending for ${time}`;
    super(`${short}, so the hub stopped waiting. Try again, or pick another model for this chat.`);
    this.phase = phase;
    this.waited = waited;
    this.retries = retries;
    this.short = short;
  }
}

/** What the agent's status says while a step waits to be tried again: "Rate limited (429): trying again in 12s". */
export function retryNote(failure: ModelCallFailure): string {
  const words = FAILURE_WORDS[failure.kind];
  const seconds = Math.max(1, Math.round((failure.retryIn ?? 0) / 1_000));
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}${failure.status === undefined ? '' : ` (${failure.status})`}: trying again in ${seconds}s`;
}

/** Whether a progress message is a `retryNote`, cleared when the step is tried. */
export function isRetryNote(message: string | undefined): boolean {
  return message !== undefined && / trying again in \d+s$/.test(message);
}

/** What stopped an aborted call, from its signal's reason (the agent's `interrupted`, `cancel`, `pause`, `timeout`, …). */
export function stopperOf(reason: unknown): ModelStopper {
  if (reason instanceof RunStopped) return 'person';
  const name = typeof reason === 'object' && reason !== null && 'name' in reason && typeof reason.name === 'string' ? reason.name : '';
  const text = typeof reason === 'string' ? reason : name;
  if (text === 'interrupted') return 'newer-message';
  if (text === 'cancel' || text === 'pause' || text === 'RunStopped') return 'person';
  if (text === 'timeout' || /TimedOut|Timeout|Deadline|Budget|Limit/i.test(text)) return 'limit';
  if (/HubStopping/.test(text)) return 'hub';
  if (/Connection|Disconnected/i.test(text)) return 'connection';
  return 'caller';
}

/** A failed call's record: the provider's words and the failure, with `retryIn` when the step is tried again. */
export function failureOf(error: unknown, retryIn?: number): { readonly error: string; readonly failure: ModelCallFailure } {
  const kind = failureKind(error);
  const status = statusOf(error);
  return { error: providerMessage(error), failure: { kind, ...(status === undefined ? {} : { status }), ...(retryIn === undefined ? {} : { retryIn }) } };
}
