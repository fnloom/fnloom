/**
 * The Outlook Calendar system's tunables, an `@ayepi/env` slice. The Microsoft Entra app is the admin's config, not
 * here. Durations are milliseconds.
 */
import { env } from '@ayepi/env';
import { systemFields, systemState } from '@fnloom/sdk/server';
import { z } from 'zod';

export const outlookEnv = env({
  ...systemFields(),
  /** How long one call to Microsoft may take. */
  OUTLOOK_TIMEOUT: z.number().int().min(1_000).default(20_000),
  /** Refresh an access token this long before it runs out. */
  OUTLOOK_REFRESH_SKEW: z.number().int().min(0).default(60_000),
  /** Tries after the first when Microsoft throttles a call (429) or is briefly unavailable (a 5xx). */
  OUTLOOK_RETRIES: z.number().int().min(0).max(5).default(2),
  /** The longest wait a throttled call's `Retry-After` may ask for and still be waited out; longer fails as busy. */
  OUTLOOK_RETRY_WAIT: z.number().int().min(0).default(10_000),
  /** Events one list or search gives when the caller asks for no number. */
  OUTLOOK_LIMIT: z.number().int().min(1).max(250).default(25),
  /** How far ahead `list_events` looks when no end is given. */
  OUTLOOK_LIST_AHEAD: z.number().int().min(60_000).default(7 * 86_400_000),
  /** How far back and ahead `search_events` looks when no range is given. */
  OUTLOOK_SEARCH_BACK: z.number().int().min(0).default(30 * 86_400_000),
  OUTLOOK_SEARCH_AHEAD: z.number().int().min(60_000).default(365 * 86_400_000),
  /** A search reads the calendar's events page by page and keeps the matches: this many events a page, at most this many pages. */
  OUTLOOK_SEARCH_PAGE: z.number().int().min(10).max(1_000).default(250),
  OUTLOOK_SEARCH_PAGES: z.number().int().min(1).default(20),
  /** How far ahead free time, availability and meeting times look when no end is given. */
  OUTLOOK_FREE_AHEAD: z.number().int().min(3_600_000).default(7 * 86_400_000),
}).add(systemState('outlook-calendar'));

/** The system's settings, resolved. */
export type OutlookSettings = ReturnType<typeof outlookEnv.parse>;
