/**
 * The hub data query's admin settings (the hub option `recordsQuery`, Admin › Limits › Data query): how long one query
 * may run, how many records one may be estimated to read before it is refused, and how many characters a `types`
 * answer may take (a call's own `budget` is capped by it). Nothing stored means the defaults.
 */
import { z } from 'zod';
import { ActorId, Timestamp } from './primitives.ts';

/** The hub option the settings are kept under. */
export const RECORDS_QUERY_OPTION = 'recordsQuery';

/** The values used while an admin has set none. */
export const RECORDS_QUERY_DEFAULTS = {
  /** Seconds one query may run. */
  timeLimit: 10,
  /** Records one query may be estimated to read. */
  costLimit: 1_000_000,
  /** Characters a `types` answer may take. */
  typesBudget: 50_000,
} as const;

/** What an admin sets; a field left out is its default. */
export const RecordsQuerySettings = z.object({
  timeLimit: z.number().min(1).max(300).optional().describe('Seconds a hub data query may run before it is stopped (10 when unset).'),
  costLimit: z.number().int().min(1_000).max(1_000_000_000).optional().describe('The most records a query may be estimated to read; a query estimated over it is refused before it runs (1,000,000 when unset).'),
  typesBudget: z.number().int().min(1_000).max(1_000_000).optional().describe('The most characters a types answer may take; a call may ask for fewer, never more (50,000 when unset).'),
});
export type RecordsQuerySettings = z.infer<typeof RecordsQuerySettings>;

/** The settings in force: every field set. */
export const RecordsQueryEffective = z.object({ timeLimit: z.number(), costLimit: z.number().int(), typesBudget: z.number().int() });
export type RecordsQueryEffective = z.infer<typeof RecordsQueryEffective>;

/** The settings as Admin › Limits shows them: what is stored, what is in force, and who set them when. */
export const RecordsQuerySettingsView = z.object({
  value: RecordsQuerySettings,
  effective: RecordsQueryEffective,
  defaults: RecordsQueryEffective,
  setBy: ActorId.optional(),
  updatedAt: Timestamp.optional(),
});
export type RecordsQuerySettingsView = z.infer<typeof RecordsQuerySettingsView>;

/** The settings in force for what is stored. */
export function recordsQueryEffective(value: RecordsQuerySettings): RecordsQueryEffective {
  return {
    timeLimit: value.timeLimit ?? RECORDS_QUERY_DEFAULTS.timeLimit,
    costLimit: value.costLimit ?? RECORDS_QUERY_DEFAULTS.costLimit,
    typesBudget: value.typesBudget ?? RECORDS_QUERY_DEFAULTS.typesBudget,
  };
}
