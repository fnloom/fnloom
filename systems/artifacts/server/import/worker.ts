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
  args: z.tuple([z.string(), z.instanceof(Uint8Array), z.object({ pages: z.string().exactOptional(), cache: z.string().exactOptional(), limits: z.custom<Partial<ImportLimits>>((value) => typeof value === 'object').exactOptional() }) satisfies z.ZodType<ReadOptions>]),
});

/** How long the PDF reader waits for a picture still being unpacked, in ms: it means to wait `SHORT`, which a scanner's page can take longer than. */
const WAIT = 8_000;
const SHORT = 500;

/** Wait longer where the PDF reader gives up on a page's picture; this thread does nothing else, so no other wait of that length is meant. */
function waitForPictures(): void {
  const plain = globalThis.setTimeout;
  const patient = (run: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => plain(run, delay === SHORT ? WAIT : delay, ...args);
  globalThis.setTimeout = Object.assign(patient, plain);
}

/** Read files as the pool sends them. */
export function serveImportJobs(): void {
  waitForPictures();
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
