/**
 * What a kind whose payload holds gin programs (code's `program`, api's `request`) shares: the payload checked in the
 * world its lookups give (`ProgramKind.checked`), its problems for the kind's `check`, the deps its `describe` declares,
 * and the check a run uses, kept for the next runs (`ProgramCheckCache`): a payload never changes within a fn version,
 * so a run doesn't read every callee from the hub and check the whole program again each time.
 */
import type { ExprDef, TypeDef } from '@aeye/gin';
import type { QualifiedName } from '@fnloom/core';
import type { AuthoringError } from '../authoring.ts';
import type { KindCheckCtx } from '../declare.ts';
import { hub } from '../hub.ts';
import { programEnv } from './env.ts';
import { kindCheckLookups, kindRunLookups, type KindRunHub } from './lookups.ts';
import { storedProgramScope, type ProgramLookups, type ProgramScope } from './runtime.ts';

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
 * Checked programs kept for the next runs: by fn, person and payload, for `FNLOOM_PROGRAM_CHECK_CACHE` ms (callees
 * and types may change while a payload doesn't), at most `FNLOOM_PROGRAM_CHECK_CACHE_SIZE` at once, the least recently
 * used dropped first. Runs that ask for one key at once share one check. Only what `keep` accepts is kept (a check
 * with problems is not: a callee fixed meanwhile is seen at once).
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

  /** The value kept for `key`, else `make`'s (kept when `keep` says so); concurrent asks for one key share one `make`. */
  async get<T>(key: string, make: () => Promise<T>, keep: (value: T) => boolean): Promise<T> {
    const ttl = this.#ttl();
    if (ttl <= 0) return make();
    const kept = this.#kept.get(key);
    if (kept !== undefined) {
      this.#kept.delete(key);
      if (this.#now() - kept.at < ttl) {
        this.#kept.set(key, kept);
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- kept under this key by this method, as a T
        return kept.value as T;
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
   * The check a run of `payload` uses: the last one made for this fn and person when it is fresh and was clean, else
   * one made now from the run's lookups (callees through `hub/fns_get`, types through `ctx.types`), without the
   * display code. A run whose check has problems fails it; a clean one is kept for the next runs.
   */
  forRun(spec: S, payload: unknown, ctx: ProgramRunCtx): Promise<CheckedPrograms<C>> {
    const key = `${ctx.run.fn}\u0000${ctx.run.user.id}\u0000${JSON.stringify(payload)}`;
    return this.#cache.get(key, () => this.checked(spec, kindRunLookups(ctx), { readable: false }), (checked) => checked.check.problems.length === 0);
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
