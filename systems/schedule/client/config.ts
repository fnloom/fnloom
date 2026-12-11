/**
 * schedule's config page's logic (`ScheduleConfig.vue`): the config it starts from, a limit set or left out for its
 * default, and the problems to fix before saving (by field path, in words). Every limit is optional; a blank one is
 * left out of the config, so the default (`LIMIT_DEFAULTS`) applies and follows later versions.
 */
import type { ConfigOf } from '@fnloom/sdk';
import type { ConfigOption, ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { LIMIT_DEFAULTS, type ScheduleContract } from '../shared/index.ts';

/** schedule's config. */
export type ScheduleConfig = ConfigOf<ScheduleContract['defs']>;

/** Every limit at its default. */
export const EMPTY_CONFIG: ScheduleConfig = {};

/** The limits set by a number. */
export type NumberLimit = 'minGap' | 'perPerson' | 'firingsPerDay' | 'grace';

/** A limit set, or left out (blank) for its default. */
export function withLimit(config: ScheduleConfig, key: NumberLimit, value: number | undefined): ScheduleConfig {
  const { [key]: _old, ...rest } = config;
  return value === undefined ? rest : { ...rest, [key]: value };
}

/** How long firings are kept: both numbers, the other at its default when only one is set; left out when both are. */
export function withKeep(config: ScheduleConfig, patch: { perSchedule?: number | undefined; days?: number | undefined }): ScheduleConfig {
  const { keep: old, ...rest } = config;
  const perSchedule = 'perSchedule' in patch ? patch.perSchedule : old?.perSchedule;
  const days = 'days' in patch ? patch.days : old?.days;
  if (perSchedule === undefined && days === undefined) { return rest; }
  return { ...rest, keep: { perSchedule: perSchedule ?? LIMIT_DEFAULTS.keep.perSchedule, days: days ?? LIMIT_DEFAULTS.keep.days } };
}

/** What happens to a run that needs the person's approval. */
export const APPROVAL_OPTIONS: readonly ConfigOption[] = [
  { value: 'wait', label: 'Wait for the person', about: 'The run waits, and the person is asked in their inbox. It gives up after a day, or sooner when its next run comes due. (The default.)' },
  { value: 'refuse', label: 'Don’t run it', about: 'The run is refused, and the person is told it needed their approval. For hubs where nobody watches their inbox.' },
];

/** The problems to fix before saving: a gap of a minute or more, a grace of 0 or more, whole numbers of at least one. */
export function scheduleProblems(config: ScheduleConfig): ConfigProblems {
  const out: Record<string, string[]> = {};
  if (config.minGap !== undefined && config.minGap < 60_000) { out['minGap'] = ['At least a minute: runs closer together than that would flood people’s notifications.']; }
  if (config.grace !== undefined && config.grace < 0) { out['grace'] = ['Give a time of 0 or more.']; }
  for (const key of ['perPerson', 'firingsPerDay'] as const) {
    const value = config[key];
    if (value !== undefined && (value < 1 || !Number.isInteger(value))) { out[key] = ['A whole number, 1 or more.']; }
  }
  return out;
}
