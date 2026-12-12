/**
 * The code system's config page's logic (`CodeConfig.vue`): the config a first run starts from, the machine's limits
 * when it can't be asked, a test run in words, and the problems people must fix before saving (by field path).
 */
import { type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { ConfigViewOf } from '@fnloom/sdk';
import type { code, ProgramTrialValue } from '../shared/index.ts';

/** The code system's config, as the page edits it. */
export type CodeConfigValue = NonNullable<ConfigViewOf<typeof code>['config']>;

/** How far a run may go, as the config holds it. */
export type LimitsValue = NonNullable<CodeConfigValue['limits']>;

/** The machine's program limits. */
export interface MachineLimits {
  readonly timeout: number;
  readonly maxCalls: number;
  readonly maxComplexity: number;
}

/** The config a first run starts from: the machine's limits. */
export const EMPTY_CONFIG: CodeConfigValue = {};

/** The SDK's own defaults, shown when the machine can't be asked. */
export const USUAL_LIMITS: MachineLimits = { timeout: 30_000, maxCalls: 50, maxComplexity: 600 };

/** The shortest a run may be given. */
export const TIMEOUT_MIN = 100;

/** A limits patch applied: the config's limits with it, or none when every one is left to the machine. */
export function withLimits(config: CodeConfigValue, patch: Partial<LimitsValue>): CodeConfigValue {
  const next = { ...config.limits, ...patch };
  const kept: LimitsValue = {
    ...(next.timeout === undefined ? {} : { timeout: next.timeout }),
    ...(next.maxCalls === undefined ? {} : { maxCalls: next.maxCalls }),
  };
  const { limits: _, ...rest } = config;
  return Object.keys(kept).length === 0 ? rest : { ...rest, limits: kept };
}

/** What a test run found, as the check row says it. */
export function trialOutcome(found: ProgramTrialValue): CheckOutcome {
  if (!found.ok) { return { ok: false, title: 'The test program didn’t run', detail: found.problem }; }
  const time = found.ms === undefined ? '' : found.ms < 1 ? ' in under a millisecond' : ` in ${String(found.ms)} ms`;
  return { ok: true, title: `It ran${time}`, detail: found.result === undefined ? undefined : `A price with tax, 100 at 8.25%, gave ${found.result}.` };
}

/** The problems to fix before saving, by field path: a run of at least a tenth of a second, and fn calls not below none. */
export function codeProblems(config: CodeConfigValue): ConfigProblems {
  const out: Record<string, string[]> = {};
  const { timeout, maxCalls } = config.limits ?? {};
  if (timeout !== undefined && timeout < TIMEOUT_MIN) { out['limits.timeout'] = ['Give a run at least a tenth of a second.']; }
  if (maxCalls !== undefined && (maxCalls < 0 || !Number.isInteger(maxCalls))) { out['limits.maxCalls'] = ['A whole number, 0 or more (0: it may call no fn).']; }
  return out;
}
