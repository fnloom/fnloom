/**
 * The process a file from outside is read in: one for each file, started on the system's own entry, with a heap limit,
 * a time limit and a small environment, and ended when it has answered. A worker thread wouldn't do: V8 ends the whole
 * process when a thread's heap runs out inside one of its own calls (a large `JSON.parse`), and so does any crash in
 * native code. Here a file that does either ends its process alone, and is refused.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { scrubbedEnv } from '@fnloom/sdk/server';
import { z } from 'zod';
import { FrameReader, FrameTooBig, frameOf } from './frame.ts';
import type { FileJob } from './jobs.ts';
import { ANSWER_LIMITS, ImportRefused, REFUSALS } from './limits.ts';
import { ANSWER_PIPE, FILE_ROLE, OVER_MEMORY, READY, type ChildSettings } from './role.ts';

/** How long one job may take, in ms, the start of its process included. */
const TIMEOUT = 120_000;
/** The JavaScript heap a job may use, in MB. */
const HEAP_MB = 1_024;
/** All the memory its process may hold, in MB: the heap, the file and its pictures, the decoders, Node itself. */
const MEMORY_MB = 2_560;
/** How long past its time limit the process ends itself when the system hasn't ended it, in ms. */
const GRACE = 5_000;
/** How much of what it prints is kept, for why it ended. */
const TAIL = 8_000;

/** What does file jobs (tests do them where they are). */
export interface FileJobs {
  run(job: FileJob): Promise<unknown>;
}

export interface FileProcessOptions {
  /** The system's entry, which does a job when started in `FILE_ROLE`. */
  readonly entry: URL;
  readonly timeout?: number;
  readonly heapMb?: number;
  readonly memoryMb?: number;
  /** Told when a process was stopped or died, for the log. */
  readonly onStopped?: (why: string, job: string) => void;
  /** Starts the process; tests give their own. */
  readonly start?: (program: string, args: string[], options: SpawnOptions) => ChildProcess;
}

const Answer = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown().optional() }),
  z.object({ ok: z.literal(false), error: z.object({ name: z.string(), message: z.string(), why: z.enum(REFUSALS).optional() }) }),
]);

/** The refusal of a file that took too much; a PDF can be taken in parts. */
function tooMuch(why: 'memory' | 'too-slow', job: FileJob): ImportRefused {
  const said = why === 'memory' ? 'Reading this file takes more memory than an import may use, so it was stopped.' : 'Reading this file took too long, so it was stopped.';
  return new ImportRefused(why, job.job === 'read' && /\.pdf$/i.test(job.name) ? `${said} Import some of its pages at a time (pages: "1-100").` : said);
}

/** An error answer as an error again: a refusal with its reason. */
function errorOf({ name, message, why }: { name: string; message: string; why?: (typeof REFUSALS)[number] | undefined }, job: FileJob): Error {
  if (why === 'memory') { return tooMuch(why, job); }
  return why === undefined ? Object.assign(new Error(message), { name }) : new ImportRefused(why, message);
}

/** Whether a process that ended without an answer ran out of memory, by what it printed or by who ended it. */
function outOfMemory(signal: NodeJS.Signals | null, printed: string): boolean {
  // a SIGKILL that isn't ours is the kernel's, for memory
  return signal === 'SIGKILL' || printed.includes(OVER_MEMORY) || /heap limit|out of memory|allocation failed|allocation of \d+ bytes failed|bad_alloc/i.test(printed);
}

/** Node's flags for the process: this one's (the loader, the network guard, its permissions), but not what is for this one alone. */
function flagsOf(heapMb: number): string[] {
  const flags = process.execArgv.filter((flag) => !/^--(inspect|max-old-space-size|allow-child-process)/.test(flag));
  return [...flags, `--max-old-space-size=${String(heapMb)}`];
}

/** Does file jobs one at a time, each in a process of its own. */
export class FileProcess implements FileJobs {
  readonly #options: FileProcessOptions;
  readonly #stop = new AbortController();
  #last: Promise<unknown> = Promise.resolve();
  #child: ChildProcess | undefined;

  constructor(options: FileProcessOptions) {
    this.#options = options;
  }

  /** Do a job once those before it are done; a file that can't be read, or that ends its process, throws `ImportRefused`. */
  run(job: FileJob): Promise<unknown> {
    const done = this.#last.then(() => this.#do(job));
    this.#last = done.catch(() => undefined);
    return done;
  }

  /** End the process at work; its job and those waiting fail. */
  close(): void {
    this.#stop.abort(new Error('The system is stopping.'));
    this.#child?.kill('SIGKILL');
  }

  async #do(job: FileJob): Promise<unknown> {
    this.#stop.signal.throwIfAborted();
    const { timeout = TIMEOUT, heapMb = HEAP_MB, memoryMb = MEMORY_MB, onStopped, start = spawn } = this.#options;
    const settings: ChildSettings = { parent: process.pid, time: timeout + GRACE, memoryMb };
    let child: ChildProcess;
    try {
      child = start(process.execPath, [...flagsOf(heapMb), fileURLToPath(this.#options.entry), FILE_ROLE, JSON.stringify(settings)], {
        env: scrubbedEnv(process.env), stdio: ['pipe', 'ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (error) {
      throw this.#notStarted(error, job);
    }
    this.#child = child;
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, fail) => {
      child.once('error', fail);
      // once its pipes are read to their end too
      child.once('close', (code, signal) => { done({ code, signal }); });
    });
    // a failed start is told by whoever waits below
    ended.catch(() => undefined);
    let [printed, late, ready] = ['', false, false];
    const timer = setTimeout(() => { late = true; child.kill('SIGKILL'); }, timeout);
    try {
      child.stderr?.on('data', (chunk: Buffer) => { printed = (printed + chunk.toString('utf8')).slice(-TAIL); });
      const answered = this.#answerOf(child, () => { ready = true; });
      child.stdin?.on('error', () => undefined);
      for (const part of frameOf(job)) { child.stdin?.write(part); }
      const answer = await Promise.race([answered, ended.then(() => undefined, (error: unknown) => { throw this.#notStarted(error, job); })]);
      if (answer !== undefined) {
        if (!answer.ok) { throw errorOf(answer.error, job); }
        return answer.value;
      }
      const { code, signal } = await ended;
      this.#stop.signal.throwIfAborted();
      // it broke before it had the file: a flag or a package it can't start with
      if (!ready && !late && !outOfMemory(signal, printed)) { throw this.#notStarted(/^.*Error.*$/m.exec(printed)?.[0] ?? `it ended with ${signal ?? `code ${String(code)}`}`, job); }
      const why = late ? `it ran over ${String(timeout)} ms` : outOfMemory(signal, printed) ? 'it ran out of memory' : `it ended with ${signal ?? `code ${String(code)}`}`;
      onStopped?.(why, job.job);
      if (late) { throw tooMuch('too-slow', job); }
      throw outOfMemory(signal, printed) ? tooMuch('memory', job) : new ImportRefused('unreadable', 'Reading this file failed: the reader broke off. The file may be damaged; saving it anew in its own program can help.');
    } finally {
      clearTimeout(timer);
      child.kill('SIGKILL');
      await ended.catch(() => undefined);
      this.#child = undefined;
    }
  }

  /** The answer once it is whole (`ready` is told that the process is); nothing when the process ends without one, a refusal for one larger than is taken. */
  #answerOf(child: ChildProcess, ready: () => void): Promise<z.infer<typeof Answer>> {
    return new Promise((done, fail) => {
      const pipe = child.stdio[ANSWER_PIPE];
      if (!(pipe instanceof Readable)) { return; }
      const frame = new FrameReader(ANSWER_LIMITS);
      let first = true;
      pipe.on('error', () => undefined);
      pipe.on('data', (chunk: Buffer) => {
        try {
          const answer = frame.push(first ? chunk.subarray(READY.length) : chunk);
          if (first) { first = false; ready(); }
          if (answer !== undefined) { pipe.destroy(); done(Answer.parse(answer.value)); }
        } catch (error) {
          pipe.destroy();
          fail(error instanceof FrameTooBig ? new ImportRefused('too-big', 'This file holds more than an import may bring.') : new Error('Reading the file gave no answer that can be read.', { cause: error }));
        }
      });
    });
  }

  /** A process that couldn't be started: the file isn't read at all, since reading it in the system could end the system. */
  #notStarted(error: unknown, job: FileJob): Error {
    const problem = error instanceof Error ? error.message : String(error);
    this.#options.onStopped?.(`its process couldn't be started: ${problem}`, job.job);
    return new ImportRefused('no-process', NO_PROCESS);
  }
}

/** Why no file is read where the system may not start a process. */
export const NO_PROCESS = "Files are read in a separate process, so that a broken one can't bring the system down, and this one couldn't be started here. An admin can see why in the artifacts system's log.";
