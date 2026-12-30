/**
 * A run's progress reports, coalesced. A fn may set its fraction many times a second (an Ollama pull sets it once per
 * line it reads); each report is a hub call, so fractions go at most once every `PROGRESS_EVERY` ms, the newest one
 * winning. A fraction whose message changed, and every step, go at once (a step is a state change, not a sample), after
 * any fraction still waiting, so the hub sees them in order. `flush` sends what is waiting, before the run settles.
 */
import type { StepStatus } from '@fnloom/core';

/** How often a run's fraction is sent to the hub at most, in ms (the same pace as a store move's progress). */
export const PROGRESS_EVERY = 250;

/** One progress report as the hub takes it. */
export type ProgressReport = { fraction: number; message?: string } | { step: string; status: StepStatus; detail?: string };

export class CoalescedProgress {
  readonly #send: (report: ProgressReport) => void;
  readonly #now: () => number;
  readonly #every: number;
  /** When the last fraction went, or undefined before the first. */
  #sentAt: number | undefined;
  #sentMessage: string | undefined;
  /** The newest fraction not sent yet. */
  #waiting: { fraction: number; message?: string } | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(send: (report: ProgressReport) => void, now: () => number, every = PROGRESS_EVERY) {
    this.#send = send;
    this.#now = now;
    this.#every = every;
  }

  set(fraction: number, message?: string): void {
    const report = { fraction: Math.min(1, Math.max(0, fraction)), ...(message === undefined ? {} : { message }) };
    const since = this.#sentAt === undefined ? Infinity : this.#now() - this.#sentAt;
    if (since >= this.#every || message !== this.#sentMessage) {
      this.#waiting = undefined;
      this.#sendFraction(report);
      return;
    }
    this.#waiting = report;
    this.#timer ??= setTimeout(() => { this.#timer = undefined; this.flush(); }, this.#every - since);
  }

  step(step: string, status: StepStatus, detail?: string): void {
    this.flush();
    this.#send({ step, status, ...(detail === undefined ? {} : { detail }) });
  }

  /** Send the fraction still waiting, if any, now. */
  flush(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const waiting = this.#waiting;
    this.#waiting = undefined;
    if (waiting !== undefined) { this.#sendFraction(waiting); }
  }

  #sendFraction(report: { fraction: number; message?: string }): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#sentAt = this.#now();
    this.#sentMessage = report.message;
    this.#send(report);
  }
}
