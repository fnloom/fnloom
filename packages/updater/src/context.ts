/**
 * What an updater works with (`UpdaterContext`): the verified plan, journaled steps, the control channel to the old
 * hub and the launcher, questions to people, progress, and the compatibility checker.
 *
 * - **Steps** (`u.step(id, fn)`) are journaled (`journal.jsonl` in the update's own folder): a step marked done is
 *   skipped when a stopped updater is started again, a step marked started runs again. Every command a step sends
 *   carries a key (`<update>:<step>:<n>`), and the host answers a key it has already done with the stored result, so a
 *   re-run step never makes a second backup or starts a second hub.
 * - **Dry run**: every command that changes something is sent with `dryRun`, and the host answers what it would do;
 *   questions to people are not asked.
 */
import { CheckFacts, ProbeAnswer, ReleaseArtifact, type CheckReport, type CombinedUpdate } from '@fnloom/core';
import { z } from 'zod';
import { evaluate, probes } from './checker.ts';

/**
 * Where a command goes: the active hub (the one new connections go to), the launcher, or one hub process by the id the
 * launcher gave it (`instance:i2`): during a rolling update the old hub is no longer the active one once the front door
 * switched, so the updater names it.
 */
export type ControlTarget = 'hub' | 'launcher' | `instance:${string}`;

/** How the updater sends commands (over the launcher's IPC channel; in tests, straight to fakes). */
export interface ControlChannel {
  call(to: ControlTarget, command: string, args: object, options: { readonly key?: string; readonly dryRun?: boolean }): Promise<unknown>;
}

/** The journal of steps (a file; in tests, memory). */
export interface Journal {
  /** The state recorded for a step, and its result when done. */
  read(): Promise<ReadonlyMap<string, { readonly state: 'started' | 'done'; readonly result?: unknown }>>;
  write(entry: { readonly step: string; readonly state: 'started' | 'done'; readonly result?: unknown; readonly at: number }): Promise<void>;
}

/**
 * The plan the hub gives the updater (`plan.read`): the update, the versions, the combined path (made by the hub with
 * `combinePath` from the verified manifests), the target's artifacts, whether it is a dry run, and the limits in ms
 * (how long the old hub may finish its work, 1 hour; the hard limit; how long the new one has to start and be ready).
 */
export const UpdaterPlan = z.object({
  update: z.string(),
  from: z.string(),
  to: z.string(),
  combined: z.custom<CombinedUpdate>((value) => typeof value === 'object' && value !== null && 'to' in value && 'destructive' in value),
  artifacts: z.array(ReleaseArtifact),
  dryRun: z.boolean(),
  timeouts: z.object({ drainSoft: z.number(), drainHard: z.number(), start: z.number(), ready: z.number(), probation: z.number().default(300_000) }),
  /** Start the new version beside the running one and move work over (the hub decided it can); false: a short stop. */
  rolling: z.boolean().default(false),
  /**
   * Already agreed to before the installer started: an automatic install whose settings allow its data changes, or an
   * install an organization approved after its dry run. The workflow asks nobody to go ahead.
   */
  confirmed: z.boolean().default(false),
  /** The organization's policy treats a check's warnings like its blocks. */
  blockOnWarn: z.boolean().default(false),
});
export type UpdaterPlan = z.infer<typeof UpdaterPlan>;

/** A question for a person, answered in the app with a gin type. */
export interface UpdaterQuestion {
  readonly id: string;
  readonly to?: string;
  readonly title: string;
  readonly why?: string;
  readonly type: object;
  readonly default?: string | number | boolean;
}

/** What `person.ask` answers, and the state of a question. */
const Asked = z.object({ id: z.string() });
const AskState = z.object({ status: z.string(), answer: z.unknown().optional() });

/** Thrown to end an update on purpose (blocked, cancelled), with what to tell people. */
export class UpdateStop extends Error {
  readonly state: 'failed' | 'cancelled';

  constructor(state: 'failed' | 'cancelled', message: string) {
    super(message);
    this.state = state;
  }
}

/** The updater's context. */
export class UpdaterContext {
  readonly #channel: ControlChannel;
  readonly #journal: Journal;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #clock: () => number;
  #plan: UpdaterPlan | undefined;
  #step = 'start';
  #n = 0;
  /** Results of what each step did, for a dry run's plan. */
  readonly done: Array<{ step: string; result: unknown }> = [];

  constructor(options: { readonly channel: ControlChannel; readonly journal: Journal; readonly sleep?: (ms: number) => Promise<void>; readonly clock?: () => number }) {
    this.#channel = options.channel;
    this.#journal = options.journal;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#clock = options.clock ?? Date.now;
  }

  /** The plan (read once from the hub). */
  get plan(): UpdaterPlan {
    if (this.#plan === undefined) throw new Error('the plan is read first (u.load())');
    return this.#plan;
  }

  /** Read the plan from the hub. */
  async load(): Promise<UpdaterPlan> {
    this.#plan = UpdaterPlan.parse(await this.#channel.call('hub', 'plan.read', {}, {}));
    return this.#plan;
  }

  /** Send a command; mutating ones carry this step's next key and the dry run flag. */
  async command(to: ControlTarget, command: string, args: object = {}): Promise<unknown> {
    this.#n += 1;
    return this.#channel.call(to, command, args, { key: `${this.#plan?.update ?? 'update'}:${this.#step}:${String(this.#n)}`, dryRun: this.#plan?.dryRun === true });
  }

  /** A journaled step: skipped when done before (its recorded result is returned), run again when only started. */
  async step(id: string, run: () => Promise<unknown>): Promise<unknown> {
    const recorded = (await this.#journal.read()).get(id);
    if (recorded?.state === 'done') return recorded.result;
    this.#step = id;
    this.#n = 0;
    await this.#journal.write({ step: id, state: 'started', at: this.#clock() });
    await this.progress(id);
    const result = await run();
    await this.#journal.write({ step: id, state: 'done', result, at: this.#clock() });
    this.done.push({ step: id, result });
    return result;
  }

  /** Tell the Update panel where it is. */
  async progress(step: string, message?: string): Promise<void> {
    await this.#channel.call('hub', 'progress.report', { step, ...(message === undefined ? {} : { message }) }, {}).catch(() => undefined);
  }

  /** Ask a person and wait for the answer (a dry run takes the default). */
  async ask(question: UpdaterQuestion, every = 2_000): Promise<unknown> {
    if (this.plan.dryRun) return question.default ?? null;
    const asked = Asked.parse(await this.command('hub', 'person.ask', question));
    for (;;) {
      const state = AskState.parse(await this.#channel.call('hub', 'person.answer', { ask: asked.id }, {}));
      if (state.status === 'answered') return state.answer ?? null;
      if (state.status === 'cancelled') throw new UpdateStop('cancelled', 'The question was cancelled.');
      await this.#sleep(every);
    }
  }

  /** Wait for the answer to a question the hub asked itself (its id), as `ask` waits for its own. */
  async waitFor(ask: string, every = 2_000): Promise<unknown> {
    for (;;) {
      const state = AskState.parse(await this.#channel.call('hub', 'person.answer', { ask }, {}));
      if (state.status === 'answered') return state.answer ?? null;
      if (state.status === 'cancelled') throw new UpdateStop('cancelled', 'The question was cancelled.');
      await this.#sleep(every);
    }
  }

  /** The compatibility check: facts and probe answers from the hub, the report from the checker. */
  async check(): Promise<CheckReport> {
    const facts = CheckFacts.parse(await this.#channel.call('hub', 'facts.read', {}, {}));
    const target = { combined: this.plan.combined, artifacts: this.plan.artifacts, checker: this.plan.to };
    const answers: ProbeAnswer[] = [];
    for (const probe of probes(facts, target)) {
      answers.push(ProbeAnswer.parse(await this.#channel.call('hub', 'db.probe', probe, {})));
    }
    return evaluate(facts, answers, target);
  }

  /** Wait (polling). */
  sleep(ms: number): Promise<void> {
    return this.#sleep(ms);
  }

  now(): number {
    return this.#clock();
  }
}

/** A journal in memory (tests, dry runs). */
export function memoryJournal(): Journal & { readonly entries: Array<{ step: string; state: 'started' | 'done'; result?: unknown }> } {
  const entries: Array<{ step: string; state: 'started' | 'done'; result?: unknown }> = [];
  return {
    entries,
    read: () => Promise.resolve(new Map(entries.map((e) => [e.step, e]))),
    write: (entry) => { entries.push(entry); return Promise.resolve(); },
  };
}
