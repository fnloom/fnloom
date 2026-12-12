/**
 * The execution module's errors. Each carries what its handler needs (a `FnError` to hand back, a wait before trying
 * again), and `causeOf` finds one inside a wrapper (aeye wraps errors thrown by hooks in its own).
 */
import { messageOf, type BudgetId, type ErrorClass, type FnError, type RunControlAction } from '@fnloom/core';
import type { UnconnectedKey } from '../connections/index.ts';

/** Make a `FnError`. */
export function fnError(errorClass: ErrorClass, message: string, code?: string): FnError {
  return code === undefined ? { class: errorClass, message } : { class: errorClass, message, code };
}

/**
 * A call to a key that signs in, which the caller has no connection to: what the system would fail it with
 * (`not-connected`), with the connect page's link to say and to show.
 */
export function notConnected(key: UnconnectedKey): FnError {
  const message = key.shared
    ? `${key.label} has no sign-in yet: an admin sets it for everyone at ${key.link}`
    : `Connect to ${key.label} first, at ${key.link}`;
  return { class: 'caller', message, code: 'not-connected', data: { system: key.system, key: key.key, link: key.link } };
}

/**
 * A call that named one of the person's accounts (`FnDecl.connectAccount`) they have none of: a caller problem, with
 * the accounts they may name, so the model can call again with one of them (or none, for the default).
 */
export function noAccount(fn: string, gate: { readonly page: string; readonly named: string; readonly accounts: readonly string[] }): FnError {
  const have = gate.accounts.length === 0 ? 'no accounts connected yet' : `these accounts: ${gate.accounts.join(', ')}`;
  return {
    class: 'caller', code: 'unknown-account', data: { accounts: [...gate.accounts] },
    message: `${fn} acts as one of your accounts, and "${gate.named}" isn't one of them. You have ${have}. Name one of those, or leave the account out for your default; more are added on the ${gate.page} page.`,
  };
}

/** A run could not be started: the fn is unknown, unavailable, not a declared dep, or its args don't fit. */
export class RunRefused extends Error {
  override readonly name = 'RunRefused';
  readonly error: FnError;

  constructor(error: FnError) {
    super(error.message);
    this.error = error;
  }
}

/** A run's saved result could not be updated (`RunService.updateResult`): no such run, not done, or a value its type refuses. */
export class ResultUpdateRefused extends Error {
  override readonly name = 'ResultUpdateRefused';
  /** `not-found`, `not-done` or `invalid`. */
  readonly code: 'not-found' | 'not-done' | 'invalid';

  constructor(code: 'not-found' | 'not-done' | 'invalid', message: string) {
    super(message);
    this.code = code;
  }
}

/** An LLM call would take a budget over. `wait` is set when the budget's rule says to wait for its window. */
export class BudgetRefused extends Error {
  override readonly name = 'BudgetRefused';
  readonly budget: BudgetId;
  readonly wait: number | undefined;
  /** Which of the budget's limits refused it (its spend, tokens or model calls); undefined when not known. */
  readonly limit: 'cost' | 'tokens' | 'calls' | undefined;

  constructor(reason: string, budget: BudgetId, wait?: number, limit?: 'cost' | 'tokens' | 'calls') {
    super(reason);
    this.budget = budget;
    this.wait = wait;
    this.limit = limit;
  }
}

/** Too many LLM calls started on a model (or in all) in the current window; try again after `retryAfter`. */
export class LlmRateLimited extends Error {
  override readonly name = 'LlmRateLimited';
  readonly retryAfter: number;

  constructor(key: string, retryAfter: number) {
    super(`LLM calls on ${key} are rate-limited for ${retryAfter} ms`);
    this.retryAfter = retryAfter;
  }
}

/** The hub AI's hooks stopped a call that was only estimated (`HubCallContext.estimating`): nothing was sent. */
export class EstimateTaken extends Error {
  override readonly name = 'EstimateTaken';

  constructor() {
    super('only estimated: nothing was sent');
  }
}

/** A run was cancelled or paused while an executor was working on it. */
export class RunStopped extends Error {
  override readonly name = 'RunStopped';
  readonly how: RunControlAction;

  constructor(how: RunControlAction) {
    super(how === 'cancel' ? 'the run was cancelled' : 'the run was paused');
    this.how = how;
  }
}

/** A run's deadline passed and the hub stopped it; it settles with `error`. */
export class RunTimedOut extends Error {
  override readonly name = 'RunTimedOut';
  readonly error: FnError;

  constructor(error: FnError) {
    super(error.message);
    this.error = error;
  }
}

/** The hub is shutting down: work in flight stops and is picked up again after the restart. */
export class HubStopping extends Error {
  override readonly name = 'HubStopping';

  constructor() {
    super('the hub is shutting down');
  }
}

/** The first error of a class in an error's `cause` chain (the error itself included). */
export function causeOf<E extends Error>(error: unknown, type: abstract new (...args: never[]) => E): E | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    if (current instanceof type) return current;
    seen.add(current);
    current = current.cause;
  }
  return undefined;
}

/** The message of anything thrown (one definition, in `@fnloom/core`). */
export { messageOf };
