/**
 * An executor's limits (decided: spend per run, runs per day, how many at once, a spend cap per board), with its kill
 * switch, the board's pause-all and what the admin allows:
 *
 * - **spend per run** goes to the hub as the run's `maxSpend` (the hub stops a run that passes it) and is checked
 *   again when the run ends;
 * - **runs per day** counts the executor's runs started since the start of the day (UTC);
 * - **how many at once** counts its runs still going: a run over it waits (the dispatcher keeps the request);
 * - **the board's spend cap** is what every executor's runs on the board spent: at the cap nothing more starts there.
 *
 * `blocker` says why a run can't start now, and whether waiting helps (`wait`) or a person must change something.
 */
import { formatCost } from '@fnloom/core';
import type { TaskLimits } from '../../shared/index.ts';
import type { ExecutorValue } from '../../shared/types.ts';
import type { TaskEdition } from '../access.ts';
import type { ExecStore } from './store.ts';

const DAY = 86_400_000;

/** Why a run can't start: `wait` when it can start later by itself (a run finishing, a new day). */
export interface Blocker {
  readonly why: string;
  readonly wait: boolean;
}

/** What `blocker` reads of the board. */
export interface BoardFacts {
  readonly name: string;
  readonly paused: boolean;
  readonly spendCap: number | undefined;
}

/** Why an executor can't start a run on a board now, or undefined when it can. */
export async function blocker(input: {
  readonly exec: ExecStore;
  readonly id: string;
  readonly executor: ExecutorValue;
  readonly board: BoardFacts;
  readonly boardId: string;
  readonly limits: TaskLimits;
  readonly edition: TaskEdition;
  readonly now: number;
}): Promise<Blocker | undefined> {
  const { exec, id, executor, board, limits, edition, now } = input;
  if (!executor.enabled) { return { why: `The executor "${executor.name}" is switched off.`, wait: false }; }
  if (!limits.executorTargets.includes(executor.target.kind)) { return { why: `The admin no longer allows ${executor.target.kind} executors.`, wait: false }; }
  if (executor.target.kind === 'hub' && !edition.remoteExecutors) { return { why: 'Executors on other hubs come with fnloom Enterprise.', wait: false }; }
  if (executor.fn === undefined) { return { why: `The executor "${executor.name}" has no saved fn yet: save it again from its page.`, wait: false }; }
  if (executor.board !== undefined && executor.board !== input.boardId) { return { why: `The executor "${executor.name}" works only on another board.`, wait: false }; }
  if (board.paused) { return { why: `The board "${board.name}" is paused: nothing starts on it.`, wait: false }; }
  if (board.spendCap !== undefined && await exec.boardSpent(input.boardId) >= board.spendCap) {
    return { why: `Executors on "${board.name}" have spent its cap of ${formatCost(board.spendCap)}: raise the board's spend cap to go on.`, wait: false };
  }
  const perDay = executor.limits.runsPerDay;
  if (perDay !== undefined && await exec.startedSince(id, Math.floor(now / DAY) * DAY) >= perDay) {
    return { why: `"${executor.name}" has started its ${perDay} runs for today (its runs-per-day limit).`, wait: true };
  }
  const atOnce = executor.limits.concurrency;
  if (atOnce !== undefined && await exec.live(id) >= atOnce) {
    return { why: `"${executor.name}" already has ${atOnce} runs going (its how-many-at-once limit).`, wait: true };
  }
  return undefined;
}
