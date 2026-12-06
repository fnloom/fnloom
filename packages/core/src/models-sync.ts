/**
 * The daily model list: every running hub pulls the newest model data from fnloom.com once a day (at a time between
 * 4 and 7am Eastern picked once per hub, so hubs don't all ask at once), and on start when the last pull was over a
 * day ago. It is merged over the model data the hub was installed with (`@aeye/models`): the newer wins. What an
 * admin set by hand (model limits, roles, categories) is untouched, and models providers list themselves (Ollama's,
 * systems') aren't in it.
 *
 * Admin › Models shows when the list was last updated and warns when fnloom.com couldn't be reached; an admin can sync
 * now, and turn the daily pull off (the `modelsSync` hub option; `FNLOOM_MODELS_SYNC=off` turns it off for good).
 *
 * The data comes from aeye's daily scrape. A model its provider no longer lists stays, marked deprecated
 * (`ModelInfo.deprecated`): it may stop working, so pickers, the models list and the role settings show it, and a
 * role or a chat that uses one says so.
 */
import { z } from 'zod';
import { Timestamp } from './primitives.ts';

/** The hub option keyed `modelsSync`: the admin's switch for the daily pull. */
export const MODELS_SYNC_OPTION = 'modelsSync';

/** The admin's switch. */
export const ModelsSyncSetting = z.object({ enabled: z.boolean() });
export type ModelsSyncSetting = z.infer<typeof ModelsSyncSetting>;

/** The hub option keyed `modelsFeed`: the hub's last pull, and what the copy it keeps says of itself. */
export const MODELS_FEED_OPTION = 'modelsFeed';

/**
 * The hub option keyed `modelsFeedData`: the copy itself, in a row of its own (reading the pull state doesn't carry
 * it, and a failed pull never rewrites it).
 */
export const MODELS_FEED_DATA_OPTION = 'modelsFeedData';

/** What the newest model data the hub pulled and verified says of itself. */
export const ModelsFeedCopy = z.object({
  /** The file's SHA-256 (hex); the copy's ETag. */
  sha256: z.string(),
  /** When aeye made it (ISO 8601). */
  generatedAt: z.string(),
  /** The `@aeye/models` version it was made in. */
  aeyeVersion: z.string(),
  models: z.number().int().min(0),
  deprecated: z.number().int().min(0),
});
export type ModelsFeedCopy = z.infer<typeof ModelsFeedCopy>;

/** The kept copy's file, as served (its SHA-256 is checked again when it is loaded). */
export const ModelsFeedData = z.object({
  /** The file's SHA-256 (hex), as checked when it was pulled. */
  sha256: z.string(),
  /** The file itself (JSON). */
  data: z.string(),
});
export type ModelsFeedData = z.infer<typeof ModelsFeedData>;

/** The hub's pull state. */
export const ModelsFeedState = z.object({
  /** Minutes after 4am Eastern the daily pull runs at (0–179), picked once. */
  offset: z.number().int().min(0).max(179),
  lastAttemptAt: Timestamp.optional(),
  lastSuccessAt: Timestamp.optional(),
  /** Why the last pull failed (absent after a pull that worked). */
  lastError: z.string().optional(),
  copy: ModelsFeedCopy.optional(),
});
export type ModelsFeedState = z.infer<typeof ModelsFeedState>;

/** What Admin › Models shows of the daily pull. */
export const ModelsSyncView = z.object({
  /** The daily pull is on (the admin's switch, and not off by env). */
  enabled: z.boolean(),
  /** `FNLOOM_MODELS_SYNC=off`: the switch can't turn it on. */
  envOff: z.boolean(),
  /** Where the hub pulls from. */
  source: z.string(),
  lastAttemptAt: Timestamp.optional(),
  lastSuccessAt: Timestamp.optional(),
  /** The last pull failed: why. */
  lastError: z.string().optional(),
  /** When the pulled list the hub uses now was made (ISO 8601; absent while the installed list is used). */
  generatedAt: z.string().optional(),
  /** The list in use: `pulled` from fnloom.com, or `installed` with the hub (never pulled, or the installed one is newer). */
  using: z.enum(['pulled', 'installed']),
  /** How many models the list in use has, and how many of them are deprecated. */
  models: z.number().int().min(0),
  deprecated: z.number().int().min(0),
  /**
   * The list in use is out of date: the pulled one was made over `MODELS_LIST_STALE_MS` ago, or, while the installed
   * one is used, no pull has worked in over a day.
   */
  stale: z.boolean(),
  /** When the next daily pull runs, while it is on. */
  nextAt: Timestamp.optional(),
  /** A pull is running now. */
  syncing: z.boolean(),
});
export type ModelsSyncView = z.infer<typeof ModelsSyncView>;

/** How long a pull stays fresh: after this the hub pulls on start. */
export const MODELS_SYNC_FRESH_MS = 24 * 60 * 60 * 1000;

/**
 * How old the list in use (by its own date) may be before Admin › Models calls it out of date and offers to sync: a
 * day, plus the hours from the list's making (midnight Eastern) to the end of the daily pull's window (7am), plus one.
 */
export const MODELS_LIST_STALE_MS = 32 * 60 * 60 * 1000;
