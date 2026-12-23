/**
 * The process a file from outside is read in: one for each file, the SDK's (`FileProcess`), started on the system's own
 * entry with a heap limit, a limit on all its memory, a time limit and a small environment, and ended when it has
 * answered. What it says of a file it couldn't read is told here in an import's words, as an `ImportRefused`.
 */
import { FileJobError, FileProcess, FileProcessError, type FileProcessOptions } from '@fnloom/sdk/server/file-process';
import type { FileJob } from './jobs.ts';
import { ANSWER_LIMITS, ImportRefused, JOB_LIMITS, REFUSALS } from './limits.ts';

/** How long one job may take, in ms, the start of its process included. */
const TIMEOUT = 120_000;
/** The JavaScript heap a job may use, in MB. */
const HEAP_MB = 1_024;
/** All the memory its process may hold, in MB: the heap, the file and its pictures, the decoders, Node itself. */
const MEMORY_MB = 2_560;

/** What does file jobs (tests do them where they are). */
export interface FileJobs {
  run(job: FileJob): Promise<unknown>;
}

export interface ImportProcessOptions extends Omit<FileProcessOptions, 'parallel' | 'jobSize' | 'answerSize' | 'onStopped'> {
  /** Told when a process was stopped or died, for the log. */
  readonly onStopped?: (why: string, job: string) => void;
}

/** The refusal of a file that took too much; a PDF can be taken in parts. */
function tooMuch(why: 'memory' | 'too-slow', job: FileJob): ImportRefused {
  const said = why === 'memory' ? 'Reading this file takes more memory than an import may use, so it was stopped.' : 'Reading this file took too long, so it was stopped.';
  return new ImportRefused(why, job.job === 'read' && /\.pdf$/i.test(job.name) ? `${said} Import some of its pages at a time (pages: "1-100").` : said);
}

/** What a job failed with, in an import's words: a refusal of its reader's with its reason, or what ended its process. */
function refusalOf(error: unknown, job: FileJob): unknown {
  if (error instanceof FileJobError) {
    const why = REFUSALS.find((one) => one === error.kind);
    return why === undefined ? error : new ImportRefused(why, error.message);
  }
  if (!(error instanceof FileProcessError)) { return error; }
  switch (error.why) {
    case 'memory': case 'too-slow': return tooMuch(error.why, job);
    case 'too-big': return new ImportRefused('too-big', 'This file holds more than an import may bring.');
    case 'broken': return new ImportRefused('unreadable', 'Reading this file failed: the reader broke off. The file may be damaged; saving it anew in its own program can help.');
    case 'no-process': return new ImportRefused('no-process', NO_PROCESS);
    case 'stopped': return new Error('The system is stopping.');
  }
}

/** Does file jobs one at a time, each in a process of its own. */
export class ImportProcess implements FileJobs {
  readonly #files: FileProcess;
  /** The jobs not done yet, the one at work first. */
  readonly #jobs: FileJob[] = [];

  constructor({ onStopped, ...options }: ImportProcessOptions) {
    this.#files = new FileProcess({
      timeout: TIMEOUT, heapMb: HEAP_MB, memoryMb: MEMORY_MB, ...options, jobSize: JOB_LIMITS, answerSize: ANSWER_LIMITS,
      onStopped: (why) => { onStopped?.(why, this.#jobs[0]?.job ?? ''); },
    });
  }

  /** Do a job once those before it are done; a file that can't be read, or that ends its process, throws `ImportRefused`. */
  async run(job: FileJob): Promise<unknown> {
    this.#jobs.push(job);
    try {
      return await this.#files.run(job);
    } catch (error) {
      throw refusalOf(error, job);
    } finally {
      this.#jobs.splice(this.#jobs.indexOf(job), 1);
    }
  }

  /** End the process at work; its job and those waiting fail. */
  close(): void {
    this.#files.close();
  }
}

/** Why no file is read where the system may not start a process. */
export const NO_PROCESS = "Files are read in a separate process, so that a broken one can't bring the system down, and this one couldn't be started here. An admin can see why in the artifacts system's log.";
