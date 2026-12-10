/**
 * The admin's limit settings (`core/limits.ts`, the hub option `limits`): the ceilings a person may raise a turn or a
 * subagent to, and what a subagent gets by default. Nothing stored means `LIMITS_DEFAULT`. `hub/subagent` reads them
 * each time it starts one, the chat reads them when a person raises a limit, and Admin → Limits sets them.
 */
import { LIMITS_DEFAULT, LIMITS_OPTION, LimitSettings, liveSubagentInstructions, SUBAGENT_FN, type ActorId, type LimitSettingsView } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';

/**
 * The settings as last read on this hub: what a model's prompt states `hub/subagent`'s ceilings with (its fn card is
 * rendered without the store at hand). Every read and save updates it; the hub reads them once as it starts.
 */
let lastRead: LimitSettings = LIMITS_DEFAULT;

/** The settings as last read here (the defaults until they are). */
export function limitSettingsNow(): LimitSettings {
  return lastRead;
}

/** The settings in use: the stored ones, else the defaults. */
export async function readLimitSettings(store: HubStore): Promise<LimitSettingsView> {
  const row = await store.table('hubOptions').get(LIMITS_OPTION);
  if (row?.key !== LIMITS_OPTION) { lastRead = LIMITS_DEFAULT; return { value: LIMITS_DEFAULT }; }
  // a row stored by an older hub with fewer fields still reads, with the defaults filling in
  const parsed = LimitSettings.safeParse(row.value);
  lastRead = parsed.success ? parsed.data : LIMITS_DEFAULT;
  return { value: lastRead, setBy: row.setBy, updatedAt: row.updatedAt };
}

/** A fn's instructions as a model reads them: `hub/subagent`'s state the ceilings in force. */
export function instructionsFor(name: string, instructions: string | undefined): string | undefined {
  return name === SUBAGENT_FN && instructions !== undefined ? liveSubagentInstructions(instructions, lastRead) : instructions;
}

/** Store an admin's settings. */
export async function setLimitSettings(store: HubStore, value: LimitSettings, by: ActorId, now: number): Promise<LimitSettingsView> {
  await store.table('hubOptions').put({ key: LIMITS_OPTION, value: LimitSettings.parse(value), setBy: by, updatedAt: now });
  return readLimitSettings(store);
}
