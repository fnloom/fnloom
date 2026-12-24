/**
 * The process a file from outside is read in: one for each file, started on the caller's own entry, with a heap limit,
 * a time limit and a small environment, and ended when it has answered. A worker thread wouldn't do: V8 ends the whole
 * process when a thread's heap runs out inside one of its own calls, and so does any crash in native code. Here a file
 * that does either ends its process alone, and is refused.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { scrubbedEnv } from '../supervise.ts';
import { FrameReader, FrameTooBig, frameOf, type FrameLimits } from './frame.ts';
import { ANSWER_PIPE, FILE_ROLE, OVER_MEMORY, READY, type ChildSettings } from './role.ts';

const MB = 1024 * 1024;
/** How long one job may take, in ms, the start of its process included: past the two minutes a document may take, which says so better. */
const TIMEOUT = 150_000;
/** The JavaScript heap a job may use, in MB. */
const HEAP_MB = 1_024;
/** What its process may hold beside the heap, in MB: the file and its pictures, the decoders, Node itself. */
const BESIDE_MB = 1_536;
const JOB: FrameLimits = { json: 16 * MB, bytes: 512 * MB };
const ANSWER: FrameLimits = { json: 64 * MB, bytes: 512 * MB };
/** How long past its time limit the process ends itself when nobody has ended it, in ms. */
const GRACE = 5_000;
/** How much of what it prints is kept, for why it ended. */
const TAIL = 8_000;

const WHYS = ['memory', 'too-slow', 'too-big', 'broken', 'no-process', 'stopped'] as const;
/** Why a file wasn't read. */
export type FileFailure = (typeof WHYS)[number];

/** What each failure says to the person. */
const SAID: Readonly<Record<FileFailure, string>> = {
  memory: 'Reading this file takes more memory than it may use, so it was stopped: split it into smaller files.',
  'too-slow': 'Reading this file took too long, so it was stopped: split it into smaller files.',
  'too-big': 'This file holds more than can be read from one file: split it into smaller files.',
  broken: 'Reading this file failed: the reader broke off. The file may be damaged; saving it anew in the program that made it may help.',
  'no-process': 'Word, Excel and PDF files are read in a separate process, and it couldn\'t be started here. An admin can see why in the log.',
  stopped: 'Reading this file was stopped.',
};

/** A file that couldn't be read in its process, and why; the message is for the person. */
export class FileProcessError extends Error {
  override readonly name = 'FileProcessError';
  readonly why: FileFailure;

  constructor(why: FileFailure, options?: ErrorOptions) {
    super(SAID[why], options);
    this.why = why;
  }

  /** Whether it was the file that ended its reading (trying again would do the same). */
  get broke(): boolean {
    return this.why !== 'no-process' && this.why !== 'stopped';
  }
}

/** What the process answers. */
export const FileAnswer = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown().optional() }),
  z.object({ ok: z.literal(false), error: z.object({ name: z.string(), message: z.string(), kind: z.string().optional(), why: z.enum(WHYS).optional() }) }),
]);
export type FileAnswer = z.infer<typeof FileAnswer>;

/** An error the job itself threw in its process, by its name (and `kind`, when it had one). */
export class FileJobError extends Error {
  readonly kind: string | undefined;

  constructor(name: string, message: string, kind?: string) {
    super(message);
    this.name = name;
    this.kind = kind;
  }
}

/** What does file jobs. */
export interface FileJobs {
  /** Do a job (plain data and bytes): its answer, a `FileJobError` for what it threw, or a `FileProcessError`. */
  run(job: unknown, signal?: AbortSignal): Promise<unknown>;
}

export interface FileProcessOptions {
  /** The entry to start: one that does a job when `fileRole()` says it was started for one. */
  readonly entry: URL;
  /** Arguments put before the role. */
  readonly args?: readonly string[];
  /** How many files are read at once (default 1). */
  readonly parallel?: number;
  readonly timeout?: number;
  readonly heapMb?: number;
  /** All the memory the process may hold (default: 1.5 GB more than its heap). */
  readonly memoryMb?: number;
  /** The largest job taken, its plain data and its bytes apart (default: 16 MB and 512 MB). */
  readonly jobSize?: FrameLimits;
  /** The largest answer taken (default: 64 MB and 512 MB). */
  readonly answerSize?: FrameLimits;
  /** Told when a process was stopped, died or couldn't start, for the log. */
  readonly onStopped?: (why: string) => void;
  /** Starts the process; tests give their own. */
  readonly start?: (program: string, args: string[], options: SpawnOptions) => ChildProcess;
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

/** Reads files, each in a process of its own; those past `parallel` wait their turn. */
export class FileProcess implements FileJobs {
  readonly #options: FileProcessOptions;
  readonly #stop = new AbortController();
  readonly #children = new Set<ChildProcess>();
  readonly #waiting: Array<() => void> = [];
  #running = 0;

  constructor(options: FileProcessOptions) {
    this.#options = options;
  }

  async run(job: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.#running >= (this.#options.parallel ?? 1)) { await new Promise<void>((done) => { this.#waiting.push(done); }); } else { this.#running += 1; }
    try {
      return await this.#do(job, signal);
    } finally {
      const next = this.#waiting.shift();
      if (next === undefined) { this.#running -= 1; } else { next(); }
    }
  }

  /** End the processes at work; their jobs and those waiting fail. */
  close(): void {
    this.#stop.abort();
    for (const child of this.#children) { child.kill('SIGKILL'); }
  }

  async #do(job: unknown, signal: AbortSignal | undefined): Promise<unknown> {
    const isStopped = (): boolean => this.#stop.signal.aborted || (signal?.aborted ?? false);
    if (isStopped()) { throw new FileProcessError('stopped'); }
    const { timeout = TIMEOUT, heapMb = HEAP_MB, memoryMb = heapMb + BESIDE_MB, args = [], jobSize = JOB, answerSize = ANSWER, onStopped, start = spawn } = this.#options;
    const settings: ChildSettings = { parent: process.pid, time: timeout + GRACE, memoryMb, job: jobSize, answer: answerSize };
    let child: ChildProcess;
    try {
      child = start(process.execPath, [...flagsOf(heapMb), fileURLToPath(this.#options.entry), ...args, FILE_ROLE, JSON.stringify(settings)], {
        env: scrubbedEnv(process.env), stdio: ['pipe', 'ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (error) {
      throw this.#notStarted(error);
    }
    this.#children.add(child);
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, fail) => {
      child.once('error', fail);
      // once its pipes are read to their end too
      child.once('close', (code, by) => { done({ code, signal: by }); });
    });
    // a failed start is told by whoever waits below
    ended.catch(() => undefined);
    let [printed, late, ready] = ['', false, false];
    const timer = setTimeout(() => { late = true; child.kill('SIGKILL'); }, timeout);
    const stopped = (): void => { child.kill('SIGKILL'); };
    signal?.addEventListener('abort', stopped, { once: true });
    try {
      child.stderr?.on('data', (chunk: Buffer) => { printed = (printed + chunk.toString('utf8')).slice(-TAIL); });
      const answered = this.#answerOf(child, () => { ready = true; });
      child.stdin?.on('error', () => undefined);
      for (const part of frameOf(job)) { child.stdin?.write(part); }
      const answer = await Promise.race([answered, ended.then(() => undefined, (error: unknown) => { throw this.#notStarted(error); })]);
      if (answer !== undefined) {
        if (answer.ok) { return answer.value; }
        const { name, message, kind, why } = answer.error;
        throw why === undefined ? new FileJobError(name, message, kind) : new FileProcessError(why);
      }
      const { code, signal: by } = await ended;
      if (isStopped()) { throw new FileProcessError('stopped'); }
      const memory = outOfMemory(by, printed);
      // it broke before it was ready: a flag or a package it can't start with
      if (!ready && !late && !memory) { throw this.#notStarted(/^.*Error.*$/m.exec(printed)?.[0] ?? `it ended with ${by ?? `code ${String(code)}`}`); }
      onStopped?.(late ? `it ran over ${String(timeout)} ms` : memory ? 'it ran out of memory' : `it ended with ${by ?? `code ${String(code)}`}`);
      throw new FileProcessError(late ? 'too-slow' : memory ? 'memory' : 'broken');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stopped);
      child.kill('SIGKILL');
      await ended.catch(() => undefined);
      this.#children.delete(child);
    }
  }

  /** The answer once it is whole (`ready` is told that the process is); nothing when the process ends without one, a refusal for one larger than is taken. */
  #answerOf(child: ChildProcess, ready: () => void): Promise<FileAnswer> {
    return new Promise((done, fail) => {
      const pipe = child.stdio[ANSWER_PIPE];
      if (!(pipe instanceof Readable)) { return; }
      const frame = new FrameReader(this.#options.answerSize ?? ANSWER);
      let first = true;
      pipe.on('error', () => undefined);
      pipe.on('data', (chunk: Buffer) => {
        try {
          const answer = frame.push(first ? chunk.subarray(READY.length) : chunk);
          if (first) { first = false; ready(); }
          if (answer !== undefined) { pipe.destroy(); done(FileAnswer.parse(answer.value)); }
        } catch (error) {
          pipe.destroy();
          fail(new FileProcessError(error instanceof FrameTooBig ? 'too-big' : 'broken', { cause: error }));
        }
      });
    });
  }

  /** A process that couldn't be started: the file isn't read at all, since reading it here could end this process. */
  #notStarted(error: unknown): FileProcessError {
    this.#options.onStopped?.(`its process couldn't be started: ${error instanceof Error ? error.message : String(error)}`);
    return new FileProcessError('no-process', { cause: error });
  }
}
