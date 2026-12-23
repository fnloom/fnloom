/**
 * What is done with a file from outside: reading it into a tree, and making a scanned page's picture smaller. Each job
 * runs in a process of its own (`process.ts` starts it, `child.ts` is its side).
 */
import { z } from 'zod';
import type { ImportLimits } from './limits.ts';
import type { ReadOptions } from './read.ts';

const Bytes = z.custom<Uint8Array>((value) => value instanceof Uint8Array);
const Options = z.object({
  pages: z.string().exactOptional(), cache: z.string().exactOptional(),
  limits: z.custom<Partial<ImportLimits>>((value) => typeof value === 'object').exactOptional(),
}) satisfies z.ZodType<ReadOptions>;

export const FileJob = z.discriminatedUnion('job', [
  z.object({ job: z.literal('read'), name: z.string(), bytes: Bytes, options: Options }),
  z.object({ job: z.literal('smallPage'), bytes: Bytes }),
]);
export type FileJob = z.infer<typeof FileJob>;

/** What the process answers: the job's value, or its error with a refusal's reason. */
export type FileAnswer = { readonly ok: true; readonly value?: unknown } | { readonly ok: false; readonly error: { readonly name: string; readonly message: string; readonly why?: string } };

/** Do a job in this process, loading only what it needs. */
export async function runFileJob(job: FileJob): Promise<unknown> {
  return job.job === 'read' ? (await import('./read.ts')).readImportHere(job.name, job.bytes, job.options) : (await import('../render/page-picture.ts')).smallPageHere(job.bytes);
}
