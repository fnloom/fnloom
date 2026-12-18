/**
 * How long the hub waits on a chat model call's stream (Settings › Hub, admins; the hub option `modelWait`). A model
 * that sends nothing (no word, no reasoning, nothing at all) for `firstToken` seconds after the call went out, or
 * stops sending for `gap` seconds part way, has its call stopped and failed as timed out; the agent's step is then
 * tried again (at most `retries` more times) like any passing failure, and the chat says so. While a call waits, the
 * chat says what it waits on once `note` seconds have gone by ("Waiting for the model to answer (20 s)").
 *
 * 0 turns a wait off (the call waits as long as the provider keeps it open). A field left unset uses the hub's
 * default, from its env vars (`FNLOOM_MODEL_FIRST_TOKEN_WAIT`, `FNLOOM_MODEL_STREAM_GAP`, `FNLOOM_MODEL_STALL_RETRIES`,
 * `FNLOOM_MODEL_WAIT_NOTE`).
 */
import { z } from 'zod';
import { ActorId, Timestamp } from './primitives.ts';

/** The hub option key of the model wait setting. */
export const MODEL_WAIT_OPTION = 'modelWait';

/** The longest any wait may be set to, in seconds (an hour). */
export const MAX_MODEL_WAIT_SECONDS = 3_600;

/** The most times a step whose model went quiet may be tried again. */
export const MAX_MODEL_STALL_RETRIES = 5;

const Seconds = z.number().int().min(0).max(MAX_MODEL_WAIT_SECONDS);

/** The admin's setting: each field in seconds (0: never), unset for the hub's default. */
export const ModelWaitSetting = z.object({
  /** Seconds a call may send nothing at all after it went out. */
  firstToken: Seconds.optional(),
  /** Seconds a call that has started may go without sending anything more. */
  gap: Seconds.optional(),
  /** How many more times a step whose call went quiet is tried. */
  retries: z.number().int().min(0).max(MAX_MODEL_STALL_RETRIES).optional(),
  /** Seconds before the chat says the call is still waiting on the model. */
  note: Seconds.optional(),
});
export type ModelWaitSetting = z.infer<typeof ModelWaitSetting>;

/** The waits in force: every field set. */
export const ModelWaitEffective = z.object({ firstToken: Seconds, gap: Seconds, retries: z.number().int().min(0).max(MAX_MODEL_STALL_RETRIES), note: Seconds });
export type ModelWaitEffective = z.infer<typeof ModelWaitEffective>;

/** The setting, what is in force, the hub's defaults, and who set it and when (nothing stored: the defaults). */
export const ModelWaitView = z.object({
  value: ModelWaitSetting,
  effective: ModelWaitEffective,
  defaults: ModelWaitEffective,
  setBy: ActorId.optional(),
  updatedAt: Timestamp.optional(),
});
export type ModelWaitView = z.infer<typeof ModelWaitView>;

/** The waits in force: each field the admin set, else the default. */
export function effectiveModelWait(value: ModelWaitSetting, defaults: ModelWaitEffective): ModelWaitEffective {
  return {
    firstToken: value.firstToken ?? defaults.firstToken,
    gap: value.gap ?? defaults.gap,
    retries: value.retries ?? defaults.retries,
    note: value.note ?? defaults.note,
  };
}
