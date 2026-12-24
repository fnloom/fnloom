/**
 * The answers evals gave before, so the same question about the same content isn't asked and paid for again, and a run
 * that was stopped goes on from where it was. Kept in the system's cache folder, a file for each artifact and question
 * (the person, the instructions, the fields and the models), a line for each answer; an answer is written as soon as
 * it comes. Losing them only costs asking again.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Answer, Item, Unanswered } from './types.ts';

/** How long answers are kept after the last one of their question. */
const KEEP_FOR = 30 * 24 * 60 * 60 * 1000;

const Line = z.object({ k: z.string(), v: z.record(z.string(), z.union([z.string(), z.number()])), s: z.record(z.string(), z.number()).optional() });

/** A short name for some content. */
export function hashOf(...parts: ReadonlyArray<string | Uint8Array>): string {
  const hash = createHash('sha256');
  for (const part of parts) { hash.update(`${String(part.length)}:`).update(part); }
  return hash.digest('hex').slice(0, 32);
}

/** The answers to one question about one artifact. */
export class Remembered {
  readonly #file: string | undefined;
  readonly #answers = new Map<string, Answer>();
  /** The old answers go once the first new one comes, so asking for the cost first loses nothing. */
  #fresh: boolean;

  constructor(file?: string, fresh = false) {
    this.#file = file;
    this.#fresh = fresh;
    if (file === undefined || fresh || !existsSync(file)) { return; }
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      // a line cut short by a crash is only one answer to ask again
      try {
        const read = Line.safeParse(JSON.parse(line));
        if (read.success) { this.#answers.set(read.data.k, { values: read.data.v, ...(read.data.s === undefined ? {} : { sure: read.data.s }) }); }
      } catch { /* not a whole line */ }
    }
  }

  get(item: Item): Answer | undefined { return this.#answers.get(item.key); }

  keep(item: Item, answer: Answer): void {
    if (answer.fresh === true) { return; }
    this.#answers.set(item.key, answer);
    if (this.#file === undefined) { return; }
    if (this.#fresh) { rmSync(this.#file, { force: true }); this.#fresh = false; }
    appendFileSync(this.#file, `${JSON.stringify({ k: item.key, v: answer.values, ...(answer.sure === undefined ? {} : { s: answer.sure }) })}\n`);
  }
}

const Calls = z.array(z.object({ fn: z.string(), count: z.number(), failed: z.number() })).optional();
const Entry = z.object({
  k: z.string(),
  answer: z.object({ values: z.record(z.string(), z.union([z.string(), z.number()])), fresh: z.literal(true).optional(), calls: Calls }).optional(),
  failed: z.object({ why: z.string(), final: z.literal(true).optional(), calls: Calls }).optional(),
});

/** What became of an item. */
export interface Ended { readonly answer?: Answer; readonly failed?: Unanswered }

/**
 * What a run whose items called fns had done before it stopped to ask for more money, for the one run that goes on with
 * the rest. Items are known by their place and content: two alike were each done.
 */
export class Journal {
  readonly #file: string | undefined;
  readonly #ended: Map<string, Ended>;

  constructor(ended: Map<string, Ended>, file?: string) { this.#ended = ended; this.#file = file; }

  static #name(item: Item): string { return `${item.at}\n${item.key}`; }

  get(item: Item): Ended | undefined { return this.#ended.get(Journal.#name(item)); }

  keep(ended: ReadonlyArray<Ended & { readonly item: Item }>): void {
    const lines = ended.map(({ item, answer, failed }) => {
      const one: Ended = { ...(answer === undefined ? {} : { answer }), ...(failed === undefined ? {} : { failed }) };
      this.#ended.set(Journal.#name(item), one);
      return JSON.stringify({ k: Journal.#name(item), ...one });
    });
    if (this.#file !== undefined) { appendFileSync(this.#file, lines.map((line) => `${line}\n`).join('')); }
  }
}

/** The folder answers are kept in. */
export class EvalMemory {
  readonly #folder: string | undefined;
  /** The journals of runs that wait, without a folder. */
  readonly #journals = new Map<string, Map<string, Ended>>();

  /** `cache`: the system's cache folder; without one (tests) nothing is remembered between runs. */
  constructor(cache?: string) { this.#folder = cache === undefined ? undefined : join(cache, 'eval-answers'); }

  /** The answers to a question about an artifact; `fresh` starts over. */
  of(artifact: string, question: string, fresh: boolean): Remembered {
    if (this.#folder === undefined) { return new Remembered(); }
    const folder = join(this.#folder, artifact);
    mkdirSync(folder, { recursive: true });
    return new Remembered(join(folder, `${question}.jsonl`), fresh);
  }

  /** What was done before a run that goes on with the rest; empty for any other run. */
  journal(artifact: string, run: string): Journal {
    if (this.#folder === undefined) {
      const ended = this.#journals.get(run) ?? new Map<string, Ended>();
      this.#journals.set(run, ended);
      return new Journal(ended);
    }
    const folder = join(this.#folder, artifact);
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `run-${run}.jsonl`);
    const ended = new Map<string, Ended>();
    for (const line of existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []) {
      try {
        const { k, answer, failed } = Entry.parse(JSON.parse(line));
        ended.set(k, {
          ...(answer === undefined ? {} : { answer: { values: answer.values, ...(answer.fresh === undefined ? {} : { fresh: true }), ...(answer.calls === undefined ? {} : { calls: answer.calls }) } }),
          ...(failed === undefined ? {} : { failed: { why: failed.why, final: true, ...(failed.calls === undefined ? {} : { calls: failed.calls }) } }),
        });
      } catch { /* not a whole line */ }
    }
    return new Journal(ended, file);
  }

  /** Forget what was asked about an artifact that is gone. */
  forget(artifact: string): void {
    if (this.#folder !== undefined) { rmSync(join(this.#folder, artifact), { recursive: true, force: true }); }
  }

  /** Forget questions nobody asked for a while. */
  prune(now = Date.now()): void {
    if (this.#folder === undefined || !existsSync(this.#folder)) { return; }
    for (const artifact of readdirSync(this.#folder)) {
      const folder = join(this.#folder, artifact);
      const files = readdirSync(folder);
      const old = files.filter((file) => now - statSync(join(folder, file)).mtimeMs > KEEP_FOR);
      old.forEach((file) => { rmSync(join(folder, file), { force: true }); });
      if (old.length === files.length) { rmSync(folder, { recursive: true, force: true }); }
    }
  }
}
