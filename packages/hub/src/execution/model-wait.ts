/**
 * The admin's model wait setting (`core/model-wait.ts`, the hub option `modelWait`): how long a chat model call may
 * send nothing before the stream guard stops it and its step is tried again, how many tries, and when the chat says
 * what a call waits on. Nothing stored means the env vars' defaults (`FNLOOM_MODEL_FIRST_TOKEN_WAIT`,
 * `FNLOOM_MODEL_STREAM_GAP`, `FNLOOM_MODEL_STALL_RETRIES`, `FNLOOM_MODEL_WAIT_NOTE`). The execution module reads it
 * every few seconds (`create.ts`), so a change reaches the next call on every hub.
 */
import {
  effectiveModelWait, MODEL_WAIT_OPTION, ModelWaitSetting, type ActorId, type ModelWaitEffective, type ModelWaitView,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import type { ExecutionEnv } from './env.ts';
import type { StallWait } from './stream-guard.ts';

/** The env vars the defaults come from. */
export type ModelWaitEnv = Pick<ExecutionEnv, 'FNLOOM_MODEL_FIRST_TOKEN_WAIT' | 'FNLOOM_MODEL_STREAM_GAP' | 'FNLOOM_MODEL_STALL_RETRIES' | 'FNLOOM_MODEL_WAIT_NOTE'>;

/** Milliseconds in whole seconds, rounded up so a short wait set in ms is never read as 0 (off). */
const seconds = (ms: number): number => Math.ceil(ms / 1_000);

/** The hub's defaults, from its env vars, in seconds. */
export function modelWaitDefaults(env: ModelWaitEnv): ModelWaitEffective {
  return {
    firstToken: seconds(env.FNLOOM_MODEL_FIRST_TOKEN_WAIT),
    gap: seconds(env.FNLOOM_MODEL_STREAM_GAP),
    retries: env.FNLOOM_MODEL_STALL_RETRIES,
    note: seconds(env.FNLOOM_MODEL_WAIT_NOTE),
  };
}

/** The env vars' waits as the stream guard takes them (milliseconds, exactly as set). */
export function envStallWait(env: ModelWaitEnv): StallWait {
  return { firstToken: env.FNLOOM_MODEL_FIRST_TOKEN_WAIT, gap: env.FNLOOM_MODEL_STREAM_GAP, retries: env.FNLOOM_MODEL_STALL_RETRIES, note: env.FNLOOM_MODEL_WAIT_NOTE };
}

/** The waits in force as the stream guard takes them: the admin's fields in ms, else the env vars' own values. */
export function stallWaitOf(value: ModelWaitSetting, env: ModelWaitEnv): StallWait {
  const fallback = envStallWait(env);
  return {
    firstToken: value.firstToken === undefined ? fallback.firstToken : value.firstToken * 1_000,
    gap: value.gap === undefined ? fallback.gap : value.gap * 1_000,
    retries: value.retries ?? fallback.retries,
    note: value.note === undefined ? fallback.note : value.note * 1_000,
  };
}

/** The stored setting (none: every field unset). */
export async function storedModelWait(store: HubStore): Promise<{ value: ModelWaitSetting; setBy?: ActorId; updatedAt?: number }> {
  const row = await store.table('hubOptions').get(MODEL_WAIT_OPTION);
  if (row?.key !== MODEL_WAIT_OPTION) return { value: {} };
  const parsed = ModelWaitSetting.safeParse(row.value);
  return { value: parsed.success ? parsed.data : {}, setBy: row.setBy, updatedAt: row.updatedAt };
}

/** The setting, what is in force, and the hub's defaults. */
export async function readModelWait(store: HubStore, env: ModelWaitEnv): Promise<ModelWaitView> {
  const stored = await storedModelWait(store);
  const defaults = modelWaitDefaults(env);
  return {
    value: stored.value, effective: effectiveModelWait(stored.value, defaults), defaults,
    ...(stored.setBy === undefined ? {} : { setBy: stored.setBy }), ...(stored.updatedAt === undefined ? {} : { updatedAt: stored.updatedAt }),
  };
}

/** Store the admin's setting (every field unset: the row goes, and the defaults apply). */
export async function setModelWait(store: HubStore, env: ModelWaitEnv, value: ModelWaitSetting, by: ActorId, now: number): Promise<ModelWaitView> {
  const kept = ModelWaitSetting.parse(value);
  if (Object.values(kept).every((field) => field === undefined)) await store.table('hubOptions').remove(MODEL_WAIT_OPTION);
  else await store.table('hubOptions').put({ key: MODEL_WAIT_OPTION, value: kept, setBy: by, updatedAt: now });
  return readModelWait(store, env);
}
