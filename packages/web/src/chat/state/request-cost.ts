/**
 * The request cost warning while writing (`core/request-warning.ts`): when the admin set a threshold, each pause in
 * typing asks the hub what sending the draft would cost for one request (the pause and "only the latest ask counts"
 * are the `requestEstimate` caller's own policy, `chat/api.ts`), and a draft estimated over the threshold shows a quiet
 * line above the message box. Dismissing it hides it for this draft: it comes back for the next one (once the box is
 * emptied or the draft is sent). Nothing is asked while warnings are off, or for an empty draft or a command.
 */
import { requestEstimateLines, requestWarningText, type RequestEstimate, type SessionId } from '@fnloom/core';
import { computed, ref, shallowRef } from 'vue';
import { isSuperseded } from '../../state/problems.ts';
import type { ChatApi } from '../api.ts';

/** What the composer shows: the warning's words, and the estimate's details (none for someone shown no figures). */
export interface CostWarningView {
  readonly text: string;
  readonly details: readonly string[];
}

/** The warning for the drafts of one chat. */
export class DraftCostWarning {
  readonly #api: Pick<ChatApi, 'requestWarning' | 'requestEstimate'>;
  readonly #session: SessionId;
  readonly #now: () => number;
  /** The draft the answer (or the ask on its way) is for. */
  #asked = '';

  readonly answer = shallowRef<RequestEstimate | undefined>(undefined);
  /** The person dismissed it for the draft they are writing. */
  readonly dismissed = ref(false);
  /** The warning to show, or none. */
  readonly shown = computed<CostWarningView | undefined>(() => {
    const answer = this.answer.value;
    if (answer === undefined || !answer.warn || this.dismissed.value) { return undefined; }
    return {
      text: requestWarningText(answer.hidden === true ? undefined : answer.threshold),
      details: answer.estimate === undefined ? [] : requestEstimateLines(answer.estimate, this.#now()),
    };
  });

  constructor(api: Pick<ChatApi, 'requestWarning' | 'requestEstimate'>, session: SessionId, now: () => number = Date.now) {
    this.#api = api;
    this.#session = session;
    this.#now = now;
  }

  /** The draft changed: its text and how many files are staged with it. */
  update(text: string, attachments: number): void {
    const draft = text.trim();
    if ((draft === '' && attachments === 0) || draft.startsWith('/') || draft.startsWith('!')) {
      this.clear();
      return;
    }
    const key = `${String(attachments)}:${draft}`;
    if (key === this.#asked) { return; }
    void this.#ask(key, draft, attachments);
  }

  /** Hide it for this draft. */
  dismiss(): void {
    this.dismissed.value = true;
  }

  /** The draft was sent or emptied: nothing shown, and the next draft may warn again. */
  clear(): void {
    this.#api.requestEstimate.cancel();
    this.answer.value = undefined;
    this.dismissed.value = false;
    this.#asked = '';
  }

  async #ask(key: string, text: string, attachments: number): Promise<void> {
    this.#asked = key;
    try {
      // off (no threshold set): nothing is asked; the setting is read at most once a minute (its caller's cache)
      if (!(await this.#api.requestWarning.call({})).on) { this.answer.value = undefined; return; }
      const answer = await this.#api.requestEstimate.call({ session: this.#session, text, attachments });
      if (this.#asked === key) { this.answer.value = answer; }
    } catch (error) {
      if (isSuperseded(error)) { return; }
      // the line keeps its last reading; the next pause asks again
      this.#asked = '';
    }
  }
}
