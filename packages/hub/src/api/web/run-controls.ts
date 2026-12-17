/**
 * One run's own controls (`runControls`, `controlRun`): what the signed-in person may do to a run wherever it shows
 * (its details, the run page, the runs browser, a chat card, a background chip), and doing it. Only the run's own person
 * or an admin may stop, pause or resume it: anyone else who can see the run reads why not, and is refused (403) if they
 * ask anyway. Stopping a run stops everything still going under it (`RunService.cancelTree`); a pause holds the run
 * alone. Each verb also needs the run to allow it (`Run.allowed`) and to be in a state it applies to.
 */
import { reject } from '@ayepi/core';
import { isSettled, SUBAGENT_FN, type Run, type RunControlAnswer, type RunControls, type RunStatus, type SessionControlAction } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { visibleRun, type Viewer } from './access.ts';

/** The statuses a run can be paused from: queued or going (one waiting for approval is cancelled instead). */
const PAUSABLE: ReadonlySet<RunStatus> = new Set(['queued', 'running', 'waiting']);

/** Why someone who can see a run may not control it. */
export const NOT_YOURS = 'Only the person who started it, or an admin, can stop or pause it.';

/** Whether a person may stop, pause or resume a run: it is theirs, or they are an admin. */
export function mayControl(user: Viewer, run: Pick<Run, 'actor'>): boolean {
  return user.role === 'admin' || run.actor === user.id;
}

/** What `user` may do to `run` now, with what stopping it would also stop. */
export async function runControlsOf(hub: Pick<HubServices, 'execution'>, run: Run, user: Viewer): Promise<RunControls> {
  const may = mayControl(user, run);
  const settled = isSettled(run.status);
  const under = settled || !may ? [] : await hub.execution.runs.activeUnder(run.id);
  const cancel = may && !settled && run.allowed.cancel;
  const pause = may && run.allowed.pause && PAUSABLE.has(run.status);
  const resume = may && run.status === 'paused';
  const reason = !may ? NOT_YOURS
    : settled ? 'It has already finished.'
      : !cancel && !pause && !resume ? "Its fn can't be stopped part way: it will finish on its own." : undefined;
  return {
    run: run.id, status: run.status, may, cancel, pause, resume,
    children: { runs: under.length, subagents: under.filter((child) => child.fn === SUBAGENT_FN).length },
    ...(reason === undefined ? {} : { reason }),
    ...(run.stopped === undefined ? {} : { stopped: run.stopped }),
  };
}

/** Stop (cancel, with everything under it), pause or resume a run the person may control; 403 when it isn't theirs. */
export async function controlRun(
  hub: Pick<HubServices, 'execution' | 'chat' | 'log'>, user: Viewer, data: { readonly run: Run['id']; readonly action: SessionControlAction },
): Promise<RunControlAnswer> {
  const run = await visibleRun(hub, data.run, user);
  if (!mayControl(user, run)) { throw reject(403, 'RUN_NOT_YOURS', NOT_YOURS); }
  const runs = hub.execution.runs;
  let answer: { accepted: boolean; reason?: string };
  let stoppedChildren = 0;
  switch (data.action) {
    case 'cancel': {
      const stopped = await runs.cancelTree(run.id, user.id);
      stoppedChildren = stopped.children;
      answer = stopped.reason === undefined ? { accepted: stopped.accepted } : { accepted: stopped.accepted, reason: stopped.reason };
      break;
    }
    case 'pause':
      answer = run.allowed.pause && PAUSABLE.has(run.status) ? await runs.pause(run.id, user.id, { person: true }) : { accepted: false, reason: "This run can't be paused now." };
      break;
    case 'resume':
      if (run.status === 'paused') {
        await runs.resume(run.id, user.id);
        answer = { accepted: true };
      } else {
        answer = { accepted: false, reason: "It isn't paused." };
      }
      break;
  }
  hub.log.info('run.control', { run: run.id, action: data.action, by: user.id, accepted: answer.accepted, children: stoppedChildren });
  const now = (await runs.get(run.id)) ?? run;
  return { ...answer, stoppedChildren, controls: await runControlsOf(hub, now, user) };
}
