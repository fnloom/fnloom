/** The store's tunables, as an `@ayepi/env` slice. Durations are milliseconds. */
import { env } from '@ayepi/env';
import { z } from 'zod';

export const storeEnv = env({
  FNLOOM_DB_BUSY_TIMEOUT: z.number().int().min(0).default(5_000).describe('How long a write waits for another process\'s write lock before failing.'),
  FNLOOM_SEARCH_RRF_K: z.number().int().min(1).default(60).describe('Hybrid search: the reciprocal-rank constant (higher flattens the gap between ranks).'),
  FNLOOM_SEARCH_DEPTH: z.number().int().min(1).default(4).describe('Hybrid search: each index is asked for `limit × depth` candidates before they are merged.'),
  FNLOOM_KV_SWEEP_EVERY: z.number().int().min(1).default(1_000).describe('Expired key/value rows are swept every this many writes.'),
  FNLOOM_VECTOR_THREAD: z.boolean().default(true).describe('Run vector searches on a SQLite database file on a read-only connection in a thread of their own, so a search over many vectors never holds the hub. Off: on the hub\'s own connection, as before.'),
  FNLOOM_READ_THREAD: z.boolean().default(true).describe('Run hub data queries on a SQLite database file, and the plain reads of the stores kept on the hub for systems, on a read-only connection in a thread of their own, so a long read never holds the hub and its time limit is kept even before its first row. Off: on the hub\'s own connection, as before.'),
  FNLOOM_PUBSUB_POLL: z.number().int().min(0).default(250).describe('How often, in milliseconds, the hub reads messages other processes on the same SQLite database published (queue wake-ups and cancels, and live events), so two hubs on one data folder see what the other does. 0: this hub is the only process on its database, and messages stay in memory.'),
});

/** The parsed store tunables. */
export type StoreTuning = ReturnType<typeof storeEnv.parse>;
