/** What a process and the one it reads a file in have to agree on (`process.ts` starts it, `child.ts` is its side). */
import { z } from 'zod';

/** The argument that starts an entry in this role; its settings follow it. */
export const FILE_ROLE = 'fnloom-file';
/** The pipe the answer comes by: libraries print to the others. */
export const ANSWER_PIPE = 3;
/** The byte it sends by that pipe, before its answer, once it is ready for its job. */
export const READY = new Uint8Array([6]);
/** What the process says when it ended itself for the memory it held. */
export const OVER_MEMORY = 'fnloom-file: over the memory limit';

/** How much of a job, and of an answer, is taken: its plain data and its bytes. */
const FrameSizes = z.object({ json: z.number(), bytes: z.number() });

/** What the process is told as it starts: who started it, how long it may live (ms), the memory it may hold, and what crosses. */
export const ChildSettings = z.object({ parent: z.number().int(), time: z.number(), memoryMb: z.number(), job: FrameSizes, answer: FrameSizes });
export type ChildSettings = z.infer<typeof ChildSettings>;

/** The settings of a process started to read a file; undefined for one started for anything else. */
export function fileRole(argv: readonly string[] = process.argv): ChildSettings | undefined {
  const at = argv.indexOf(FILE_ROLE);
  return at < 0 ? undefined : ChildSettings.parse(JSON.parse(argv[at + 1] ?? ''));
}
