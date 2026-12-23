/**
 * The import worker's side: it reads each file it is sent into a tree and posts it back, or the refusal with its
 * reason. Started on the system's entry in `IMPORT_WORKER_ROLE`.
 */
import { parentPort } from 'node:worker_threads';
import { z } from 'zod';
import type { JobAnswer } from '../render/pool.ts';
import { ImportRefused, type ImportLimits } from './limits.ts';
import { readImportHere, type ReadOptions } from './read.ts';

/** A file as the pool sends it. */
const Message = z.object({
  id: z.number().int(),
  job: z.literal('read'),
  args: z.tuple([z.string(), z.instanceof(Uint8Array), z.object({ pages: z.string().exactOptional(), limits: z.custom<Partial<ImportLimits>>((value) => typeof value === 'object').exactOptional() }) satisfies z.ZodType<ReadOptions>]),
});

/** Read files as the pool sends them. */
export function serveImportJobs(): void {
  const port = parentPort;
  if (port === null) { throw new Error('The import worker runs only in a worker thread.'); }
  port.on('message', (raw: unknown) => {
    const { id, args } = Message.parse(raw);
    void readImportHere(...args).then(
      (value): JobAnswer => ({ id, ok: true, value }),
      (error: unknown): JobAnswer => ({ id, ok: false, error: { name: error instanceof Error ? error.name : 'Error', message: error instanceof Error ? error.message : String(error), ...(error instanceof ImportRefused ? { problems: error.why } : {}) } }),
    ).then((answer) => { port.postMessage(answer); });
  });
}
