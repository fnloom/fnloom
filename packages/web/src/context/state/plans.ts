/**
 * Plans (`hub/plan`) in the app: the Context page's Plans list and the plan modal that a
 * chat card or the list opens. The open plan is read from the hub (its run's saved result, as it is now); answering
 * sends one question's picks and words and shows the plan the hub answers with. A live context event (a plan item
 * changed) reloads the list and the open plan quietly. Planning itself (a new plan, planning deeper, research) runs as a
 * fn in a chat, so its progress shows on a card there; the research form reads what it may offer first (`choices`).
 * Beside the plan, its people-only notes (`notes`: why a question matters, pros and cons, pictures, knobs used, staged
 * items' quotes and checks) are read for the viewer; a knob's answer (`knobbed`) replaces the plan and that question's notes.
 * Admins read and save the plan agent's settings (`agent`).
 */
import type { ContextAnswerArgs, ContextAnswerResult, ContextPlansPage, FnSearchPage, ContextPlanView, PlanAgentDef, PlanAgentView, PlanAnswer, PlanKnobAction, PlanKnobResult, PlanNotesView, PlanReason, PlanResearchChoices, RunId } from '@fnloom/core';
import { ref } from 'vue';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { ContextApi } from '../api/context.ts';

/** The callers plans use. */
export type PlansApi = Pick<ContextApi, 'plans' | 'plan' | 'answerPlan' | 'searchPlan' | 'researchChoices' | 'planNotes' | 'planAgent' | 'setPlanAgent'>;

/** Plans. */
export class ContextPlansStore {
  readonly #api: PlansApi;
  readonly list = new Loaded<ContextPlansPage>();
  /** The plan open in the modal. */
  readonly open = new Loaded<ContextPlanView>();
  readonly answering = new Task();
  /** The question an answer is on its way for, so only its controls wait. */
  readonly busyQuestion = ref('');
  /** Where planning deeper would help, from the last answer (the questions to offer "Plan deeper here" on). */
  readonly deeper = ref<readonly string[]>([]);
  /** The open plan's people-only notes (questions', staged items' with their matches) and its last research's args. */
  readonly notes = new Loaded<PlanNotesView>();
  /** The question a knob is running on, and which knob (its spinner). */
  readonly knobbing = ref<{ readonly question: string; readonly knob: PlanKnobAction } | undefined>(undefined);
  /** What the research form may offer: the systems with read fns, and the limits' defaults and ceilings. */
  readonly choices = new Loaded<PlanResearchChoices>();
  /** The plan agent's settings (admins). */
  readonly agent = new Loaded<PlanAgentView>();
  readonly savingAgent = new Task();
  #listed = false;

  constructor(api: PlansApi) {
    this.#api = api;
  }

  /** The plans list. */
  async loadList(quiet = false): Promise<void> {
    this.#listed = true;
    await this.list.load(() => this.#api.plans.call({}), "Couldn't load the plans.", quiet);
  }

  /**
   * Open a plan (quietly again when it is the one open). A plan still being written comes back `live`, the plan so far:
   * its notes wait until it is done (the viewer reads it again while it grows, `PlanDialog`).
   */
  async show(run: RunId): Promise<void> {
    const same = this.open.value.value?.run === run;
    if (!same) { this.open.reset(); this.notes.reset(); this.deeper.value = []; }
    await this.open.load(() => this.#api.plan.call({ run }), "Couldn't load the plan.", same);
    if (this.open.value.value?.run === run && this.open.value.value.live !== true) await this.loadNotes(run, same && this.notes.value.value !== undefined);
  }

  /** The open plan's notes (again, quietly, after a change). */
  async loadNotes(run: RunId, quiet = false): Promise<void> {
    await this.notes.load(() => this.#api.planNotes.call({ run }), "Couldn't load the plan's notes.", quiet);
  }

  /** What a knob did: the open plan becomes the plan it answered with, and the question's notes its notes. */
  knobbed(result: PlanKnobResult): void {
    if (this.open.value.value?.run !== result.run) return;
    this.open.set({ run: result.run, plan: result.plan });
    const view = this.notes.value.value;
    const questions = [...(view?.questions ?? []).filter((one) => one.question !== result.question), { question: result.question, notes: result.notes }];
    this.notes.set({ run: result.run, staged: view?.staged ?? [], questions, ...(view?.research === undefined ? {} : { research: view.research }) });
    if (this.#listed) void this.loadList(true);
  }

  close(): void {
    this.open.reset();
    this.notes.reset();
    this.deeper.value = [];
  }

  /** The open plan as markdown. */
  async markdown(run: RunId): Promise<string | undefined> {
    try {
      return (await this.#api.plan.call({ run, format: 'markdown' })).markdown;
    } catch {
      return undefined;
    }
  }

  /** Answer one question (picks and words), or give a ruled-out one's reason; the open plan becomes the hub's answer. */
  async answer(run: RunId, change: { readonly answer?: PlanAnswer; readonly reason?: PlanReason }): Promise<Outcome<ContextAnswerResult>> {
    const args: ContextAnswerArgs = { run, ...(change.answer === undefined ? {} : { answers: [change.answer] }), ...(change.reason === undefined ? {} : { reasons: [change.reason] }) };
    this.busyQuestion.value = change.answer?.question ?? change.reason?.question ?? '';
    const outcome = await this.answering.run(() => this.#api.answerPlan.call(args), "Couldn't save that answer.");
    this.busyQuestion.value = '';
    if (outcome.ok) {
      if (this.open.value.value?.run === run) this.open.set({ run, plan: outcome.value.plan });
      this.deeper.value = outcome.value.deeper;
      if (this.#listed) void this.loadList(true);
    }
    return outcome;
  }

  /** What the research form may offer (once; again with `fresh`). */
  async loadChoices(fresh = false): Promise<void> {
    if (!fresh && this.choices.value.value !== undefined) return;
    await this.choices.load(() => this.#api.researchChoices.call({}), "Couldn't load what research can read with.", fresh);
  }

  /** The plan agent's settings. */
  async loadAgent(quiet = false): Promise<void> {
    await this.agent.load(() => this.#api.planAgent.call({}), "Couldn't load the plan agent's settings.", quiet);
  }

  /** Save the plan agent's settings, or put the defaults back; the page shows what the hub saved. */
  async saveAgent(change: { readonly def: PlanAgentDef } | { readonly reset: true }): Promise<Outcome<PlanAgentView>> {
    const outcome = await this.savingAgent.run(() => this.#api.setPlanAgent.call(change), "Couldn't save the plan agent's settings.");
    if (outcome.ok) this.agent.set(outcome.value);
    return outcome;
  }

  /** A search within a plan's context (`{ plan }`), by words or (none) every item by name. */
  async search(run: RunId, text: string): Promise<FnSearchPage> {
    const words = text.trim();
    return this.#api.searchPlan.call({ items: ['context'], plan: run, ...(words === '' ? {} : { text: words }), limit: 50 });
  }

  /** A plan item changed somewhere: the list and the open plan again, quietly. */
  changed(): void {
    if (this.#listed) void this.loadList(true);
    const run = this.open.value.value?.run;
    if (run !== undefined && !this.answering.busy.value && this.knobbing.value === undefined) void this.show(run);
  }
}
