/**
 * Why a model call failed (`failures.ts`): the kind read from the provider's error and its causes, the provider's own
 * words, the status, how long to wait before trying again, the status note while waiting, and what stopped an aborted
 * call.
 */
import type { ModelFailureKind } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { RunStopped } from './errors.ts';
import { failureKind, failureOf, isRetryNote, isTransient, MAX_RETRY_WAIT, providerMessage, retryNote, retryWait, statusOf, StepRetry, stopperOf } from './failures.ts';

/** A provider error: an Error with a name and the fields providers add. */
function providerError(message: string, fields: { name?: string; status?: number; code?: string; retryAfter?: number; cause?: unknown } = {}): Error {
  const error = new Error(message, fields.cause === undefined ? undefined : { cause: fields.cause });
  if (fields.name !== undefined) error.name = fields.name;
  return Object.assign(error, {
    ...(fields.status === undefined ? {} : { status: fields.status }), ...(fields.code === undefined ? {} : { code: fields.code }),
    ...(fields.retryAfter === undefined ? {} : { retryAfter: fields.retryAfter }),
  });
}

describe('the kind of a failure', () => {
  it('reads aeye’s named errors', () => {
    expect(failureKind(providerError('bad schema', { name: 'SchemaRejectedError' }))).toBe('schema');
    expect(failureKind(providerError('too long', { name: 'ContextWindowError' }))).toBe('context');
    expect(failureKind(providerError('no key', { name: 'ProviderAuthError' }))).toBe('auth');
    expect(failureKind(providerError('out of credit', { name: 'ProviderQuotaError' }))).toBe('quota');
    expect(failureKind(providerError('slow down', { name: 'ProviderRateLimitError' }))).toBe('rate-limit');
    expect(failureKind(providerError('too slow', { name: 'RequestTimeoutError' }))).toBe('timeout');
    expect(failureKind(providerError('stopped', { name: 'AbortError' }))).toBe('stopped');
    expect(failureKind(providerError('stopped', { name: 'APIUserAbortError' }))).toBe('stopped');
  });

  it('reads the HTTP status, from the error or one of its causes', () => {
    const wrapped = (status: number) => providerError('Chat streaming failed', { cause: providerError('inner', { status }) });
    expect(failureKind(wrapped(401))).toBe('auth');
    expect(failureKind(wrapped(403))).toBe('auth');
    expect(failureKind(wrapped(529))).toBe('overloaded');
    expect(failureKind(wrapped(429))).toBe('rate-limit');
    expect(failureKind(wrapped(408))).toBe('timeout');
    expect(failureKind(wrapped(500))).toBe('server');
    expect(failureKind(wrapped(503))).toBe('server');
    for (const status of [400, 404, 413, 422]) expect(failureKind(wrapped(status))).toBe('refused');
    expect(failureKind(wrapped(418))).toBe('other');
    expect(statusOf(wrapped(429))).toBe(429);
    expect(statusOf(providerError('no status', { status: 0 }))).toBeUndefined();
  });

  it('reads an overloaded provider from its words', () => {
    expect(failureKind(providerError('Anthropic is Overloaded right now'))).toBe('overloaded');
  });

  it('reads a lost connection from the error’s name, code or words', () => {
    expect(failureKind(providerError('x', { name: 'SocketError' }))).toBe('connection');
    expect(failureKind(providerError('x', { name: 'FetchError' }))).toBe('connection');
    expect(failureKind(providerError('x', { code: 'ECONNRESET' }))).toBe('connection');
    expect(failureKind(providerError('x', { code: 'UND_ERR_SOCKET' }))).toBe('connection');
    expect(failureKind(providerError('socket hang up'))).toBe('connection');
    expect(failureKind(providerError('the stream ended early'))).toBe('connection');
    expect(failureKind(providerError('premature close'))).toBe('connection');
    expect(failureKind(providerError('x', { code: 'E_OTHER' }))).toBe('other');
  });

  it('reads a thrown value that isn’t an error as other', () => {
    expect(failureKind('just words')).toBe('other');
    expect(failureKind(undefined)).toBe('other');
    expect(statusOf(42)).toBeUndefined();
  });
});

describe('the provider’s words', () => {
  it('are the innermost message, without a wrapper’s provider prefix', () => {
    const error = providerError('Chat streaming failed', { cause: providerError('[anthropic] prompt is too long') });
    expect(providerMessage(error)).toBe('prompt is too long');
  });

  it('are the thrown text itself when it isn’t an error, and a plain fallback otherwise', () => {
    expect(providerMessage('quota gone')).toBe('quota gone');
    expect(providerMessage(undefined)).toBe('the call failed');
    expect(providerMessage({ message: '' })).toBe('the call failed');
    expect(providerMessage(providerError('[openai]   '))).toBe('the call failed');
  });

  it('go with the kind and status into a call’s record, with when it is tried again', () => {
    const error = providerError('slow down', { status: 429 });
    expect(failureOf(error, 4_000)).toEqual({ error: 'slow down', failure: { kind: 'rate-limit', status: 429, retryIn: 4_000 } });
    expect(failureOf(providerError('broken'))).toEqual({ error: 'broken', failure: { kind: 'other' } });
  });
});

describe('trying a step again', () => {
  it('only for the kinds that pass', () => {
    const passing: ModelFailureKind[] = ['rate-limit', 'overloaded', 'connection', 'timeout', 'server'];
    expect(passing.every((kind) => isTransient(kind))).toBe(true);
    expect(isTransient('auth')).toBe(false);
    expect(isTransient('refused')).toBe(false);
  });

  it('waits what the provider asked for, capped, else four times longer after each failed try', () => {
    expect(retryWait(providerError('x', { cause: providerError('y', { retryAfter: 2.5 }) }), 1, 1_000)).toBe(2_500);
    expect(retryWait(providerError('x', { retryAfter: 600 }), 1, 1_000)).toBe(MAX_RETRY_WAIT);
    expect(retryWait(providerError('x', { retryAfter: -1 }), 1, 1_000)).toBe(1_000);
    expect(retryWait(providerError('x'), 0, 1_000)).toBe(1_000);
    expect(retryWait(providerError('x'), 2, 1_000)).toBe(4_000);
    expect(retryWait(providerError('x'), 3, 1_000)).toBe(16_000);
    expect(retryWait(providerError('x'), 9, 1_000)).toBe(MAX_RETRY_WAIT);
  });

  it('carries its wait, and says it in whole seconds, at least one', () => {
    const retry = new StepRetry(12_400, 'rate limited');
    expect(retry).toBeInstanceOf(Error);
    expect(retry.name).toBe('StepRetry');
    expect(retry.wait).toBe(12_400);
    expect(retry.message).toBe('the model call failed (rate limited); trying again in 12s');
    expect(new StepRetry(100, 'dropped').message).toContain('trying again in 1s');
  });

  it('says why and when in the status note, which is known as one', () => {
    const note = retryNote({ kind: 'rate-limit', status: 429, retryIn: 12_000 });
    expect(note).toMatch(/^[A-Z].* \(429\): trying again in 12s$/);
    const bare = retryNote({ kind: 'connection' });
    expect(bare).toMatch(/: trying again in 1s$/);
    expect(bare).not.toContain('(');
    expect(isRetryNote(note)).toBe(true);
    expect(isRetryNote('Reading files')).toBe(false);
    expect(isRetryNote(undefined)).toBe(false);
  });
});

describe('what stopped an aborted call', () => {
  it('reads the signal’s reason', () => {
    expect(stopperOf(new RunStopped('cancel'))).toBe('person');
    expect(stopperOf('interrupted')).toBe('newer-message');
    expect(stopperOf('cancel')).toBe('person');
    expect(stopperOf('pause')).toBe('person');
    expect(stopperOf({ name: 'RunStopped' })).toBe('person');
    expect(stopperOf('timeout')).toBe('limit');
    expect(stopperOf({ name: 'TurnTimedOut' })).toBe('limit');
    expect(stopperOf({ name: 'BudgetExceeded' })).toBe('limit');
    expect(stopperOf({ name: 'HubStopping' })).toBe('hub');
    expect(stopperOf({ name: 'SystemDisconnected' })).toBe('connection');
    expect(stopperOf({ name: 3 })).toBe('caller');
    expect(stopperOf(undefined)).toBe('caller');
  });
});
