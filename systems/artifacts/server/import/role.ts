/**
 * What the system and the process it reads a file in have to agree on (`process.ts` starts it, `child.ts` is its side).
 */
import { z } from 'zod';

/** The argument that starts the system's entry in this role; its settings follow it. */
export const FILE_ROLE = 'fnloom-artifacts-file';
/** The pipe the answer comes by: libraries print to the others. */
export const ANSWER_PIPE = 3;
/** The byte it sends by that pipe, before its answer, once it is ready for its job. */
export const READY = new Uint8Array([6]);
/** What the process says when it ended itself for the memory it held. */
export const OVER_MEMORY = 'fnloom-artifacts: over the memory limit';

/** What the process is told as it starts: who started it, how long it may live (ms), and the memory it may hold. */
export const ChildSettings = z.object({ parent: z.number().int(), time: z.number(), memoryMb: z.number() });
export type ChildSettings = z.infer<typeof ChildSettings>;
