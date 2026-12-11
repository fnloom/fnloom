/**
 * Fn calls in a row (with the reasoning between them), collapsed into one section (the chat's "Group fn calls" option, on by default): its summary
 * condenses the calls of each fn into one entry with a count, the fn called most recently first, and its status is the
 * one that matters most now. A group stays open by itself while one of its runs is going or needs the person (an
 * approval, a question).
 * Pure, so it is tested alone.
 */
import { isSettled, type QualifiedName, type RunStatus } from '@fnloom/core';
import { fnLabel } from './labels.ts';
import { shownStatus, type RunView } from './runs.ts';
import type { AnswerPiece } from './thread.ts';

/** The fewest calls in a row that collapse into a group; one call shows as its own card. */
export const GROUP_MIN_RUNS = 2;

/** One fn's calls in a group. */
export interface GroupEntry {
  readonly fn: QualifiedName;
  readonly label: string;
  readonly count: number;
  readonly failed: number;
}

/** A group's summary: its entries (most recent fn first), its status and its counts. */
export interface GroupSummary {
  readonly entries: readonly GroupEntry[];
  readonly status: RunStatus;
  readonly total: number;
  readonly failed: number;
  /** Runs still going. */
  readonly active: number;
}

/** Whether a run waits on the person: its approval, or a question it asked. */
export function needsPerson(run: Pick<RunView, 'status' | 'asking'>): boolean {
  return run.status === 'awaiting-approval' || (run.asking === true && !isSettled(run.status));
}

/**
 * The status a group shows: the first run that needs the person, else one still going, else a failure, else the
 * latest run's own.
 */
function groupStatus(runs: readonly RunView[]): RunStatus {
  const person = runs.find(needsPerson);
  if (person !== undefined) { return shownStatus(person); }
  const going = runs.find((run) => !isSettled(run.status));
  if (going !== undefined) { return shownStatus(going); }
  if (runs.some(failedForGood)) { return 'failed'; }
  return runs.at(-1)?.status ?? 'done';
}

/** A run that failed and wasn't tried again: a failure a group header counts (`RunView.retried`). */
function failedForGood(run: RunView): boolean {
  return run.status === 'failed' && run.retried !== true;
}

/** A group's summary, from its runs in call order. */
export function groupSummary(runs: readonly RunView[]): GroupSummary {
  const byFn = new Map<QualifiedName, { count: number; failed: number }>();
  // newest first, so the fn called most recently leads; a Map keeps the order of first insertion
  for (const run of [...runs].reverse()) {
    const entry = byFn.get(run.fn) ?? { count: 0, failed: 0 };
    entry.count++;
    if (failedForGood(run)) { entry.failed++; }
    byFn.set(run.fn, entry);
  }
  return {
    entries: [...byFn].map(([fn, { count, failed }]) => ({ fn, label: fnLabel(fn), count, failed })),
    status: groupStatus(runs),
    total: runs.length,
    failed: runs.filter(failedForGood).length,
    active: runs.filter((run) => !isSettled(run.status)).length,
  };
}

/** The summary in words: "Bash ×3 · Read ×2", the most recent fn first. */
export function groupText(summary: Pick<GroupSummary, 'entries'>): string {
  return summary.entries.map((entry) => (entry.count > 1 ? `${entry.label} ×${entry.count}` : entry.label)).join(' · ');
}

/** The group's count in words: "5 fn calls", "5 fn calls, 1 failed", "5 fn calls, 2 in progress". */
export function groupCount(summary: Pick<GroupSummary, 'total' | 'failed' | 'active'>): string {
  const calls = `${summary.total} fn ${summary.total === 1 ? 'call' : 'calls'}`;
  if (summary.active > 0) { return `${calls}, ${summary.active} in progress`; }
  return summary.failed > 0 ? `${calls}, ${summary.failed} failed` : calls;
}


/** A piece a group holds: the reasoning between calls, or calls made together. */
export type StepPiece = Extract<AnswerPiece, { kind: 'reasoning' | 'runs' }>;

/** An answer's pieces with stretches of fn calls folded into groups; the steps keep the order the model made them in. */
export type GroupedPiece = Exclude<AnswerPiece, StepPiece> | StepPiece | { readonly kind: 'group'; readonly key: string; readonly steps: readonly StepPiece[] };

const isStep = (piece: AnswerPiece): piece is StepPiece => piece.kind === 'reasoning' || piece.kind === 'runs';

/** How an answer still arriving keeps its shape (`groupPieces`). */
export interface GroupingLive {
  /** The answer is still arriving: its last stretch of work is a group from its first call, reasoning after it inside. */
  readonly live?: boolean;
  /**
   * The groups (by key) already drawn as such, kept as groups with their trailing reasoning inside once the answer
   * settles, so the end of a turn doesn't rearrange it.
   */
  readonly kept?: ReadonlySet<string>;
}

/**
 * Fold each stretch of work (fn calls and the reasoning between them, with no words in between) into one group when
 * grouping is on and it holds at least `GROUP_MIN_RUNS` calls that show. Calls that stand `alone` (whose results are
 * rows the person asked to see) are never folded. The reasoning before the first call stays outside, where it
 * happened, and so does the reasoning after the last call of a finished stretch. `shown` counts a piece's calls that
 * show at all.
 *
 * While the answer is still arriving (`live`), its last stretch is a group from its first call, and reasoning after the
 * last call goes inside it: the next call joins the same group, so nothing already drawn moves (no single row that
 * turns into a group, no reasoning pulled in from outside). A group drawn so stays one (`kept`) once the turn ends.
 */
export function groupPieces(
  pieces: readonly AnswerPiece[], grouped: boolean, shown: (piece: Extract<AnswerPiece, { kind: 'runs' }>) => number,
  alone: (piece: Extract<AnswerPiece, { kind: 'runs' }>) => boolean = () => false,
  how: GroupingLive = {},
): GroupedPiece[] {
  if (!grouped) { return [...pieces]; }
  const out: GroupedPiece[] = [];
  let stretch: StepPiece[] = [];
  const flush = (atEnd: boolean): void => {
    const first = stretch.findIndex((piece) => piece.kind === 'runs');
    const last = stretch.findLastIndex((piece) => piece.kind === 'runs');
    const key = first === -1 ? '' : stretch[first]?.key ?? '';
    const open = first !== -1 && ((how.live === true && atEnd) || how.kept?.has(key) === true);
    const core = first === -1 ? [] : stretch.slice(first, open ? stretch.length : last + 1);
    const calls = core.reduce((sum, piece) => sum + (piece.kind === 'runs' ? shown(piece) : 0), 0);
    if (calls < (open ? 1 : GROUP_MIN_RUNS)) { out.push(...stretch); } else {
      out.push(...stretch.slice(0, first), { kind: 'group', key, steps: core }, ...stretch.slice(first + core.length));
    }
    stretch = [];
  };
  for (const piece of pieces) {
    if (isStep(piece) && !(piece.kind === 'runs' && alone(piece))) { stretch.push(piece); } else { flush(false); out.push(piece); }
  }
  flush(true);
  return out;
}

/**
 * The pieces with each call that stands on its own (`alone`: a fn that declared it is never grouped, `ungrouped`) cut
 * out of its run of calls into a piece of its own, so the calls around it still group and it never does. The first
 * part keeps the piece's key; the others add `.<n>`.
 */
export function splitAlone(pieces: readonly AnswerPiece[], alone: (run: RunView['id']) => boolean): AnswerPiece[] {
  return pieces.flatMap((piece): AnswerPiece[] => {
    if (piece.kind !== 'runs' || !piece.runs.some(alone)) { return [piece]; }
    const parts: Array<Array<RunView['id']>> = [];
    for (const run of piece.runs) {
      const last = parts.at(-1);
      if (alone(run) || last === undefined || last.some(alone)) { parts.push([run]); } else { last.push(run); }
    }
    return parts.map((runs, i) => ({ kind: 'runs', key: i === 0 ? piece.key : `${piece.key}.${String(i)}`, runs }));
  });
}

/** A piece of fn calls. */
type RunsPiece = Extract<AnswerPiece, { kind: 'runs' }>;
/** What separates two reasoning steps merged into one block, so each still reads as its own paragraph. */
export const REASONING_JOIN = '\n\n';

/**
 * Merge reasoning that sits next to each other into one piece: nothing between them but fn calls none of which show
 * (those leave, as they draw nothing). Reasoning a shown call, words, an attachment or a link separates stays its own
 * piece, so everything keeps the exact order the model produced it in. The merged piece keeps the first one's key
 * (its open state holds as more arrives) and its text grows as the last one streams.
 */
export function mergeReasoning(pieces: readonly AnswerPiece[], shown: (piece: RunsPiece) => number): AnswerPiece[] {
  const out: AnswerPiece[] = [];
  /** Calls that show nothing since the last reasoning, kept back until we know whether reasoning follows them. */
  let held: RunsPiece[] = [];
  for (const piece of pieces) {
    const last = out.at(-1);
    if (piece.kind === 'runs' && last?.kind === 'reasoning' && shown(piece) === 0) { held.push(piece); continue; }
    if (piece.kind === 'reasoning' && last?.kind === 'reasoning') {
      out[out.length - 1] = { kind: 'reasoning', key: last.key, text: [last.text, piece.text].filter((text) => text.trim() !== '').join(REASONING_JOIN) };
      held = [];
      continue;
    }
    out.push(...held, piece);
    held = [];
  }
  out.push(...held);
  return out;
}
