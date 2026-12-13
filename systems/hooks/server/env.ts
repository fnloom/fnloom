/**
 * The hooks system's tunables, an `@ayepi/env` slice. Its limits (chain depth, rates, spend, approvals, how long
 * firings are kept) are the config an admin sets in the hub (`Limits`), not env; these are how the engine itself
 * behaves.
 */
import { env } from '@ayepi/env';
import { systemFields, systemState } from '@fnloom/sdk/server';
import { z } from 'zod';

const MINUTE = 60_000;

export const hooksEnv = env({
  ...systemFields(),
  /** How often the engine looks for windows that are due and firings waiting to start, in milliseconds. */
  HOOKS_POLL: z.coerce.number().int().min(10).default(1_000),
  /** How long the engine waits before trying again to start a firing while the hub can't be reached, in milliseconds. */
  HOOKS_RETRY: z.coerce.number().int().min(10).default(30_000),
  /** Failed firings in a row after which a hook pauses itself and its owner is told. */
  HOOKS_BREAK_FAILURES: z.coerce.number().int().min(1).default(5),
  /** Hours in a row a hook hits its rate cap after which it pauses itself. */
  HOOKS_BREAK_THROTTLED_HOURS: z.coerce.number().int().min(1).default(3),
  /** A firing still running with no run of it left in this process (the system restarted) is failed after this, in milliseconds. */
  HOOKS_LOST_AFTER: z.coerce.number().int().min(MINUTE).default(26 * 60 * MINUTE),
}).add(systemState('hooks'));

/** The hooks system's settings, resolved. */
export type HooksSettings = ReturnType<typeof hooksEnv.parse>;
