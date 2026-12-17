/**
 * Approvals outside a chat (the inbox): the pending approvals of the runs the inbox points at, read from the hub with
 * what each run would do (`approvals`), and answered from there. An answered one leaves at once and comes back if the
 * hub refuses the answer.
 */
import type { Approval, Json, Remember, RunId } from '@fnloom/core';
import { ref, shallowRef } from 'vue';
import { problemText } from '../../state/problems.ts';
import type { ChatApi } from '../api.ts';

/** The most runs asked about at once (the endpoint's bound). */
export const APPROVALS_ASKED = 200;

/** The pending approvals of some runs, by run. */
export class ApprovalDesk {
  readonly #api: Pick<ChatApi, 'approvals' | 'approve'>;
  readonly #asked = new Set<RunId>();
  /** Pending approvals, by the run that waits. */
  readonly byRun = shallowRef<ReadonlyMap<RunId, Approval>>(new Map());
  readonly problem = ref('');

  constructor(api: Pick<ChatApi, 'approvals' | 'approve'>) {
    this.#api = api;
  }

  /** Read the approvals of the runs not asked about yet (`again`: and of those asked before with none waiting then). */
  async load(runs: readonly RunId[], again = false): Promise<void> {
    const fresh = [...new Set(runs)].filter((run) => !this.#asked.has(run) || (again && !this.byRun.value.has(run))).slice(0, APPROVALS_ASKED);
    if (fresh.length === 0) { return; }
    for (const run of fresh) { this.#asked.add(run); }
    try {
      const found = await this.#api.approvals.call({ runs: fresh });
      const next = new Map(this.byRun.value);
      for (const approval of found) { if (approval.status === 'pending') { next.set(approval.run, approval); } }
      this.byRun.value = next;
      this.problem.value = '';
    } catch (error) {
      for (const run of fresh) { this.#asked.delete(run); }
      this.problem.value = problemText(error);
    }
  }

  /**
   * An approval heard on the person's channel: a decided (or expired) one leaves, so an answer given in the chat or a
   * run's details clears the inbox's card too; a new pending one of a run the inbox points at is shown.
   */
  heard(approval: Approval): void {
    const shown = this.byRun.value.get(approval.run);
    if (approval.status !== 'pending') {
      if (shown?.id !== approval.id) { return; }
      const next = new Map(this.byRun.value);
      next.delete(approval.run);
      this.byRun.value = next;
      return;
    }
    if (!this.#asked.has(approval.run)) { return; }
    this.byRun.value = new Map([...this.byRun.value, [approval.run, { ...shown, ...approval }]]);
  }

  /**
   * Answer an approval and give the hub's answer, throwing its refusal (edited args that don't fit, a change a policy
   * refuses): what an approval card's Edit and a system's approval component use. Nothing is taken off the list first:
   * the approval's own event moves it on (an edit the hub asks about again comes back as a fresh card).
   */
  async answer(approval: Approval, input: { readonly approve: boolean; readonly remember?: Remember; readonly reason?: string; readonly args?: Json }): Promise<Approval> {
    const answered = await this.#api.approve.call({
      approval: approval.id, approve: input.approve, remember: input.remember ?? 'once',
      ...(input.reason === undefined || input.reason === '' ? {} : { reason: input.reason }), ...(input.args === undefined ? {} : { args: input.args }),
    });
    this.heard(answered);
    return answered;
  }

  /**
   * Approve (with the filled form of one that asks, `answer`) or decline, once unless `remember` says for longer; false
   * (with `problem` set) when the hub refused.
   */
  async decide(approval: Approval, approve: boolean, reason: string, answer?: Json, remember: Remember = 'once'): Promise<boolean> {
    const before = this.byRun.value;
    const next = new Map(before);
    next.delete(approval.run);
    this.byRun.value = next;
    try {
      await this.#api.approve.call({ approval: approval.id, approve, remember, ...(reason === '' ? {} : { reason }), ...(answer === undefined ? {} : { answer }) });
      return true;
    } catch (error) {
      this.byRun.value = before;
      this.problem.value = problemText(error);
      return false;
    }
  }
}
