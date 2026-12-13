/**
 * The hooks config page's logic (`HooksConfig.vue`): the config it starts from, a limit set or left out for its
 * default, and the problems to fix before saving (by field path, in words). Every limit is optional; a blank one is
 * left out, so the default (`LIMIT_DEFAULTS`) applies and follows later versions.
 */
import type { ConfigOf } from '@fnloom/sdk';
import type { ConfigOption, ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { LIMIT_DEFAULTS, type HooksContract } from '../shared/index.ts';

/** The hooks config. */
export type HooksConfig = ConfigOf<HooksContract['defs']>;

/** Every limit at its default. */
export const EMPTY_CONFIG: HooksConfig = {};

/** The limits set by a number. */
export type NumberLimit = 'maxDepth' | 'perHour' | 'perDay' | 'parallel' | 'agentMaxSpend' | 'spendPerDay' | 'perPersonDay' | 'perPerson' | 'approvalWait' | 'backlog';

/** A limit set, or left out (blank) for its default. */
export function withLimit(config: HooksConfig, key: NumberLimit, value: number | undefined): HooksConfig {
  const { [key]: _old, ...rest } = config;
  return value === undefined ? rest : { ...rest, [key]: value };
}

/** How long firings are kept: every number, the others at their defaults when only one is set; left out when none is. */
export function withKeep(config: HooksConfig, patch: { days?: number | undefined; failedDays?: number | undefined; skipped?: number | undefined }): HooksConfig {
  const { keep: old, ...rest } = config;
  const pick = (key: 'days' | 'failedDays' | 'skipped'): number | undefined => (key in patch ? patch[key] : old?.[key]);
  const days = pick('days');
  const failedDays = pick('failedDays');
  const skipped = pick('skipped');
  if (days === undefined && failedDays === undefined && skipped === undefined) return rest;
  return { ...rest, keep: { days: days ?? LIMIT_DEFAULTS.keep.days, failedDays: failedDays ?? LIMIT_DEFAULTS.keep.failedDays, skipped: skipped ?? LIMIT_DEFAULTS.keep.skipped } };
}

/** What happens to a firing that needs the person's approval. */
export const APPROVAL_OPTIONS: readonly ConfigOption[] = [
  { value: 'wait', label: 'Wait for the person', about: 'The firing waits, and the person is asked in their inbox. It gives up after the wait below. (The default.)' },
  { value: 'refuse', label: 'Don’t run it', about: 'The firing is refused, and the person is told it needed their approval. For hubs where nobody watches their inbox.' },
];

/** The problems to fix before saving. */
export function hooksProblems(config: HooksConfig): ConfigProblems {
  const out: Record<string, string[]> = {};
  const whole = (key: 'perHour' | 'perDay' | 'parallel' | 'perPersonDay' | 'perPerson'): void => {
    const value = config[key];
    if (value !== undefined && (value < 1 || !Number.isInteger(value))) out[key] = ['A whole number, 1 or more.'];
  };
  for (const key of ['perHour', 'perDay', 'parallel', 'perPersonDay', 'perPerson'] as const) whole(key);
  if (config.maxDepth !== undefined && (config.maxDepth < 1 || config.maxDepth > 10 || !Number.isInteger(config.maxDepth))) out['maxDepth'] = ['A whole number from 1 to 10.'];
  if (config.parallel !== undefined && config.parallel > 16) out['parallel'] = ['At most 16.'];
  for (const key of ['agentMaxSpend', 'spendPerDay'] as const) {
    const value = config[key];
    if (value !== undefined && value < 0) out[key] = ['Give an amount of 0 or more.'];
  }
  if (config.approvalWait !== undefined && config.approvalWait < 60_000) out['approvalWait'] = ['At least a minute.'];
  return out;
}
