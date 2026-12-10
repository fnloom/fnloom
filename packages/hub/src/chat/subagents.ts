/**
 * Subagents (`hub/subagent`, `core/subagent.ts`): a run hands a piece of work to a fresh chat agent. The agent answers
 * in a chat of its own, made here: hidden (never listed, deleted with the chat it came from), for the same person,
 * with the calling chat's settings (agent, model, chat mode, contextor, fn mode, systems, system prompt) and its live
 * session state (shared, not copied), but none of its transcript, loaded fns or context: what the subagent knows is its command and what
 * the context layer brings for it. The command is its first message, read as any message is (`TurnService
 * .subagentTurn`): the hub's extras, suggestions, loads, recalled memories and hooks. Its turn sits under the calling
 * run's turn (`Turn.parentTurn`, so its spend adds to that turn too), and its agent run is a child of the `hub/subagent`
 * run (`SUBAGENT_KEY`), so the run tree, cost roll-up, cancel and the agent nesting limit all reach it.
 *
 * What it inherits, and why: the person (its permissions, budgets, memories and connections are theirs), the chat's
 * systems and fn mode (never more than the chat may), the chat's state itself (the working folder a fn left there: what
 * the subagent's fns change there shows in the chat, under the state service's per-field rule), and the
 * chat's ledger (`forkOf`: its spend counts in the chat's budgets). Not the conversation: a subagent is handed one job,
 * and a long transcript would cost each of its steps.
 */
import {
  isSettled, mintId, SUBAGENT_FN, type ActorId, SUBAGENT_KEY, type ModelChoice, type ResolvedLimits, type Run, type RunId, type RunSettled, type Session, type SessionId, type SubagentScope, type Turn, type TurnId,
} from '@fnloom/core';
import type { ChatDeps } from './deps.ts';
import type { People } from './people.ts';
import { DEFAULT_AGENT } from './sessions.ts';
import { clip } from './support.ts';
import type { StoreTurnService } from './turns.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';

/** How many subagents deep a turn's subagents are followed (`FNLOOM_SUBAGENT_MAX_DEPTH` is at most 8): a guard against a loop. */
const MAX_SUBAGENT_TURNS = 8;

/**
 * The turns of a turn's subagents, and of theirs, nearest first: each `hub/subagent` run's agent answers in a turn of
 * its own, which the calling turn's tree, undo and spend take in.
 */
export async function subagentTurns(store: HubStore, turn: TurnId): Promise<TurnId[]> {
  const found: TurnId[] = [];
  let level: TurnId[] = [turn];
  for (let depth = 0; level.length > 0 && depth < MAX_SUBAGENT_TURNS; depth++) {
    const next: TurnId[] = [];
    for (const id of level) {
      for (const run of await allRows(store.table('runs'), { where: { turn: id, fn: SUBAGENT_FN } })) {
        const agents = await allRows(store.table('runs'), { where: { parent: run.id, key: SUBAGENT_KEY } });
        next.push(...agents.map((agent) => agent.turn).filter((child) => child !== id && !found.includes(child)));
      }
    }
    found.push(...next);
    level = next;
  }
  return found;
}

/** A session's model setting, when there is one. */
function modelOf(model: ModelChoice | undefined): { model?: ModelChoice } {
  return model === undefined ? {} : { model };
}

/** What starting a subagent takes: the `hub/subagent` run, its turn and chat, what the subagent may do, and its command. */
export interface SubagentStart {
  /** The `hub/subagent` run. */
  readonly run: Pick<Run, 'id' | 'caller' | 'priority'>;
  /** The turn the `hub/subagent` run is in. */
  readonly turn: Turn;
  /** The chat the `hub/subagent` run is in, if any. */
  readonly session: Session | undefined;
  readonly scope: SubagentScope;
  /** The subagent's limits, carved out of the calling turn's. */
  readonly limits: ResolvedLimits;
  readonly model?: ModelChoice | undefined;
  readonly command: string;
}

/** A subagent that started: its chat, its turn and its agent run, and when that settles. */
export interface StartedSubagent {
  readonly session: SessionId;
  readonly turn: Turn;
  readonly run: RunId;
  readonly settled: Promise<RunSettled>;
}

/** A subagent can't be carried on (not the person's, not a subagent's chat, or still working): the model reads why. */
export class SubagentNotResumable extends Error {
  override readonly name = 'SubagentNotResumable';
}

/** Subagents' chats and turns on the store. */
export class StoreSubagentService {
  readonly #deps: Pick<ChatDeps, 'store' | 'clock' | 'random' | 'log' | 'runs' | 'settings'>;
  readonly #people: People;
  readonly #turns: StoreTurnService;

  constructor(deps: Pick<ChatDeps, 'store' | 'clock' | 'random' | 'log' | 'runs' | 'settings'>, people: People, turns: StoreTurnService) {
    this.#deps = deps;
    this.#people = people;
    this.#turns = turns;
  }

  /** Make the subagent's chat, send its command there and start its agent under the `hub/subagent` run. */
  async start(input: SubagentStart): Promise<StartedSubagent> {
    const { store, clock, random, log } = this.#deps;
    const from = input.session;
    const fn = from?.agent ?? DEFAULT_AGENT;
    const agent = await this.#people.agent(fn);
    const person = input.turn.user.id;
    const now = clock();
    const session: Session = {
      id: mintId('session', random),
      title: clip(input.command, this.#deps.settings.chat.FNLOOM_TITLE_LENGTH),
      owner: person,
      agent: fn,
      ...(from?.mode === undefined ? {} : { mode: from.mode }),
      ...(from?.contextor === undefined ? {} : { contextor: from.contextor }),
      ...(from?.fnMode === undefined ? {} : { fnMode: from.fnMode }),
      ...(from?.instructions === undefined ? {} : { instructions: from.instructions }),
      ...modelOf(input.model ?? from?.model),
      systems: from?.systems ?? 'all',
      participants: [
        // the person reads it when they open it, and is never notified of it: its caller reports back
        { actor: person, role: 'owner', notify: 'none', joinedAt: now },
        { actor: agent.id, role: 'agent', notify: 'none', joinedAt: now },
      ],
      // the chat's ledger counts its spend (an A/B fork's chat for a subagent started in a variant), and it goes with the chat
      ...(from === undefined ? {} : { forkOf: from.forkOf ?? from.id }),
      subagentOf: input.run.id,
      subagent: input.scope,
      tools: [],
      context: [],
      status: 'running',
      transcript: [],
      createdAt: now,
      updatedAt: now,
      archived: false,
    };
    // no state of its own: its fns read and write the calling chat's (`SubagentScope.state`, `TableStateService`)
    await store.table('sessions').insert(session);
    const turn = await this.#turns.subagentTurn({
      session, author: input.run.caller, text: input.command, user: input.turn.user, actor: input.turn.actor, client: input.turn.client, limits: input.limits, parentTurn: input.turn.id,
    });
    let started: Awaited<ReturnType<ChatDeps['runs']['start']>>;
    try {
      started = await this.#deps.runs.start({
        fn, args: {}, turn: turn.id, session: session.id, parent: input.run.id, key: SUBAGENT_KEY, actor: input.turn.actor, caller: agent.id,
        priority: input.run.priority, background: false, handlers: [], budget: { cost: input.limits.turn.cost, time: input.limits.turn.time },
      });
    } catch (error) {
      await this.#turns.settle(turn.id, 'failed');
      throw error;
    }
    await store.table('turns').update(turn.id, { root: started.run });
    log.info('chat.subagent.started', { run: input.run.id, session: session.id, turn: turn.id, agent: started.run, level: input.scope.level });
    return { session: session.id, turn: { ...turn, root: started.run }, run: started.run, settled: started.settled };
  }

  /**
   * Carry on a subagent that stopped (`hub/subagent` with `resume`, or a person's Continue): the same chat, so its
   * conversation and what it found stay, answering for the new `hub/subagent` run, with the follow-up as its next
   * message and fresh limits (`scope`). Refused when the chat isn't a stopped subagent of the same person.
   */
  async resume(input: SubagentStart & { resume: SessionId }): Promise<StartedSubagent> {
    const { store, log } = this.#deps;
    const session = await this.stopped(input.resume, input.turn.user.id);
    // claimed in one transaction: a second Continue of the same stop (a double click, two hubs) is refused, never run twice
    const updated = await store.tx(async (tx) => {
      const now = await tx.table('sessions').get(session.id);
      if (now === undefined || now.status === 'running' || (now.subagentOf !== undefined && now.subagentOf !== session.subagentOf)) {
        throw new SubagentNotResumable(`the subagent ${session.id} is already carrying on: wait for its result`);
      }
      return tx.table('sessions').update(session.id, { subagentOf: input.run.id, subagent: input.scope, status: 'running', ...modelOf(input.model ?? session.model) });
    });
    const fn = session.agent;
    const agent = await this.#people.agent(fn);
    const turn = await this.#turns.subagentTurn({
      session: updated, author: input.run.caller, text: input.command, user: input.turn.user, actor: input.turn.actor, client: input.turn.client, limits: input.limits, parentTurn: input.turn.id,
    });
    let started: Awaited<ReturnType<ChatDeps['runs']['start']>>;
    try {
      started = await this.#deps.runs.start({
        fn, args: {}, turn: turn.id, session: session.id, parent: input.run.id, key: SUBAGENT_KEY, actor: input.turn.actor, caller: agent.id,
        priority: input.run.priority, background: false, handlers: [], budget: { cost: input.limits.turn.cost, time: input.limits.turn.time },
      });
    } catch (error) {
      await this.#turns.settle(turn.id, 'failed');
      throw error;
    }
    await store.table('turns').update(turn.id, { root: started.run });
    log.info('chat.subagent.resumed', { run: input.run.id, session: session.id, turn: turn.id, agent: started.run });
    return { session: session.id, turn: { ...turn, root: started.run }, run: started.run, settled: started.settled };
  }

  /**
   * A subagent's chat that may be carried on by `person`: theirs, a subagent's, and not working now. Throws
   * (`SubagentNotResumable`) with why otherwise.
   */
  async stopped(id: SessionId, person: ActorId): Promise<Session> {
    const { store } = this.#deps;
    const session = await store.table('sessions').get(id);
    if (session?.subagent === undefined || session.owner !== person) throw new SubagentNotResumable(`there is no subagent ${id} of yours to carry on: give the \`session\` from a subagent's result`);
    const working = (await allRows(store.table('runs'), { where: { session: id, key: SUBAGENT_KEY } })).some((run) => !isSettled(run.status));
    if (working) throw new SubagentNotResumable(`the subagent ${id} is still working: wait for its result, or stop it first`);
    return session;
  }

  /**
   * The subagent a `hub/subagent` run already started (it is running again after a hub restart): its agent run, chat
   * and turn, or undefined when it started none.
   */
  async existing(run: RunId): Promise<{ run: Run; session: Session | undefined; turn: Turn | undefined } | undefined> {
    const { store } = this.#deps;
    const agent = (await store.table('runs').find({ where: { parent: run, key: SUBAGENT_KEY }, limit: 1 })).items[0];
    if (agent === undefined) return undefined;
    const [session, turn] = await Promise.all([
      agent.session === undefined ? undefined : store.table('sessions').get(agent.session),
      store.table('turns').get(agent.turn),
    ]);
    return { run: agent, session, turn };
  }
}
