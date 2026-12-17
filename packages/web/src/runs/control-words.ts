/**
 * The words a run's own controls show (`RunControlsBar`): what stopping or pausing it does to what it started, and
 * how it stands after the person stopped, paused or resumed it ("Stopping…", "Stopped by you").
 */
import type { ActorId, RunControls, RunStatus } from '@fnloom/core';
import type { RunControlState } from './controls.ts';

/** "1 call" / "3 calls". */
function calls(n: number): string {
  return `${n} call${n === 1 ? '' : 's'}`;
}

/** What stopping a run also stops, said before it is pressed; '' when nothing is going under it. */
export function stopNote(children: RunControls['children']): string {
  if (children.runs === 0) { return ''; }
  const subagents = children.subagents === 0 ? '' : `, including ${children.subagents === 1 ? 'a subagent' : `${children.subagents} subagents`} and their work`;
  return `Stop also stops what it started: ${calls(children.runs)} still going${subagents}.`;
}

/** What pausing a run leaves going, said before it is pressed; '' when nothing is going under it. */
export function pauseNote(children: RunControls['children']): string {
  return children.runs === 0 ? '' : `Pause holds it where it is; the ${calls(children.runs)} it already started finish.`;
}

/**
 * How a run stands after a person acted on it: while it gets there ("Stopping…"), once it has ("Stopped by you", with
 * the calls under it a stop stopped too), or, when someone did it elsewhere, by whom. '' when no person did.
 */
export function controlledWords(state: Pick<RunControlState, 'pending' | 'done'>, stopped: RunControls['stopped'], status: RunStatus, me: ActorId | undefined): string {
  if (state.pending === 'cancel') { return 'Stopping…'; }
  if (state.pending === 'pause') { return 'Pausing…'; }
  if (state.pending === 'resume') { return 'Resuming…'; }
  const done = state.done;
  if (done?.action === 'cancel' && status === 'cancelled') {
    return `Stopped by you${done.children === 0 ? '' : ` · ${calls(done.children)} under it stopped too`}`;
  }
  if (done?.action === 'pause' && status === 'paused') { return 'Paused by you'; }
  if (stopped === undefined) { return ''; }
  const who = stopped.by === me ? 'you' : 'someone else';
  if (stopped.action === 'cancel' && status === 'cancelled') { return `Stopped by ${who}`; }
  if (stopped.action === 'pause' && status === 'paused') { return `Paused by ${who}`; }
  return '';
}
