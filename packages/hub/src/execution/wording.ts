/**
 * Run wording: the words a run says it is doing in its current phase, from its fn's status templates, then (for an
 * outside action such as an MCP tool) the templates a model wrote for it, then its kind's, then the hub's defaults
 * (core `resolveStatus`). A call's live words, once a model wrote them, take the place of the one-run words for their
 * phase. The run service stores them on the run and sends them with every `status` update, so the browser never builds
 * them; words that come later (action messages) are stored and sent as a `text` update.
 */
import { isSettled, phaseOf, resolveStatus, type FnRecord, type OutcomeWire, type Run, type RunId, type RunPhase, type RunStatus, type RunText } from '@fnloom/core';
import type { Catalog } from '../catalog/index.ts';
import type { EventBus } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import type { ActionMessages } from './action-messages.ts';

/** Where a run is going: its next status, and the attempt and outcome that come with it when they change. */
export interface RunStep {
  readonly status: RunStatus;
  readonly attempt?: number | undefined;
  readonly outcome?: OutcomeWire | undefined;
}

/** What wording reads and writes besides the catalog, to set words that come after a step (action messages). */
export interface WordingDeps {
  readonly store: HubStore;
  readonly bus: Pick<EventBus, 'publish'>;
}

/** Words runs from their fns' and kinds' status templates. */
export class RunWording {
  readonly #catalog: Pick<Catalog, 'fn' | 'kind'>;
  readonly #deps: WordingDeps | undefined;
  #actions: ActionMessages | undefined;

  constructor(catalog: Pick<Catalog, 'fn' | 'kind'>, deps?: WordingDeps) {
    this.#catalog = catalog;
    this.#deps = deps;
  }

  /** Word outside actions' runs with the words a model writes for them (action messages). */
  use(actions: ActionMessages): void {
    this.#actions = actions;
  }

  /**
   * The words for a run's next step, or undefined when its new status has no phase (approval, paused, cancelled,
   * undone: the chat words those itself). `fn` saves a lookup when the caller has the record already.
   */
  async text(run: Pick<Run, 'fn' | 'args' | 'attempt' | 'outcome'> & Partial<Pick<Run, 'id'>>, step: RunStep, fn?: FnRecord): Promise<RunText | undefined> {
    return this.#resolve(run, step, fn, true);
  }

  async #resolve(run: Pick<Run, 'fn' | 'args' | 'attempt' | 'outcome'> & Partial<Pick<Run, 'id'>>, step: RunStep, fn: FnRecord | undefined, actions: boolean): Promise<RunText | undefined> {
    const attempt = step.attempt ?? run.attempt;
    const phase = phaseOf(step.status, attempt);
    if (phase === undefined) return undefined;
    const record = fn ?? await this.#catalog.fn(run.fn);
    const kind = record === undefined || record.decl.kind === 'native' ? undefined : await this.#catalog.kind(record.decl.kind);
    const outcome = step.outcome ?? run.outcome;
    const written = actions ? await this.#actions?.templates(record, kind) : undefined;
    const values = { fn: run.fn, args: run.args, ...(outcome?.status === 'done' ? { output: outcome.result } : {}) };
    const text = resolveStatus([record?.decl.status, written, kind?.decl.status], phase, values);
    const live = run.id === undefined || !actions ? undefined : this.#actions?.liveText(run.id, phase, attempt);
    if (live !== undefined) return { ...text, one: live, written: true };
    if (written === undefined) return text;
    // written only when the action's own templates filled the line: a missing form, or one whose field the call didn't
    // give, leaves the generic words, which are not a model's
    const generic = resolveStatus([record?.decl.status, kind?.decl.status], phase, values);
    return text.one === generic.one && text.many === generic.many ? text : { ...text, written: true };
  }

  /** After a run was worded and stored: what action messages write for it comes later, and is set on it then. */
  after(run: Run, text: RunText | undefined): void {
    if (this.#actions === undefined || this.#deps === undefined) return;
    this.#actions.after(run, text, (id, phase, make) => this.#apply(id, phase, make), (id) => this.#reword(id));
  }

  /** Set new words on a run still in `phase`, and send them. */
  async #apply(id: RunId, phase: RunPhase, make: (current: RunText) => RunText | undefined): Promise<void> {
    const deps = this.#deps;
    if (deps === undefined) return;
    const run = await deps.store.table('runs').get(id);
    if (run?.text === undefined || run.text.phase !== phase || phaseOf(run.status, run.attempt) !== phase) return;
    const text = make(run.text);
    if (text === undefined || (text.one === run.text.one && text.many === run.text.many && text.written === run.text.written)) return;
    const updated = await deps.store.table('runs').update(id, { text });
    deps.bus.publish('run.update', { run: id, fn: updated.fn, update: { type: 'text', text }, ...(updated.session === undefined ? {} : { session: updated.session }) });
  }

  /** Word a run again for the phase it is in (its action's templates were just written). */
  async #reword(id: RunId): Promise<void> {
    const run = await this.#deps?.store.table('runs').get(id);
    if (run === undefined) return;
    const phase = phaseOf(run.status, run.attempt);
    // a settled run's words were its last; only a run still going (or just done) is worded again
    if (phase === undefined || (isSettled(run.status) && phase !== 'done' && phase !== 'failed')) return;
    const text = await this.text(run, { status: run.status });
    // only the generic words give way: live words that came first stay
    const generic = await this.#resolve(run, { status: run.status }, undefined, false);
    if (text === undefined || generic === undefined) return;
    await this.#apply(id, phase, (current) => (current.one === generic.one && current.many === generic.many ? text : undefined));
  }
}
