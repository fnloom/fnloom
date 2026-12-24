/**
 * Subagents (`hub/subagent`, `core/subagent.ts`): a run hands a piece of work to a fresh chat agent. The agent answers
 * in a chat of its own, made here: hidden (never listed, deleted with the chat it came from), for the same person,
 * with the calling chat's settings (agent, model, chat mode, contextor, fn mode, systems, system prompt) and its live
 * session state (shared, not copied), but none of its transcript, loaded fns or context: what the subagent knows is its command and what
 * the context layer brings for it. The fns its caller named (`fns`) start loaded (`namedFns`). The command is its first message, read as any message is (`TurnService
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
  isSettled, Json, mintId, PLAN_AGENT_FN, QualifiedName, subagentAllows, SUBAGENT_FN, type PlanScope, type SessionInstances, SubagentArgs, type ActorId, type ChatMessage, SUBAGENT_KEY, type ModelChoice, type ReceivedFrom, type ResolvedLimits, type Run, type RunId, type RunSettled, type Session, type SessionId,
  type SubagentResolvedLimits, type SubagentScope, type Turn, type TurnId,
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

/** The most of the fns a caller named that start in its subagent's tools; it finds and loads the others as any chat does. */
const NAMED_FNS = 12;

/** The fns the caller named for this subagent one by one (no patterns), as far as it may use them: it was given them for its job, so it need not look for them first. */
function namedFns(scope: SubagentScope): QualifiedName[] {
  const named = (scope.limits?.fns ?? []).flatMap((fn) => { const name = QualifiedName.safeParse(fn); return name.success ? [name.data] : []; });
  return [...new Set(named)].filter((name) => subagentAllows(scope, name)).slice(0, NAMED_FNS);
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

/**
 * What starting the plan agent takes (`hub/plan_research`): the research run, its turn and chat, the plan scope,
 * the fns it may use (patterns), the instances it reads with, its limits and model, and its command.
 */
export interface PlanAgentStart {
  /** The research run (`hub/plan_research`): the agent's run is its child. */
  readonly run: Pick<Run, 'id' | 'caller' | 'priority'>;
  readonly turn: Turn;
  /** The chat the research run is in, if any: the agent's approvals show there and its spend counts in its budgets. */
  readonly session: Session | undefined;
  readonly plan: PlanScope;
  /** The fns it may use: the chosen systems' fns as patterns, and its own tools. */
  readonly fns: readonly string[];
  readonly instances?: SessionInstances | undefined;
  readonly limits: ResolvedLimits;
  readonly scopeLimits: SubagentResolvedLimits;
  readonly model?: ModelChoice | undefined;
  readonly command: string;
  readonly title: string;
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

/** How long a person's message to a stopped subagent waits for the turn it starts before the send gives up waiting. */
const TOLD_WAIT = 30_000;

/** The words a carry-on with no message of its own (Continue, a raised limit) hands the subagent. */
export const CARRY_ON_COMMAND = 'Carry on with the job from where you stopped. You have more room now.';

/** A person's message that carries on a stopped subagent: who wrote it, and the send waiting for the turn it starts. */
interface Told {
  readonly author: ActorId;
  /** Another chat sent it (`hub/chat_send`): the message the subagent's next turn starts with is marked as received. */
  readonly received?: ReceivedFrom | undefined;
  readonly started: (made: { readonly turn: Turn; readonly message: ChatMessage }) => void;
}

/** Subagents' chats and turns on the store. */
export class StoreSubagentService {
  readonly #deps: Pick<ChatDeps, 'store' | 'clock' | 'random' | 'log' | 'runs' | 'settings'>;
  readonly #people: People;
  readonly #turns: StoreTurnService;
  /** Carry-ons on their way, by subagent chat. */
  readonly #resuming = new Map<SessionId, Promise<{ readonly state: 'started' | 'going'; readonly settled?: Promise<RunSettled> }>>();
  /** People's messages carrying a subagent on, by the key of the `hub/subagent` call made for them. */
  readonly #told = new Map<string, Told>();

  constructor(deps: Pick<ChatDeps, 'store' | 'clock' | 'random' | 'log' | 'runs' | 'settings'>, people: People, turns: StoreTurnService) {
    this.#deps = deps;
    this.#people = people;
    this.#turns = turns;
  }

  /** Make the subagent's chat, send its command there and start its agent under the `hub/subagent` run. */
  async start(input: SubagentStart): Promise<StartedSubagent> {
    const { clock, random, log } = this.#deps;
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
      tools: namedFns(input.scope),
      context: [],
      status: 'running',
      transcript: [],
      createdAt: now,
      updatedAt: now,
      archived: false,
    };
    // no state of its own: its fns read and write the calling chat's (`SubagentScope.state`, `TableStateService`)
    const started = await this.#begin(session, input, agent.id);
    log.info('chat.subagent.started', { run: input.run.id, session: session.id, turn: started.turn.id, agent: started.run, level: input.scope.level });
    return started;
  }

  /**
   * Start the plan agent for a plan's research (`hub/plan_research`): a subagent's chat of its own, hidden, for the
   * same person, with the agent `hub/plan_agent`, fn mode `read` (the hub's gate lets only its own tools through
   * beyond reads: `fns/gate.ts`), the chosen systems' fns and its tools as its only fns (`SubagentScope.fns`), the
   * chosen instances, no subagents of its own, and the plan it researches (`Session.plan`). Its chat's ledger is the
   * calling chat's, as a subagent's is; its turn sits under the research run's.
   */
  async startPlanAgent(input: PlanAgentStart): Promise<StartedSubagent> {
    const { random, clock, log } = this.#deps;
    const from = input.session;
    const agent = await this.#people.agent(PLAN_AGENT_FN);
    const person = input.turn.user.id;
    const now = clock();
    const above = from?.subagent;
    const scope: SubagentScope = {
      run: input.run.id, turn: input.turn.id, ...(from === undefined ? {} : { chat: above?.chat ?? from.id }),
      ...(from === undefined ? {} : { state: above?.state ?? from.id }),
      level: (above?.level ?? 0) + 1, depthLeft: 0, fns: [[...input.fns]],
      ...(input.scopeLimits.maxSteps === undefined ? {} : { maxSteps: input.scopeLimits.maxSteps }), limits: input.scopeLimits,
    };
    const session: Session = {
      id: mintId('session', random),
      title: clip(input.title, this.#deps.settings.chat.FNLOOM_TITLE_LENGTH),
      owner: person,
      agent: PLAN_AGENT_FN,
      fnMode: 'read',
      ...modelOf(input.model),
      // every system's context may be searched (`plan.sources` narrows it); its fns are held to the chosen systems by `scope.fns`
      systems: 'all',
      ...(input.instances === undefined || Object.keys(input.instances).length === 0 ? {} : { instances: input.instances }),
      participants: [
        { actor: person, role: 'owner', notify: 'none', joinedAt: now },
        { actor: agent.id, role: 'agent', notify: 'none', joinedAt: now },
      ],
      ...(from === undefined ? {} : { forkOf: from.forkOf ?? from.id }),
      subagentOf: input.run.id,
      subagent: scope,
      plan: input.plan,
      tools: [],
      context: [],
      status: 'running',
      transcript: [],
      createdAt: now,
      updatedAt: now,
      archived: false,
    };
    const started = await this.#begin(session, { run: input.run, turn: input.turn, limits: input.limits, command: input.command }, agent.id);
    log.info('chat.plan-agent.started', { run: input.run.id, session: session.id, turn: started.turn.id, agent: started.run, plan: input.plan.plan });
    return started;
  }

  /** Store a subagent's chat, send its command there and start its agent under the run that asked for it. */
  async #begin(session: Session, input: Pick<SubagentStart, 'run' | 'turn' | 'limits' | 'command'>, caller: ActorId): Promise<StartedSubagent> {
    const { store } = this.#deps;
    await store.table('sessions').insert(session);
    const turn = await this.#turns.subagentTurn({
      session, author: input.run.caller, text: input.command, user: input.turn.user, actor: input.turn.actor, client: input.turn.client, limits: input.limits, parentTurn: input.turn.id,
    });
    let started: Awaited<ReturnType<ChatDeps['runs']['start']>>;
    try {
      started = await this.#deps.runs.start({
        fn: session.agent, args: {}, turn: turn.id, session: session.id, parent: input.run.id, key: SUBAGENT_KEY, actor: input.turn.actor, caller,
        priority: input.run.priority, background: false, handlers: [], budget: { cost: input.limits.turn.cost, time: input.limits.turn.time },
      });
    } catch (error) {
      await this.#turns.settle(turn.id, 'failed');
      throw error;
    }
    await store.table('turns').update(turn.id, { root: started.run });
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
    // a person's message that carried it on is theirs in its chat, not the calling agent's
    const key = (await store.table('runs').get(input.run.id))?.key;
    const told = key === undefined ? undefined : this.#told.get(key);
    if (key !== undefined) this.#told.delete(key);
    const turn = await this.#turns.subagentTurn({
      session: updated, author: told?.author ?? input.run.caller, text: input.command, ...(told?.received === undefined ? {} : { received: told.received }), user: input.turn.user, actor: input.turn.actor, client: input.turn.client, limits: input.limits, parentTurn: input.turn.id,
    });
    if (told !== undefined) {
      const message = turn.message === undefined ? undefined : await store.table('messages').get(turn.message);
      if (message !== undefined) told.started({ turn, message });
    }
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
   * Carry on a stopped subagent for a person (Continue, or a limit raised with "carry on"), with its last limits (or
   * `limits`): a `hub/subagent` call with `resume`, made in the background under the calling chat's agent (the one
   * whose call started it), so when it answers, its answer goes back to that chat. One carry-on per subagent at a time:
   * a second ask while the first is on its way finds it ('going').
   */
  async carryOn(input: { readonly session: Session; readonly by: ActorId; readonly limits?: SubagentResolvedLimits }): Promise<'started' | 'going'> {
    return (await this.#carryOn({ ...input, command: CARRY_ON_COMMAND })).state;
  }

  /**
   * A person's message written in a stopped subagent's chat: it carries the subagent on, as Continue does (its last
   * limits, its answer back to the chat that started it), with the message as what to do next, written as theirs.
   * Resolves with the turn it starts and the message, once the subagent is working. Refused (`SubagentNotResumable`)
   * when it is already carrying on, or when the carry-on stopped before it started (with why). `received`: another
   * chat sent it (`hub/chat_send`), so the message is marked as received from that chat.
   */
  async tell(session: Session, text: string, author: ActorId, received?: ReceivedFrom): Promise<{ readonly turn: Turn; readonly message: ChatMessage }> {
    if (session.subagent === undefined) throw new SubagentNotResumable(`${session.id} is not a subagent's chat`);
    let started: Told['started'] = () => undefined;
    const made = new Promise<{ readonly turn: Turn; readonly message: ChatMessage }>((resolve) => { started = resolve; });
    const key = `${SUBAGENT_KEY}.resume.${mintId('run', this.#deps.random)}`;
    this.#told.set(key, { author, started, ...(received === undefined ? {} : { received }) });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const carried = await this.#carryOn({ session, by: author, command: text, key });
      if (carried.state === 'going' || carried.settled === undefined) throw new SubagentNotResumable('This subagent is already carrying on: send your message again once it is working.');
      // a call that went to the background has not ended: only the turn it starts (or the wait) answers then
      const failed = carried.settled.then((outcome): Promise<never> => {
        if (outcome.status === 'background') return new Promise<never>(() => undefined);
        throw new SubagentNotResumable(`This subagent couldn't carry on: ${outcome.status === 'failed' ? outcome.error.message : outcome.status}`);
      });
      const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { reject(new SubagentNotResumable('This subagent is carrying on with your message, but it hasn\'t started yet. It answers here when it does.')); }, TOLD_WAIT);
      });
      return await Promise.race([made, failed, late]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.#told.delete(key);
    }
  }

  async #carryOn(input: { readonly session: Session; readonly by: ActorId; readonly limits?: SubagentResolvedLimits; readonly command: string; readonly key?: string }): Promise<{ readonly state: 'started' | 'going'; readonly settled?: Promise<RunSettled> }> {
    // a second ask while the first is on its way finds it
    const pending = this.#resuming.get(input.session.id);
    if (pending !== undefined) { await pending; return { state: 'going' }; }
    const started = this.#startCarryOn(input);
    this.#resuming.set(input.session.id, started);
    try {
      return await started;
    } finally {
      this.#resuming.delete(input.session.id);
    }
  }

  async #startCarryOn(input: { readonly session: Session; readonly by: ActorId; readonly limits?: SubagentResolvedLimits; readonly command: string; readonly key?: string }): Promise<{ readonly state: 'started' | 'going'; readonly settled?: Promise<RunSettled> }> {
    const { session } = input;
    const limits = input.limits ?? session.subagent?.limits;
    const agent = (await this.#deps.store.table('runs').find({ where: { session: session.id, key: SUBAGENT_KEY }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
    const callId = session.subagentOf ?? agent?.parent;
    const first = callId === undefined ? undefined : await this.#deps.runs.get(callId);
    if (first === undefined) throw new SubagentNotResumable('The subagent\'s call is gone.');
    // already carrying on (a carry-on started here or on another hub, not yet running): that one stands
    const resumes = (run: Run): boolean => run.args !== null && typeof run.args === 'object' && !Array.isArray(run.args) && run.args['resume'] === session.id && !isSettled(run.status);
    if (resumes(first) || (await allRows(this.#deps.store.table('runs'), { where: { turn: first.turn, fn: SUBAGENT_FN } })).some(resumes)) return { state: 'going' };
    const args = SubagentArgs.parse({
      command: input.command, resume: session.id,
      ...(limits === undefined ? {} : {
        limits: { maxSpend: limits.maxSpend, timeout: limits.timeout, ...(limits.maxSteps === undefined ? {} : { maxSteps: limits.maxSteps }), ...(limits.maxTokens === undefined ? {} : { maxTokens: limits.maxTokens }), ...(limits.maxCalls === undefined ? {} : { maxCalls: limits.maxCalls }), ...(limits.depth === 0 ? {} : { depth: limits.depth }) },
      }),
    });
    const started = await this.#deps.runs.start({
      fn: SUBAGENT_FN, args: Json.parse(args), turn: first.turn, ...(first.session === undefined ? {} : { session: first.session }), ...(first.parent === undefined ? {} : { parent: first.parent }),
      key: input.key ?? `${SUBAGENT_KEY}.resume.${mintId('run', this.#deps.random)}`, actor: first.actor, caller: first.caller, priority: first.priority, background: true, handlers: [],
    });
    this.#deps.log.info('chat.subagent.resume-asked', { session: session.id, by: input.by, run: started.run, told: input.key !== undefined });
    return { state: 'started', settled: started.settled };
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
