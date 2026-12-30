/**
 * The gin program runtime's tunables, an `@ayepi/env` slice: how far a program may go when it runs (a code fn, an api
 * fn's request and output programs, an authoring agent's test run) and how much an authoring agent is shown at once.
 */
import { env } from '@ayepi/env';
import { z } from 'zod';

export const programEnv = env({
  /** The longest one program run may take, in milliseconds (fn calls included). */
  FNLOOM_PROGRAM_TIMEOUT: z.coerce.number().int().min(100).default(30_000),
  /**
   * The longest stretch, in milliseconds, one program run holds the thread before it lets other work on the system in
   * (and a deadline or cancel land).
   */
  FNLOOM_PROGRAM_SLICE: z.coerce.number().int().min(1).max(1_000).default(10),
  /** The most fn calls one program run may make. */
  FNLOOM_PROGRAM_MAX_CALLS: z.coerce.number().int().min(0).default(50),
  /** The most complex program accepted (gin's `complexity()`: loops and lambdas cost more). */
  FNLOOM_PROGRAM_MAX_COMPLEXITY: z.coerce.number().int().min(10).default(600),
  /**
   * How long, in milliseconds, a code or api fn's checked program is kept for its next runs by the same person. Each
   * run still reads its callees and types from the hub and reuses the check only when they read the same as when it
   * was made (a fn's payload never changes within a version; what it calls may), so an edit is seen by the next run.
   * 0 checks on every run.
   */
  FNLOOM_PROGRAM_CHECK_CACHE: z.coerce.number().int().min(0).default(600_000),
  /** The checked programs kept for reuse at once (the least recently used go first). */
  FNLOOM_PROGRAM_CHECK_CACHE_SIZE: z.coerce.number().int().min(1).default(256),
  /** The fns one authoring search lists. */
  FNLOOM_PROGRAM_SEARCH_LIMIT: z.coerce.number().int().min(1).max(50).default(8),
  /** The characters of type definitions one load prints before it lists the rest by name. */
  FNLOOM_PROGRAM_TYPE_CHARS: z.coerce.number().int().min(500).default(4_000),
  /** The characters of a result an authoring agent is shown. */
  FNLOOM_PROGRAM_PREVIEW_CHARS: z.coerce.number().int().min(200).default(2_000),
});

/** The program runtime's settings, resolved. */
export type ProgramSettings = ReturnType<typeof programEnv.parse>;

/**
 * How far one program run may go, as a system's config sets it over the machine's `FNLOOM_PROGRAM_TIMEOUT` and
 * `FNLOOM_PROGRAM_MAX_CALLS` (code's and api's configs): each left out keeps the machine's.
 */
export interface ProgramLimitsValue {
  /** The longest one run may take, fn calls included, in milliseconds. */
  readonly timeout?: number | undefined;
  /** The most fn calls one run may make. */
  readonly maxCalls?: number | undefined;
}

/** The machine's program limits (`programEnv`), for a config page to show as what an empty field means. */
export interface ProgramDefaultsValue {
  readonly timeout: number;
  readonly maxCalls: number;
  readonly maxComplexity: number;
}

/** The machine's program limits now. */
export function programDefaults(): ProgramDefaultsValue {
  return { timeout: programEnv.get('FNLOOM_PROGRAM_TIMEOUT'), maxCalls: programEnv.get('FNLOOM_PROGRAM_MAX_CALLS'), maxComplexity: programEnv.get('FNLOOM_PROGRAM_MAX_COMPLEXITY') };
}
