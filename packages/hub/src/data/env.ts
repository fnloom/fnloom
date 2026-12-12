/**
 * The data system's tunables, an `@ayepi/env` slice. Boot parses it with the hub's other slices; the data service gets
 * the parsed values, never `process.env`.
 */
import { env } from '@ayepi/env';
import { z } from 'zod';

/** Data system tunables. */
export const dataEnv = env({
  FNLOOM_RECORD_PAGE: z.number().int().min(1).max(200).default(50).describe('Records per page when a request gives no limit.'),
  FNLOOM_RECORD_SEARCH_DEPTH: z.number().int().min(10).max(2_000).default(200).describe('How many of the best text or meaning matches a record search ranks before it filters and pages them.'),
  FNLOOM_RECORD_CLEAR_MAX: z.number().int().min(1).max(100_000).default(1_000).describe('The most records one removal clears a ref from (a declared ref with onRemove clear); a removal that would clear more is refused.'),
  FNLOOM_DATA_SET_PAGE: z.number().int().min(1).max(200).default(50).describe('Stored types per page on the Data page when a request gives no limit.'),
});

/** The parsed data tunables. */
export type DataEnv = ReturnType<typeof dataEnv.parse>;
