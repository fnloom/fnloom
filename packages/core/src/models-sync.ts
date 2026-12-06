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

/** The hub option keyed `modelsFeed`: the hub's last pull and the copy it keeps. */
export const MODELS_FEED_OPTION = 'modelsFeed';

/** The newest model data the hub pulled and verified: the file as served, and what it says of itself. */
export const ModelsFeedCopy = z.object({
  /** The file's SHA-256 (hex); the copy's ETag. */
  sha256: z.string(),
  /** When aeye made it (ISO 8601). */
  generatedAt: z.string(),
  /** The `@aeye/models` version it was made in. */
  aeyeVersion: z.string(),
  models: z.number().int().min(0),
  deprecated: z.number().int().min(0),
  /** The file itself (JSON). */
  data: z.string(),
});
export type ModelsFeedCopy = z.infer<typeof ModelsFeedCopy>;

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
  /** When the list the hub uses now was made (the pulled copy's, or the installed one's when that is newer). */
  generatedAt: z.string().optional(),
  /** The list in use: `pulled` from fnloom.com, or `installed` with the hub (never pulled, or the installed one is newer). */
  using: z.enum(['pulled', 'installed']),
  /** How many models the list in use has, and how many of them are deprecated. */
  models: z.number().int().min(0),
  deprecated: z.number().int().min(0),
  /** No pull has worked in over a day. */
  stale: z.boolean(),
  /** When the next daily pull runs, while it is on. */
  nextAt: Timestamp.optional(),
  /** A pull is running now. */
  syncing: z.boolean(),
});
export type ModelsSyncView = z.infer<typeof ModelsSyncView>;

/** How long a pulled list stays fresh: after this the page offers to sync and the hub pulls on start. */
export const MODELS_SYNC_FRESH_MS = 24 * 60 * 60 * 1000;
