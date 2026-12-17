/**
 * One run's own controls wherever it shows (its details, the run page, the runs browser, a chat card, a background
 * chip): what the hub says the person may do to it now (`runControls`: stop, pause, resume, and what stopping it also
 * stops) and doing it (`controlRun`). Each run has one shared state, so a card and the details open beside it agree:
 * what was asked, until the run has got there ("Stopping…" until it has stopped), and how it ended by the person's hand.
 * The hub decides who may (the run's own person or an admin); the store only shows what it says.
 */
import { isSettled, type RunControls, type RunId, type RunStatus, type SessionControlAction } from '@fnloom/core';
import { reactive } from 'vue';
import type { ChatApi } from '../chat/api.ts';
import { problemText } from '../state/problems.ts';

/** The callers the controls use. */
export type RunControlsApi = Pick<ChatApi, 'runControls' | 'controlRun'>;

/** What the person can do to a run, in words a control shows. */
export type RunControlVerb = SessionControlAction;

/** One run's controls as the app shows them. */
export interface RunControlState {
  /** What the hub last said; undefined until it answers. */
  controls: RunControls | undefined;
  /** What the person asked and the hub accepted, until the run has got there (stopped, paused, going again). */
  pending: RunControlVerb | undefined;
  /** What the person is asking now, while the hub answers. */
  asking: RunControlVerb | undefined;
  /** What the person did here, once it took: the verb, and how many calls under it a stop stopped too. */
  done: { readonly action: RunControlVerb; readonly children: number } | undefined;
  /** Why the last ask failed or was refused, in words; '' when it didn't. */
  problem: string;
}

/** Whether a run in `status` has got where `verb` sends it. */
export function arrived(verb: RunControlVerb, status: RunStatus): boolean {
  switch (verb) {
    case 'cancel': return isSettled(status);
    case 'pause': return status === 'paused' || isSettled(status);
    case 'resume': return status !== 'paused';
  }
}

/** Every run's controls, read when a place shows a run that is going. */
export class RunControlsStore {
  readonly #api: RunControlsApi;
  readonly #states = new Map<RunId, RunControlState>();

  constructor(api: RunControlsApi) {
    this.#api = api;
  }

  /** A run's state, made the first time it is asked for (reactive: every place that shows the run follows it). */
  state(run: RunId): RunControlState {
    const known = this.#states.get(run);
    if (known !== undefined) { return known; }
    const made = reactive<RunControlState>({ controls: undefined, pending: undefined, asking: undefined, done: undefined, problem: '' });
    this.#states.set(run, made);
    return made;
  }

  /** Ask the hub what may be done to a run now; a failure keeps what was known. */
  async load(run: RunId): Promise<void> {
    const state = this.state(run);
    try {
      state.controls = await this.#api.runControls.call({ run });
    } catch {
      // a run that can't be read now offers nothing new; the place still shows the run
    }
  }

  /** The run moved on (a live update, a refresh): a verb asked of it is over once it has got there. */
  heard(run: RunId, status: RunStatus): void {
    const state = this.#states.get(run);
    if (state?.pending !== undefined && arrived(state.pending, status)) { state.pending = undefined; }
  }

  /** Stop, pause or resume a run; whether the hub took it (a refusal's reason is `problem`). */
  async act(run: RunId, action: RunControlVerb): Promise<boolean> {
    const state = this.state(run);
    if (state.asking !== undefined) { return false; }
    state.asking = action;
    state.problem = '';
    try {
      const answer = await this.#api.controlRun.call({ run, action });
      state.controls = answer.controls;
      if (!answer.accepted) {
        state.problem = answer.reason ?? "It couldn't do that now.";
        return false;
      }
      state.done = { action, children: answer.stoppedChildren };
      state.pending = arrived(action, answer.controls.status) ? undefined : action;
      return true;
    } catch (error) {
      state.problem = problemText(error, action === 'cancel' ? "Couldn't stop it." : action === 'pause' ? "Couldn't pause it." : "Couldn't resume it.");
      return false;
    } finally {
      state.asking = undefined;
    }
  }
}
