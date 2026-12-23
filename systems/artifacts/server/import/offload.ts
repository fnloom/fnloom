/**
 * Where files are read for import: in a worker thread of their own, a new one for each file, with a time limit and a
 * heap limit, so a file made to hang or to fill the memory ends its thread and not the system. Without a pool (tests,
 * or a hub that doesn't allow the system worker threads) a file is read on this thread, where only the limits on what
 * it holds apply.
 */
import { z } from 'zod';
import { IMPORT_WORKER_ROLE, RenderPool, RenderTimedOut, type JobError, type RenderPoolOptions } from '../render/pool.ts';
import { ImportRefused, REFUSALS } from './limits.ts';
import type { ReadOptions } from './read.ts';
import type { ImportTree } from './tree.ts';

/** How long reading one file may take, in ms. */
export const IMPORT_TIMEOUT = 120_000;
/** The heap an import worker may use, in MB. */
const IMPORT_HEAP_MB = 1_024;

let pool: RenderPool | undefined;

/** Read files in this pool from now on (undefined: on this thread). */
export function useImportPool(next: RenderPool | undefined): void {
  pool = next;
}

/** The pool files are read in. */
export function importPool(options: Pick<RenderPoolOptions, 'entry' | 'onStopped'> & { readonly timeout?: number; readonly heapMb?: number }): RenderPool {
  return new RenderPool({
    entry: options.entry, role: IMPORT_WORKER_ROLE, fresh: true, timeout: options.timeout ?? IMPORT_TIMEOUT, heapMb: options.heapMb ?? IMPORT_HEAP_MB, revive: reviveImportError,
    died: (why) => /memory/i.test(why) ? new ImportRefused('memory', 'Reading this file takes more memory than an import may use, so it was stopped.') : new Error(`Reading the file failed (${why}); try again.`),
    ...(options.onStopped === undefined ? {} : { onStopped: options.onStopped }),
  });
}

/** A worker's error answer as an error again: a refusal with its reason. */
function reviveImportError(error: JobError): Error {
  const why = z.enum(REFUSALS).safeParse(error.problems);
  return error.name === 'ImportRefused' && why.success ? new ImportRefused(why.data, error.message) : Object.assign(new Error(error.message), { name: error.name });
}

/** The worker's answer: a tree it made with this same code, so only its outline is looked at. */
const Tree = z.custom<ImportTree>((value) => typeof value === 'object' && value !== null && 'content' in value && 'pictures' in value && 'report' in value, 'The import worker gave no tree.');

/** Read a file into an import tree; one that can't be read throws `ImportRefused`. */
export async function readImport(name: string, bytes: Uint8Array, options: ReadOptions = {}): Promise<ImportTree> {
  if (pool === undefined) { return (await import('./read.ts')).readImportHere(name, bytes, options); }
  const late = 'Reading this file took too long, so it was stopped.';
  try {
    return Tree.parse(await pool.run('read', [name, bytes, options], { late }));
  } catch (error) {
    throw error instanceof RenderTimedOut ? new ImportRefused('too-slow', late) : error;
  }
}
