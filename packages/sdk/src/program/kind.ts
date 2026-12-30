/**
 * What a kind whose payload holds gin programs (code's `program`, api's `request`) shares: the payload checked in the
 * world its lookups give (`ProgramKind.checked`), its problems for the kind's `check`, the deps its `describe` declares,
 * and the check a run uses, kept for the next runs (`ProgramCheckCache`): a payload never changes within a fn version,
 * so a run whose callees and named types read the same as when it was checked reuses that check instead of checking
 * the whole program again. Each run still reads them, so an edited callee or type is seen by the very next run.
 */
import type { ExprDef, TypeDef } from '@aeye/gin';
import type { QualifiedName } from '@fnloom/core';
import type { AuthoringError } from '../authoring.ts';
import type { KindCheckCtx } from '../declare.ts';
import { hub } from '../hub.ts';
import { programEnv } from './env.ts';
import { kindCheckLookups, kindRunLookups, type KindRunHub } from './lookups.ts';
import { storedProgramScope, type ProgramFn, type ProgramLookups, type ProgramScope } from './runtime.ts';

/** What a program kind's check finds, at the least: its problems and every fn its programs call. */
export interface KindProgramCheck {
  readonly problems: readonly string[];
  readonly calls: readonly QualifiedName[];
}

/** A payload checked: what the check found, and the gin world (types and callees) it was checked in. */
export interface CheckedPrograms<C extends KindProgramCheck> {
  readonly check: C;
  readonly program: ProgramScope;
}

/** How one program kind reads its payload: the types and programs its world is built from, and its own check. */
export interface ProgramKindSpec<S, C extends KindProgramCheck> {
  /** The named types its signature uses (args, returns, a response type, declared needs) and its programs. */
  world(spec: S): { readonly types: readonly TypeDef[]; readonly programs: readonly ExprDef[] };
  /**
   * The kind's check of the payload in that world (`checkProgram` over each program, plus the kind's own rules).
   * `readable` is false on a run: the gin code is for showing, so it needn't be written.
   */
  check(program: ProgramScope, spec: S, options: { readonly readable: boolean }): C;
}

/** What a kind's run gives a check it may reuse: the run's hub side, its fn and its person. */
export interface ProgramRunCtx extends KindRunHub {
  readonly run: { readonly fn: QualifiedName; readonly user: { readonly id: string } };
}

/**
 * Checked programs kept for the next runs: by key (fn, person and payload), for `FNLOOM_PROGRAM_CHECK_CACHE` ms, at
 * most `FNLOOM_PROGRAM_CHECK_CACHE_SIZE` at once, the least recently used dropped first. A kept value is reused only
 * when `valid` says it still holds (a program kind's: its callees and types read the same now); else it is made
 * again. Asks for one key while it is being made share that one. Only what `keep` accepts is kept (a check with
 * problems is not: a callee fixed meanwhile is seen at once).
 */
export class ProgramCheckCache {
  readonly #ttl: () => number;
  readonly #max: () => number;
  readonly #now: () => number;
  /** Kept values with when they were made, oldest use first (a Map keeps insertion order; a hit moves to the end). */
  readonly #kept = new Map<string, { readonly value: unknown; readonly at: number }>();
  readonly #checking = new Map<string, Promise<unknown>>();

  constructor(options: { readonly ttl?: number; readonly max?: number; readonly now?: () => number } = {}) {
    const { ttl, max } = options;
    this.#ttl = ttl === undefined ? () => programEnv.get('FNLOOM_PROGRAM_CHECK_CACHE') : () => ttl;
    this.#max = max === undefined ? () => programEnv.get('FNLOOM_PROGRAM_CHECK_CACHE_SIZE') : () => max;
    this.#now = options.now ?? Date.now;
  }

  /** How many checks are kept now. */
  get size(): number {
    return this.#kept.size;
  }

  /**
   * The value kept for `key` while fresh and `valid`, else `make`'s (kept when `keep` says so); concurrent asks for
   * one key share one `make`. A `valid` that throws counts as no longer valid.
   */
  async get<T>(key: string, make: () => Promise<T>, keep: (value: T) => boolean, valid?: (value: T) => Promise<boolean>): Promise<T> {
    const ttl = this.#ttl();
    if (ttl <= 0) return make();
    const kept = this.#kept.get(key);
    if (kept !== undefined) {
      this.#kept.delete(key);
      if (this.#now() - kept.at < ttl) {
        this.#kept.set(key, kept);
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- kept under this key by this method, as a T
        const value = kept.value as T;
        if (valid === undefined || await valid(value).catch(() => false)) return value;
        // another ask may have kept a newer value meanwhile: only this one is dropped
        if (this.#kept.get(key) === kept) this.#kept.delete(key);
      }
    }
    const running = this.#checking.get(key);
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- in flight under this key by this method, as a T
    if (running !== undefined) return running as Promise<T>;
    const made = (async () => {
      const value = await make();
      if (keep(value)) {
        this.#kept.set(key, { value, at: this.#now() });
        for (const oldest of this.#kept.keys()) {
          if (this.#kept.size <= this.#max()) break;
          this.#kept.delete(oldest);
        }
      }
      return value;
    })();
    this.#checking.set(key, made);
    try {
      return await made;
    } finally {
      this.#checking.delete(key);
    }
  }

  /** Forget every kept check. */
  clear(): void {
    this.#kept.clear();
  }
}

/** One lookup a check made, with its answer as JSON: a kept check holds while every one reads the same again. */
type LookupRead =
  | { readonly fn: QualifiedName; readonly answer: string }
  | { readonly types: readonly QualifiedName[]; readonly answer: string };

/** A kept run check: what it found and every lookup it was made from. */
interface KeptCheck<C extends KindProgramCheck> {
  readonly checked: CheckedPrograms<C>;
  readonly reads: readonly LookupRead[];
}

/** A lookup's answer as JSON text (a fn that isn't there: none). */
const answerText = (answer: unknown): string => answer === undefined ? 'none' : JSON.stringify(answer);

/** `lookups`, noting each fn and types lookup it answers (and how) in `reads`. */
function recordedLookups(lookups: ProgramLookups): { readonly lookups: ProgramLookups; readonly reads: LookupRead[] } {
  const reads: LookupRead[] = [];
  return {
    reads,
    lookups: {
      async fn(name): Promise<ProgramFn | undefined> {
        const answer = await lookups.fn(name);
        reads.push({ fn: name, answer: answerText(answer) });
        return answer;
      },
      async types(names) {
        const answer = await lookups.types(names);
        reads.push({ types: [...names], answer: JSON.stringify(answer) });
        return answer;
      },
    },
  };
}

/** `lookups` asked each fn, and each list of types, at most once (a failed lookup is asked again). */
function onceLookups(lookups: ProgramLookups): ProgramLookups {
  const asked = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, ask: () => Promise<T>): Promise<T> => {
    const known = asked.get(key);
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- kept under this key by this function, as a T
    if (known !== undefined) return known as Promise<T>;
    const answer = ask();
    asked.set(key, answer);
    void answer.catch(() => { asked.delete(key); });
    return answer;
  };
  return {
    fn: (name) => once(`fn\u0000${name}`, () => lookups.fn(name)),
    types: (names) => once(`types\u0000${names.join('\u0000')}`, () => lookups.types(names)),
  };
}

/** Whether every lookup a check was made from answers the same now (read all at once). */
async function readsSame(reads: readonly LookupRead[], lookups: ProgramLookups): Promise<boolean> {
  const now = await Promise.all(reads.map(async (read) => 'fn' in read ? answerText(await lookups.fn(read.fn)) : JSON.stringify(await lookups.types(read.types))));
  return now.every((answer, at) => answer === reads[at]?.answer);
}

/** One program kind's shared plumbing: check, describe's deps and a run's (reused) check. */
export class ProgramKind<S, C extends KindProgramCheck> {
  readonly #spec: ProgramKindSpec<S, C>;
  readonly #cache: ProgramCheckCache;

  constructor(spec: ProgramKindSpec<S, C>, options: { readonly cache?: ProgramCheckCache } = {}) {
    this.#spec = spec;
    this.#cache = options.cache ?? new ProgramCheckCache();
  }

  /** The payload checked in the world `lookups` give (every callee and named type read through them). */
  async checked(spec: S, lookups: ProgramLookups, options: { readonly readable?: boolean } = {}): Promise<CheckedPrograms<C>> {
    const program = await storedProgramScope(this.#spec.world(spec), lookups);
    return { check: this.#spec.check(program, spec, { readable: options.readable ?? true }), program };
  }

  /** The kind's `check`: the payload's problems, with fns and types as the hub declares them to the system. */
  async problems(spec: S, ctx: KindCheckCtx): Promise<string[]> {
    return [...(await this.checked(spec, kindCheckLookups(ctx))).check.problems];
  }

  /**
   * The check a run of `payload` uses. The run reads its callees (`hub/fns_get`) and named types (`ctx.types`) from
   * the hub every time; when the last clean check made for this fn and person read exactly the same, it is used as it
   * is, else the payload is checked now in what was read, without the display code. A run whose check has problems
   * fails it; a clean one is kept for the next runs. So a callee or type edited since is seen by the next run.
   */
  async forRun(spec: S, payload: unknown, ctx: ProgramRunCtx): Promise<CheckedPrograms<C>> {
    const key = `${ctx.run.fn}\u0000${ctx.run.user.id}\u0000${JSON.stringify(payload)}`;
    // one run reads each callee and type list once: a check made after a kept one no longer held uses what was read
    const lookups = onceLookups(kindRunLookups(ctx));
    const kept = await this.#cache.get<KeptCheck<C>>(key, async () => {
      const recorded = recordedLookups(lookups);
      return { checked: await this.checked(spec, recorded.lookups, { readable: false }), reads: recorded.reads };
    }, (made) => made.checked.check.problems.length === 0, (made) => readsSame(made.reads, lookups));
    return kept.checked;
  }

  /** The deps a payload's fn declares: the fns it calls, and `hub/fns_get` to read their signatures when it runs. */
  deps(calls: readonly QualifiedName[]): QualifiedName[] {
    return calls.length === 0 ? [] : [...calls, hub.fns.fns_get.name];
  }
}

/** Build a program kind's shared plumbing (one per kind, so its runs share one check cache). */
export function programKind<S, C extends KindProgramCheck>(spec: ProgramKindSpec<S, C>, options: { readonly cache?: ProgramCheckCache } = {}): ProgramKind<S, C> {
  return new ProgramKind(spec, options);
}

/** Why an authoring agent gave up, in words, with its last problems: what a make_* fn fails with and tells. */
export function authoringFailure(error: AuthoringError): string {
  return error.problems.length === 0 ? error.message : `${error.message} Its last problems: ${error.problems.join(' ')}`;
}
