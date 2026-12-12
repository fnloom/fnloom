/**
 * The Setup guide and the tours (`docs/plans/setup-guide.md`): what the hub is set up with (`guideFacts`, asked again
 * whenever the guide opens, so its steps follow the hub), the person's own progress (`myGuide`, kept on the hub so it
 * follows them to every device), the tour running now, and the step a "Take me there" left from (for the way back).
 */
import type { GuideFacts, GuideMark, GuideProgress, GuideStepId, GuideTourId } from '@fnloom/core';
import { computed, shallowRef } from 'vue';
import type { GuideApi } from '../../api/guide.ts';
import { Loaded, Task } from '../../state/loaded.ts';
import { firstOpenStep, guideProgress, guideUntouched, opensItself, stepStates, withMark } from '../logic/steps.ts';
import { stepsFor, tourOf, withTourStep, type Tour, type TourStep } from '../logic/tours.ts';

/** The tour running now, and the step on screen. */
export interface ActiveTour {
  readonly tour: Tour;
  /** Its steps for this person (admin steps for admins only). */
  readonly steps: readonly TourStep[];
  readonly index: number;
}

/** The guide's state. */
export class GuideStore {
  readonly #api: GuideApi;
  readonly #clock: () => number;
  readonly #admin: () => boolean;
  /** What the hub is set up with, as last asked. */
  readonly facts = new Loaded<GuideFacts>();
  /** The person's progress; undefined until the hub has answered. */
  readonly progress = shallowRef<GuideProgress | undefined>(undefined);
  /** Saving the progress. */
  readonly saving = new Task();
  /** The tour running now. */
  readonly active = shallowRef<ActiveTour | undefined>(undefined);
  /** The Setup guide step a "Take me there" left from: a chip on the page it opened leads back. */
  readonly returnTo = shallowRef<GuideStepId | undefined>(undefined);

  /** Each step's state, once the facts are in. */
  readonly states = computed(() => {
    const facts = this.facts.value.value;
    return facts === undefined ? undefined : stepStates(facts, this.progress.value);
  });
  /** Steps done of all. */
  readonly overall = computed(() => (this.states.value === undefined ? undefined : guideProgress(this.states.value)));
  /** The step to open first. */
  readonly firstStep = computed<GuideStepId>(() => (this.states.value === undefined ? 'welcome' : firstOpenStep(this.states.value)));
  /** Whether the first-sign-in card shows: the progress is in, the person never put it away, and the guide isn't finished. */
  readonly promptShown = computed(() => {
    const progress = this.progress.value;
    return progress !== undefined && progress.promptDismissedAt === undefined && this.overall.value?.finished !== true;
  });

  constructor(api: GuideApi, admin: () => boolean, clock: () => number = Date.now) {
    this.#api = api;
    this.#admin = admin;
    this.#clock = clock;
  }

  /** Ask the hub for its facts and the person's progress. `quiet` refreshes without the loading state. */
  async load(quiet = false): Promise<void> {
    await Promise.all([
      this.facts.load(() => this.#api.guideFacts.call({}), 'Couldn’t read how the hub is set up.', quiet),
      this.loadProgress(),
    ]);
  }

  /** Ask for the person's progress only (the first-sign-in card needs nothing else). A failure leaves it unknown. */
  async loadProgress(): Promise<void> {
    try {
      this.progress.value = await this.#api.myGuide.call({});
    } catch {
      // the card stays away and the guide shows every step as not marked
    }
  }

  /**
   * Whether the Setup guide should open by itself now (`opensItself`): only an admin's hub is asked for its facts.
   * When it should, it is kept as shown at once (the card is put away), so it never opens itself again.
   */
  async autoOpen(): Promise<boolean> {
    if (!this.#admin()) { return false; }
    if (this.progress.value === undefined) { await this.loadProgress(); }
    const progress = this.progress.value;
    if (progress === undefined || !guideUntouched(progress)) { return false; }
    await this.facts.load(() => this.#api.guideFacts.call({}), 'Couldn’t read how the hub is set up.', true);
    const facts = this.facts.value.value;
    if (facts === undefined || !opensItself(facts, progress)) { return false; }
    void this.dismissPrompt();
    return true;
  }

  /** Keep a new progress: shown at once, then saved (what the hub kept wins). */
  async #save(next: GuideProgress): Promise<boolean> {
    this.progress.value = next;
    const outcome = await this.saving.run(() => this.#api.setMyGuide.call(next), 'Couldn’t save your progress.');
    if (outcome.ok) { this.progress.value = outcome.value; }
    return outcome.ok;
  }

  /** Mark a step done or skipped, or take its mark off (`undefined`). */
  mark(id: GuideStepId, mark: GuideMark | undefined): Promise<boolean> {
    return this.#save(withMark(this.progress.value ?? {}, id, mark, this.#clock()));
  }

  /** Put the first-sign-in card away for good (Not now, or opening the guide from it). */
  dismissPrompt(): Promise<boolean> {
    return this.#save({ ...this.progress.value, promptDismissedAt: this.#clock() });
  }

  /** Start a tour from its first step (or `at`). Unknown tours, admin tours for someone who isn't one, and tours with no steps for them don't start. */
  startTour(id: GuideTourId, at = 0): boolean {
    const tour = tourOf(id);
    const admin = this.#admin();
    if (tour === undefined || (tour.admin === true && !admin)) { return false; }
    const steps = stepsFor(tour, admin);
    if (steps.length === 0) { return false; }
    this.returnTo.value = undefined;
    this.#show({ tour, steps, index: Math.min(Math.max(at, 0), steps.length - 1) });
    return true;
  }

  /** Show a step and keep how far the tour got. */
  #show(active: ActiveTour): void {
    this.active.value = active;
    const done = active.index === active.steps.length - 1;
    void this.#save(withTourStep(this.progress.value ?? {}, active.tour.id, active.index, done, this.#clock()));
  }

  /** The next step, or the end after the last. */
  next(): void {
    const active = this.active.value;
    if (active === undefined) { return; }
    if (active.index >= active.steps.length - 1) { this.end(); return; }
    this.#show({ ...active, index: active.index + 1 });
  }

  /** The step before. */
  back(): void {
    const active = this.active.value;
    if (active === undefined || active.index === 0) { return; }
    this.active.value = { ...active, index: active.index - 1 };
  }

  /** End the tour where it is. */
  end(): void {
    this.active.value = undefined;
  }

  /** Forget everything on sign-out. */
  clear(): void {
    this.facts.reset();
    this.progress.value = undefined;
    this.active.value = undefined;
    this.returnTo.value = undefined;
  }
}
