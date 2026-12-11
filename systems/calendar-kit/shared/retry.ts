/**
 * Waiting out a busy calendar service, the same way in both calendar systems: an answer the service marks as "try again"
 * (429, a 5xx, Google's rate-limit 403) is tried again after the wait its `Retry-After` asks for, else after an
 * exponential backoff (1 s, 2 s, 4 s…), a few times, as long as each wait is short enough; otherwise the call fails as
 * busy, saying how long to wait.
 */

/** How a busy service is waited out. */
export interface RetryPolicy {
  /** Tries after the first. */
  readonly retries: number;
  /** The longest wait that is waited out; a longer one fails as busy. */
  readonly maxWait: number;
}

/** The default: two more tries, waiting at most 10 s each. */
export const DEFAULT_RETRY: RetryPolicy = { retries: 2, maxWait: 10_000 };

/** The wait a busy answer asks for, in ms: `Retry-After` in seconds or as a date; undefined without one. */
export function retryAfter(response: Response, now: number): number | undefined {
  const header = response.headers.get('retry-after');
  if (header === null) { return undefined; }
  const seconds = Number(header);
  if (Number.isFinite(seconds)) { return Math.max(0, seconds * 1_000); }
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** The backoff before try `attempt + 1` when the service named no wait: 1 s, 2 s, 4 s… */
export function backoff(attempt: number): number {
  return 1_000 * 2 ** attempt;
}

/** What `sendRetrying` needs. */
export interface Retrying {
  readonly policy: RetryPolicy;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** Whether an answer means "busy, try again" (its body read, for Google's rate-limit 403). */
  readonly busy: (status: number, text: string) => boolean;
  /** The error for a busy service that wasn't waited out, given how long it asked to wait (ms). */
  readonly gaveUp: (status: number, wait: number) => Error;
}

/**
 * Send a request (`send` makes one each time, so a body is sent afresh), trying again while the service is busy, as
 * `Retrying` says. Gives the last answer that was not busy, with its body read.
 */
export async function sendRetrying(send: () => Promise<Response>, retrying: Retrying): Promise<{ response: Response; text: string }> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await send();
    const text = await response.text();
    if (!retrying.busy(response.status, text)) { return { response, text }; }
    const wait = retryAfter(response, retrying.now()) ?? backoff(attempt);
    if (attempt >= retrying.policy.retries || wait > retrying.policy.maxWait) { throw retrying.gaveUp(response.status, wait); }
    await retrying.sleep(wait);
  }
}

/** Sleep on a timer. */
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
