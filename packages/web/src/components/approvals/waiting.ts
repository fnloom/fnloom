/**
 * How long calls wait for a person (Phase 1 item 7b), in plain words, apart from the time they work: a live "Waiting
 * for approval · 4m 12s" on a waiting call's card, row and details, and "ran 3m, waited 22m for approval" on a run and
 * a turn. Waiting doesn't use up a turn's (or a subagent's) time: its clock pauses while a call waits. Pure, so tested
 * alone.
 */
import type { Run } from '@fnloom/core';
import { formatDuration } from '../../chat/logic/format.ts';

/** What a run's wait is read from. */
export type Waiting = Partial<Pick<Run, 'createdAt' | 'startedAt' | 'endedAt' | 'approvedAt' | 'waited'>> & Pick<Run, 'status'>;

/** How long a run has waited for a person, in ms: the waits it finished, plus the wait for its approval going on now. */
export function waitedFor(run: Waiting, now: number): number {
  const done = run.waited ?? 0;
  return run.status === 'awaiting-approval' && run.createdAt !== undefined ? done + Math.max(0, now - run.createdAt) : done;
}

/** How long a run worked, in ms: from its start to its end (or now), less the questions it waited on while it ran. */
export function workedFor(run: Waiting, now: number): number | undefined {
  if (run.startedAt === undefined) { return undefined; }
  // its approval wait came before it started; what else it waited happened while it ran
  const beforeStart = run.approvedAt !== undefined && run.createdAt !== undefined ? Math.max(0, run.approvedAt - run.createdAt) : 0;
  const whileRunning = Math.max(0, (run.waited ?? 0) - beforeStart);
  return Math.max(0, (run.endedAt ?? now) - run.startedAt - whileRunning);
}

/** "Waiting for approval · 4m 12s". */
export function waitingLine(ms: number): string {
  return `Waiting for approval · ${formatDuration(ms)}`;
}

/** "ran 3m 05s, waited 22m 00s for approval", or only how long it ran when it never waited. */
export function ranAndWaited(ran: number, waited: number): string {
  return waited > 0 ? `ran ${formatDuration(ran)}, waited ${formatDuration(waited)} for approval` : `ran ${formatDuration(ran)}`;
}

/** Who a wait holds up, and that their time doesn't run meanwhile. */
export function pausedLine(asker: string): string {
  return asker === '' ? 'The chat\'s time limit is paused while it waits.' : `The subagent's time limit is paused while it waits.`;
}

/** What the calls of a turn's tree waited for a person in all, in ms (each run's own waits; children's added). */
export function treeWaited(node: { readonly run: { readonly waited?: number | undefined }; readonly children: readonly { readonly run: { readonly waited?: number | undefined }; readonly children: readonly unknown[] }[] }): number {
  const walk = (n: typeof node): number => (n.run.waited ?? 0) + n.children.reduce((sum, child) => sum + walk(child as typeof node), 0);
  return walk(node);
}
