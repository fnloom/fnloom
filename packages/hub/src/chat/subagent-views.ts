/**
 * Subagents as a person sees them (`SubagentView`, `SubagentChat`): its card and its opened chat show its limits, what
 * it has used of them (steps, model calls, spend, time), when its time runs out, the limit it stopped at and whether
 * it can be carried on; the chat list lists each chat's subagents under it. Only the person whose subagent it is (or
 * an admin) sees it.
 */
import { isSettled, SUBAGENT_FN, SUBAGENT_KEY, type Run, type RunId, type Session, type SessionId, type SubagentChat, type SubagentView, type UserView } from '@fnloom/core';
import { callsOf } from '../boot/subagent-fns.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { ChatError } from './errors.ts';
import { ModelNames, subagentModels } from './model-visibility.ts';

/** How many subagent chats the chat list gets at most. */
const LISTED = 200;

/** The subagent a call, agent run or chat names, as its card shows it. */
export async function subagentView(store: HubStore, at: { run?: RunId | undefined; session?: SessionId | undefined }, user: Pick<UserView, 'id' | 'role'>, now: number): Promise<SubagentView> {
  const session = await subagentSession(store, at);
  if (session?.subagent === undefined || (session.owner !== user.id && user.role !== 'admin')) throw new ChatError('not-found', 'No such subagent.');
  const agent = await newestAgent(store, session.id);
  const turn = agent === undefined ? undefined : await store.table('turns').get(agent.turn);
  const made = agent === undefined ? { steps: 0, calls: 0 } : await callsOf(store, agent.id);
  const working = agent !== undefined && !isSettled(agent.status);
  const start = turn === undefined ? session.createdAt : turn.continuedAt ?? turn.createdAt;
  const outcome = agent?.outcome;
  const stopped = outcome?.status === 'failed' ? outcome.error.limit : undefined;
  const reason = outcome?.status === 'failed' ? outcome.error.message : outcome?.status === 'cancelled' ? outcome.error?.message ?? 'It was stopped before it finished.' : undefined;
  return {
    call: session.subagentOf ?? session.subagent.run, ...(agent === undefined ? {} : { agent: agent.id }), session: session.id, title: session.title,
    ...(session.subagent.chat === undefined ? {} : { parent: session.subagent.chat }), level: session.subagent.level, working, status: agent?.status ?? 'queued',
    limits: session.subagent.limits,
    used: { steps: made.steps, calls: made.calls, cost: agent?.totalCost ?? 0, time: Math.max(0, (working ? now : agent?.endedAt ?? now) - start) },
    startedAt: start, ...(working && turn !== undefined ? { endsAt: start + turn.limits.turn.time + (turn.waited ?? 0) } : {}),
    ...(stopped === undefined ? {} : { stopped }), ...(reason === undefined ? {} : { reason }),
    resumable: agent !== undefined && (agent.status === 'failed' || agent.status === 'cancelled'),
    // the models its agent called, for someone the hub shows model names
    ...((await ModelNames.for(store, user)).shown ? { models: await subagentModels(store, session.id) } : {}),
  };
}

/** A person's subagent chats (all, or one chat's), newest first. */
export async function subagentChats(store: HubStore, user: Pick<UserView, 'id'>, parent?: SessionId): Promise<SubagentChat[]> {
  const found = (await store.table('sessions').find({ where: { owner: user.id, subagentOf: { exists: true }, archived: false }, order: [['updatedAt', 'desc']], limit: LISTED })).items;
  const out: SubagentChat[] = [];
  for (const session of found) {
    const from = session.subagent?.chat;
    if (from === undefined || (parent !== undefined && from !== parent)) continue;
    out.push({ session: session.id, title: session.title, parent: from, working: session.status === 'running', updatedAt: session.updatedAt });
  }
  return out;
}

/** The subagent chat a call, an agent run or a chat id names. */
async function subagentSession(store: HubStore, at: { run?: RunId | undefined; session?: SessionId | undefined }): Promise<Session | undefined> {
  if (at.session !== undefined) return store.table('sessions').get(at.session);
  if (at.run === undefined) return undefined;
  const run = await store.table('runs').get(at.run);
  if (run === undefined) return undefined;
  const agent = run.fn === SUBAGENT_FN ? (await allRows(store.table('runs'), { where: { parent: run.id, key: SUBAGENT_KEY } }))[0] : run;
  return agent?.session === undefined ? undefined : store.table('sessions').get(agent.session);
}

/** A subagent chat's newest agent run (it has one per time it was started or carried on). */
async function newestAgent(store: HubStore, session: SessionId): Promise<Run | undefined> {
  return (await store.table('runs').find({ where: { session, key: SUBAGENT_KEY }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
}
