/**
 * Worker tasks run in a process of their own, one each, for when no worker takes a task the hub must not run itself: one
 * that reads a Word, Excel or PDF file (`tasksApart`). It is the hub's own entry again, started as `worker` with the
 * file role (`worker-main.ts`), so it runs the hub's code whichever way the hub was started or bundled.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Json } from '@fnloom/core';
import { FileJobError, FileProcess, serveFileJob, type ChildSettings, type FileJobs, type FileProcessOptions } from '@fnloom/sdk/server/file-process';
import { z } from 'zod';
import { HUB_TASKS, TaskRefused, type TaskOutput } from './tasks.ts';

/** How many run at once. */
const PARALLEL = 2;

const TaskJob = z.object({ task: z.string(), input: z.json(), blobs: z.array(z.instanceof(Uint8Array)) });
const TaskAnswer = z.object({ output: z.json(), blobs: z.array(z.object({ bytes: z.instanceof(Uint8Array), mime: z.string() })) });

/** The hub's entry: `main.ts`, or the one file it was bundled into (this one). */
function hubEntry(): URL {
  const source = new URL('../main.ts', import.meta.url);
  return existsSync(fileURLToPath(source)) ? source : new URL(import.meta.url);
}

/** Processes on the hub's entry. */
export function hubFileProcess(options: Partial<FileProcessOptions> = {}): FileProcess {
  return new FileProcess({ entry: hubEntry(), args: ['worker'], parallel: PARALLEL, ...options });
}

/** Run a task in a process of its own. */
export async function runApart(files: FileJobs, task: string, input: Json, blobs: readonly Uint8Array[], signal: AbortSignal): Promise<TaskOutput> {
  try {
    return TaskAnswer.parse(await files.run({ task, input, blobs }, signal));
  } catch (error) {
    throw error instanceof FileJobError && error.kind !== undefined ? new TaskRefused(error.message, error.kind) : error;
  }
}

/** Do the one task this process was started for. */
export function serveTaskJob(settings: ChildSettings): void {
  serveFileJob(settings, async (job) => {
    const { task, input, blobs } = TaskJob.parse(job);
    const def = HUB_TASKS.get(task);
    if (def === undefined) throw new TaskRefused(`there is no task ${task}`, 'NoTask');
    return def.run(input, blobs, new AbortController().signal, () => undefined);
  });
}
