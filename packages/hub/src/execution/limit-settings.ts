/**
 * The admin's limit settings (`core/limits.ts`, the hub option `limits`): any ceiling a person may raise a turn or a
 * subagent to, and what a subagent gets by default. Nothing stored means no ceilings and the env vars' defaults
 * (`FNLOOM_SUBAGENT_TIME`, `FNLOOM_SUBAGENT_COST`, `FNLOOM_TURN_TIME`, `FNLOOM_TURN_COST`). `hub/subagent` reads them
 * each time it starts one, the chat reads them when a person raises a limit, and Admin → Limits sets them.
 *
 * Older hubs shipped built-in ceilings (4 h, $25, 5,000 steps for a subagent; 2 h, $10, 1,000 steps for a turn) and
 * stored them when an admin saved the page. In settings saved by such a hub (no `version`), a value still equal to one
 * of those is read as unset (no ceiling, or the env var's default) and the row is rewritten once
 * (`migrateLimitSettings`); a value an admin changed stays, and settings saved since are never touched.
 */
import {
  effectiveLimits, LIMIT_ENV_DEFAULTS, LIMIT_FIELDS, LIMITS_DEFAULT, LIMITS_OLD_BUILT_IN, LIMITS_OPTION, LIMITS_VERSION, LimitSettings, liveSubagentInstructions, SUBAGENT_FN,
  type ActorId, type EffectiveLimits, type LimitEnvDefaults, type LimitSettingsView, type LimitTriple,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';

/** The env vars' defaults on this hub (set as it starts, `useLimitEnv`). */
let env: LimitEnvDefaults = LIMIT_ENV_DEFAULTS;

/**
 * The limits in force as last read on this hub: what a model's prompt states `hub/subagent`'s defaults and ceilings
 * with (its fn card is rendered without the store at hand). Every read and save updates it; the hub reads them once
 * as it starts.
 */
let lastRead: EffectiveLimits = effectiveLimits(LIMITS_DEFAULT, env);

/** Take the env vars' defaults (`FNLOOM_TURN_*`, `FNLOOM_SUBAGENT_*`) as the hub starts. */
export function useLimitEnv(values: LimitEnvDefaults): void {
  env = values;
  lastRead = effectiveLimits(LIMITS_DEFAULT, env);
}

/** The limits in force as last read here (the defaults until they are). */
export function limitSettingsNow(): EffectiveLimits {
  return lastRead;
}

/** A stored set with every value still equal to an old built-in one left out. */
function withoutOld(set: LimitTriple, old: Partial<Record<keyof LimitTriple, number>>): LimitTriple {
  const out: LimitTriple = {};
  for (const field of LIMIT_FIELDS) {
    const value = set[field];
    if (value !== undefined && value !== old[field]) out[field] = value;
  }
  return out;
}

/** Stored settings with the old built-in ceilings and defaults (never chosen by an admin) taken out. */
export function migrateLimitSettings(value: LimitSettings): LimitSettings {
  if (value.version !== undefined) return value;
  return {
    version: LIMITS_VERSION,
    turn: { ceilings: withoutOld(value.turn.ceilings, LIMITS_OLD_BUILT_IN.turn.ceilings) },
    subagent: {
      defaults: withoutOld(value.subagent.defaults, LIMITS_OLD_BUILT_IN.subagent.defaults),
      ceilings: withoutOld(value.subagent.ceilings, LIMITS_OLD_BUILT_IN.subagent.ceilings),
    },
  };
}

/** The settings in use: the stored ones (old built-ins taken out), else none; with every limit in force and its source. */
export async function readLimitSettings(store: HubStore): Promise<LimitSettingsView> {
  const row = await store.table('hubOptions').get(LIMITS_OPTION);
  if (row?.key !== LIMITS_OPTION) {
    lastRead = effectiveLimits(LIMITS_DEFAULT, env);
    return { value: LIMITS_DEFAULT, effective: lastRead };
  }
  // a row stored by an older hub still reads: fields it lacks are unset
  const parsed = LimitSettings.safeParse(row.value);
  const stored = parsed.success ? parsed.data : LIMITS_DEFAULT;
  const value = migrateLimitSettings(stored);
  if (parsed.success && stored.version === undefined) {
    // rewritten once, keeping who set it: the old built-ins were never an admin's choice
    await store.table('hubOptions').put({ key: LIMITS_OPTION, value, setBy: row.setBy, updatedAt: row.updatedAt });
  }
  lastRead = effectiveLimits(value, env);
  return { value, effective: lastRead, setBy: row.setBy, updatedAt: row.updatedAt };
}

/** A fn's instructions as a model reads them: `hub/subagent`'s state the defaults and ceilings in force. */
export function instructionsFor(name: string, instructions: string | undefined): string | undefined {
  return name === SUBAGENT_FN && instructions !== undefined ? liveSubagentInstructions(instructions, lastRead) : instructions;
}

/** Store an admin's settings. */
export async function setLimitSettings(store: HubStore, value: LimitSettings, by: ActorId, now: number): Promise<LimitSettingsView> {
  await store.table('hubOptions').put({ key: LIMITS_OPTION, value: { ...LimitSettings.parse(value), version: LIMITS_VERSION }, setBy: by, updatedAt: now });
  return readLimitSettings(store);
}
