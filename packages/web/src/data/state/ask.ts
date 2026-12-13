/**
 * The Data page's "Ask in words": a question runs `hub/records_get_query` as the person's run (its authoring agent
 * reuses or writes a saved query, `hub/data.<name>`, and runs it once), then the saved query is read quietly with the
 * values it ran with, so the whole table is drawn (the answer itself carries only a summary). A saved query named in
 * the URL is read the same way without asking again. Keeping the table as a widget runs `widgets/save_widget` with
 * the saved query as its source.
 */
import type { Json, QualifiedName } from '@fnloom/core';
import { ref, shallowRef } from 'vue';
import { frameOf, type TableFrame } from '../../components/tables/table-source.ts';
import type { RunOutcome } from '../../components/tables/tables.ts';
import type { WidgetLook } from '../../components/tables/save-widget.ts';
import {
  ASK_SOURCE, askAnswerOf, GET_QUERY_FN, QUERY_PAGING, queryTitle, SAVE_WIDGET_FN, saveWidgetArgs, savedWidgetOf, type AskAnswer,
} from '../logic/ask.ts';

/** Where an ask stands: nothing asked, the agent finding a query, its run waiting for approval, the rows being read, shown, or failed. */
export type AskPhase = 'idle' | 'asking' | 'waiting' | 'reading' | 'shown' | 'failed';

/** A saved query and the values it runs with. */
export interface AskedQuery {
  readonly fn: QualifiedName;
  readonly params: Readonly<Record<string, Json>>;
}

/** What an ask uses: runs as the person (in the page's chat) and quiet reads. */
export interface AskDeps {
  run(fn: QualifiedName, args: Json, waiting?: () => void): Promise<RunOutcome>;
  read(fn: QualifiedName, args: Readonly<Record<string, Json>>): Promise<Json>;
}

/** The Data page's question and the table that answers it. */
export class DataAsk {
  readonly #deps: AskDeps;
  readonly phase = ref<AskPhase>('idle');
  readonly problem = ref('');
  /** The agent's answer (how it found the query, what it does); absent for a query read from the URL. */
  readonly answer = shallowRef<AskAnswer | undefined>(undefined);
  /** The saved query shown, with its values. */
  readonly shown = shallowRef<AskedQuery | undefined>(undefined);
  /** Its rows, as the table view draws them. */
  readonly frame = shallowRef<TableFrame | undefined>(undefined);
  /** Keeping it as a widget. */
  readonly saving = ref(false);
  /** The latest ask or read: an older one that ends later changes nothing. */
  #turn = 0;

  constructor(deps: AskDeps) {
    this.#deps = deps;
  }

  /** Whether an ask or read is on its way. */
  get busy(): boolean {
    return this.phase.value === 'asking' || this.phase.value === 'waiting' || this.phase.value === 'reading';
  }

  /** Ask in words; the saved query and its values once it is shown, else undefined (the problem says why). */
  async ask(question: string): Promise<AskedQuery | undefined> {
    const text = question.trim();
    if (text === '') { return undefined; }
    const turn = ++this.#turn;
    this.phase.value = 'asking';
    this.problem.value = '';
    const outcome = await this.#deps.run(GET_QUERY_FN, { detailedDescription: text, source: ASK_SOURCE }, () => { if (turn === this.#turn) { this.phase.value = 'waiting'; } });
    if (turn !== this.#turn) { return undefined; }
    if (!outcome.ok) { this.#fail(outcome.problem); return undefined; }
    const answer = askAnswerOf(outcome.output);
    if (answer === undefined) { this.#fail("The hub's answer didn't name a query."); return undefined; }
    this.answer.value = answer;
    const asked = { fn: answer.fn.name, params: answer.query?.params ?? {} };
    return await this.#read(asked, turn) ? asked : undefined;
  }

  /** Read a saved query with its values (a reload, or Refresh); the answer it came from is kept when it is the same query. */
  async show(asked: AskedQuery): Promise<boolean> {
    if (this.answer.value?.fn.name !== asked.fn) { this.answer.value = undefined; }
    return this.#read(asked, ++this.#turn);
  }

  /** Put the answer away. */
  clear(): void {
    this.#turn++;
    this.phase.value = 'idle';
    this.problem.value = '';
    this.answer.value = undefined;
    this.shown.value = undefined;
    this.frame.value = undefined;
  }

  /** Keep the table shown as a widget, opening on the visual shown (with its bindings); the widget's fn, or the problem. */
  async saveWidget(visual: WidgetLook): Promise<{ readonly fn: QualifiedName } | { readonly problem: string }> {
    const shown = this.shown.value;
    const frame = this.frame.value;
    if (shown === undefined || frame === undefined) { return { problem: 'Ask something first.' }; }
    this.saving.value = true;
    try {
      const args = saveWidgetArgs({
        fn: shown.fn, title: frame.title, about: this.answer.value?.fn.about ?? '', params: shown.params, visual, pages: frame.table.limit !== undefined,
      });
      const outcome = await this.#deps.run(SAVE_WIDGET_FN, args);
      if (!outcome.ok) { return { problem: outcome.problem }; }
      const fn = savedWidgetOf(outcome.output);
      return fn === undefined ? { problem: "The widget was saved, but the hub didn't say as what." } : { fn };
    } finally {
      this.saving.value = false;
    }
  }

  async #read(asked: AskedQuery, turn: number): Promise<boolean> {
    this.phase.value = 'reading';
    this.problem.value = '';
    try {
      const output = await this.#deps.read(asked.fn, asked.params);
      if (turn !== this.#turn) { return false; }
      const frame = frameOf(output, queryTitle(asked.fn), QUERY_PAGING);
      if (frame === undefined) { this.#fail(`${asked.fn} didn't return a table.`); return false; }
      this.shown.value = asked;
      this.frame.value = frame;
      this.phase.value = 'shown';
      return true;
    } catch (error) {
      if (turn === this.#turn) { this.#fail(error instanceof Error ? error.message : String(error)); }
      return false;
    }
  }

  #fail(problem: string): void {
    this.phase.value = 'failed';
    this.problem.value = problem === '' ? "Couldn't answer that." : problem;
  }
}
