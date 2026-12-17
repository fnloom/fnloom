/**
 * What a system page runs and answers through its host (item 8/9): `host.runs` (the SDK's `PageRuns`) and
 * `host.inbox` (`PageInbox`).
 *
 * The runs a page starts are the person's own runs, outside any chat (`startRun`): no chat is made for them, so the
 * chat list only holds conversations. The hub's approval rules see them as the person's runs, and one that stops for
 * approval waits in the person's inbox, which the page answers in place (`approvals`, `approve`). A run is followed by
 * its own record until it settles with its outcome; Undo works on its turn, as on its run page. A page that ties runs
 * to an item's own chat (`attach`) runs them there instead, and answers that chat's approvals.
 */
import type { Approval, InstanceName, Json, QualifiedName, Remember, Run, RunId, SessionId, TurnId } from '@fnloom/core';
import type { PageInbox, PageRuns, PageRunsOptions, RunOutcome } from '@fnloom/sdk';
import { computed, ref, shallowRef, watch, type WatchStopHandle } from 'vue';
import type { ChatApi } from '../chat/api.ts';
import { runEnding } from '../chat/logic/runs.ts';
import type { ApprovalDesk } from '../chat/state/approvals.ts';
import type { ChatStore } from '../chat/state/chat.ts';
import { OUTCOME_READS, settledRun } from '../chat/state/table-host.ts';
import type { ThreadStore } from '../chat/state/thread.ts';
import { isSuperseded, problemText } from '../state/problems.ts';

/** What the runs need of the app: the hub's run callers, the inbox's approvals, and chats only for an `attach`ed one. */
export interface RunsDeps {
  readonly api: Pick<ChatApi, 'startRun' | 'run'>;
  readonly desk: Pick<ApprovalDesk, 'byRun' | 'load' | 'decide' | 'problem'>;
  readonly chat: Pick<ChatStore, 'thread'>;
}

/** The runs' deps from the chat store. */
export function runsDeps(chat: Pick<ChatStore, 'runs' | 'approvals' | 'thread'>): RunsDeps {
  return { api: chat.runs, desk: chat.approvals, chat };
}

/**
 * How long a run's follower waits before reading its record again (ms), step by step; the last step repeats. An
 * approval answered meanwhile (the inbox hears it) reads it at once.
 */
export const FOLLOW_STEPS: readonly number[] = [150, 300, 600, 1_000, 1_500, 2_500];

/** How many reads in a row may fail before the follower gives up on a run. */
export const FOLLOW_MISSES = 5;

/** A page's runs as the person's own, outside any chat (or in an `attach`ed one). */
export class PersonRuns implements PageRuns {
  readonly #deps: RunsDeps;
  #closed = false;
  #attached: SessionId | undefined;
  #opening: Promise<ThreadStore | undefined> | undefined;
  readonly #problem = ref('');
  /** The runs started here outside a chat, with the args they were started with. */
  readonly #mine = shallowRef<ReadonlyMap<RunId, Json>>(new Map());
  /** Wakes the followers waiting between reads (an approval came or went). */
  readonly #wakers = new Set<() => void>();
  readonly #stopWatch: WatchStopHandle;
  /** An attached chat's thread once it is open. */
  readonly thread = shallowRef<ThreadStore | undefined>(undefined);
  /** The last run started here outside a chat, with its turn (what Undo takes back). */
  readonly lastStarted = shallowRef<{ readonly run: RunId; readonly turn: TurnId } | undefined>(undefined);
  /** The approvals the inbox holds for the runs started here, oldest first. */
  readonly #waiting = computed(() => {
    const byRun = this.#deps.desk.byRun.value;
    return [...this.#mine.value.keys()].flatMap((run) => { const found = byRun.get(run); return found === undefined ? [] : [found]; });
  });

  /** `options.title` named the chat runs were made in; runs make none now, so it is not read. */
  constructor(deps: RunsDeps, _options?: PageRunsOptions) {
    this.#deps = deps;
    // an approval of one of these runs coming or going means the run moved on: its followers read it at once
    this.#stopWatch = watch(this.#waiting, () => { for (const wake of [...this.#wakers]) { wake(); } });
  }

  get approvals(): readonly Approval[] {
    const inChat = this.thread.value?.approvals.value ?? [];
    return [...inChat, ...this.#waiting.value].sort((a, b) => a.createdAt - b.createdAt);
  }

  get problem(): string {
    return this.#problem.value || this.thread.value?.problem.value || '';
  }

  argsOf(run: RunId): Json | undefined {
    return this.#mine.value.get(run) ?? this.thread.value?.runs.value.get(run)?.args;
  }

  attach(session: SessionId): void {
    if (this.#attached !== undefined) { return; }
    this.#attached = session;
    this.#opening = this.#open(session);
  }

  async run(fn: QualifiedName, args: Json, options: { readonly on?: InstanceName; readonly waiting?: () => void } = {}): Promise<RunOutcome> {
    this.#problem.value = '';
    if (this.#opening !== undefined) { return this.#runInChat(this.#opening, fn, args, options); }
    let started: { readonly run: RunId; readonly turn: TurnId };
    try {
      started = await this.#deps.api.startRun.call({ fn, args, ...(options.on === undefined ? {} : { on: options.on }) });
    } catch (error) {
      const problem = problemText(error, "Couldn't run that.");
      this.#problem.value = problem;
      return { ok: false, problem };
    }
    this.#mine.value = new Map([...this.#mine.value, [started.run, args]]);
    this.lastStarted.value = { run: started.run, turn: started.turn };
    // the inbox hears this run's approval from now on (and reads one that came before it asked)
    void this.#deps.desk.load([started.run]);
    return this.#follow(started.run, options.waiting);
  }

  async approve(approval: Approval, approve: boolean, remember: Remember, reason: string, answer: Json | undefined): Promise<boolean> {
    this.#problem.value = '';
    const thread = this.thread.value;
    if (thread?.approvals.value.some((one) => one.id === approval.id) === true) { return thread.approve(approval.id, approve, remember, reason, answer); }
    if (!this.#mine.value.has(approval.run)) { this.#problem.value = 'That approval is no longer open here.'; return false; }
    // outside a chat there is no chat to remember an answer for: "for this chat" is this run only ("always" stays)
    const ok = await this.#deps.desk.decide(approval, approve, reason, answer, remember === 'session' ? 'once' : remember);
    if (!ok) { this.#problem.value = this.#deps.desk.problem.value || "Couldn't send your answer."; }
    return ok;
  }

  refresh(): void {
    const thread = this.thread.value;
    if (thread !== undefined) { for (const approval of thread.approvals.value) { void thread.ensureRun(approval.run); } }
    const mine = [...this.#mine.value.keys()];
    if (mine.length > 0) { void this.#deps.desk.load(mine, true); }
  }

  close(): void {
    this.#closed = true;
    this.#stopWatch();
    for (const wake of [...this.#wakers]) { wake(); }
    this.thread.value?.close();
  }

  /** Read through a method: the page may close the runs while one of them awaits. */
  #isClosed(): boolean {
    return this.#closed;
  }

  /**
   * Follow a run by its record until it settles with its outcome (`runEnding`): read again step by step, and at once
   * when its approval comes or goes. A settled run whose outcome isn't stored yet is read a few times more
   * (`OUTCOME_READS`), then what is known stands. `waiting` is called once when it stops for approval.
   */
  async #follow(id: RunId, waiting: (() => void) | undefined): Promise<RunOutcome> {
    let told = false;
    let misses = 0;
    let step = 0;
    let settledReads = 0;
    for (;;) {
      if (this.#isClosed()) { return { ok: false, problem: 'The page closed before the run ended.' }; }
      let record: Run | undefined;
      try {
        record = await this.#deps.api.run.call({ run: id });
        misses = 0;
      } catch (error) {
        if (!isSuperseded(error)) { misses += 1; }
        if (misses >= FOLLOW_MISSES) {
          const problem = problemText(error, "Couldn't follow the run.");
          this.#problem.value = problem;
          return { ok: false, problem };
        }
      }
      if (record !== undefined) {
        if (!told && record.status === 'awaiting-approval') {
          told = true;
          waiting?.();
          void this.#deps.desk.load([id], true);
        }
        const ending = runEnding(record, settledReads >= OUTCOME_READS.length);
        if (ending !== undefined) { return ending; }
        if (runEnding(record, true) !== undefined) {
          // settled, its outcome not stored yet: read it again shortly
          await this.#pause(OUTCOME_READS[settledReads] ?? 0);
          settledReads += 1;
          continue;
        }
      }
      await this.#pause(FOLLOW_STEPS[Math.min(step, FOLLOW_STEPS.length - 1)] ?? 1_000);
      step += 1;
    }
  }

  /** Wait `ms`, or less when an approval of these runs comes or goes, or the page closes. */
  #pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => { clearTimeout(timer); this.#wakers.delete(wake); resolve(); };
      const timer = setTimeout(wake, ms);
      this.#wakers.add(wake);
    });
  }

  async #runInChat(opening: Promise<ThreadStore | undefined>, fn: QualifiedName, args: Json, options: { readonly on?: InstanceName; readonly waiting?: () => void }): Promise<RunOutcome> {
    const thread = await opening;
    if (thread === undefined) { return { ok: false, problem: "Couldn't open the chat to run it in." }; }
    const id = await thread.invoke(fn, args, options.on);
    if (id === undefined) { return { ok: false, problem: thread.problem.value || "Couldn't run that." }; }
    return settledRun(thread, id, options.waiting);
  }

  async #open(session: SessionId): Promise<ThreadStore | undefined> {
    if (this.#isClosed()) { return undefined; }
    const thread = this.#deps.chat.thread(session);
    await thread.open();
    // the page may have left while the thread opened
    if (this.#isClosed()) { thread.close(); return undefined; }
    this.thread.value = thread;
    return thread;
  }
}

/** The inbox's approvals as a page reads them (`host.inbox`). */
export function pageInbox(desk: Pick<ApprovalDesk, 'byRun' | 'load' | 'decide' | 'problem'>): PageInbox {
  return {
    byRun: (run) => desk.byRun.value.get(run),
    load: (runs) => desk.load(runs),
    decide: (approval, approve, reason, answer) => desk.decide(approval, approve, reason, answer),
    get problem() { return desk.problem.value; },
  };
}
