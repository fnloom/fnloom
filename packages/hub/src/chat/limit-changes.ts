/**
 * Changing a limit from where it shows (`core/limits.ts`): a turn's time, steps or spend, or a subagent's, raised while
 * it works (it goes on with the new limit: its deadlines are armed again) or after it stopped at it (and, asked to,
 * it carries on at once: the turn continues, the subagent resumes and its answer goes back to its caller's chat).
 * "From now on" keeps a turn limit as the chat's own (`Session.turnLimits`, read by the limit resolver).
 *
 * Who may: the chat's owner, up to any ceiling an admin set (`LimitSettings`; none out of the box, so any value); an
 * admin past them. Others in a shared chat see which limit it was and who can change it, and may ask for more. A value
 * asked over a ceiling is lowered to it, and the result says so. A limit only an admin
 * changes (a budget, a system's setting) is refused here: the person asks for more (`request`), and the admins are told.
 */
import {
  isSettled, Json, limitInfo, limitValueText, limitWords, mintId, SUBAGENT_FN, SUBAGENT_KEY, SubagentArgs, type ActorId, type ChangeLimitBody, type ChangeLimitResult, type LimitHit, type NotificationLink, type Run,
  type Session, type SubagentResolvedLimits, type Turn, type UserView,
} from '@fnloom/core';
import type { ChatDeps } from './deps.ts';
import { ChatError } from './errors.ts';
import type { NotificationInput, NotificationService, TurnService } from './index.ts';
import { refuseViewer } from './support.ts';
import { activeAdmins } from '../api/events.ts';
import { readLimitSettings } from '../execution/limit-settings.ts';
import type { RunService } from '../execution/index.ts';
import { allRows } from '../store/rows.ts';

/** What changing a limit reads and calls. */
export interface LimitChangeDeps {
  readonly store: ChatDeps['store'];
  readonly clock: ChatDeps['clock'];
  readonly log: ChatDeps['log'];
  readonly runs: Pick<RunService, 'get' | 'rearmTurn' | 'start'>;
  readonly turns: Pick<TurnService, 'continueTurn'>;
  readonly notifications: Pick<NotificationService, 'notify'>;
}

/** The turn limits a person may raise, and the field each sets. */
const TURN_FIELDS = { 'turn-time': 'time', 'turn-cost': 'cost', 'turn-steps': 'steps' } as const;

/** The subagent limits a person may raise, and the field each sets on its resolved limits and on its turn. */
const SUBAGENT_FIELDS = {
  'subagent-time': { limits: 'timeout', turn: 'time' }, 'subagent-cost': { limits: 'maxSpend', turn: 'cost' }, 'subagent-steps': { limits: 'maxSteps', turn: undefined },
  'subagent-tokens': { limits: 'maxTokens', turn: 'tokens' }, 'subagent-calls': { limits: 'maxCalls', turn: 'calls' },
} as const;

type TurnKind = keyof typeof TURN_FIELDS;
type SubagentKind = keyof typeof SUBAGENT_FIELDS;

function isTurnKind(kind: string): kind is TurnKind {
  return kind in TURN_FIELDS;
}

function isSubagentKind(kind: string): kind is SubagentKind {
  return kind in SUBAGENT_FIELDS;
}

/** Changing limits, and asking the admins for more. */
export class LimitChanges {
  readonly #deps: LimitChangeDeps;
  /** Carry-ons on their way, by subagent chat. */
  readonly #resuming = new Map<Session['id'], Promise<'started' | 'going'>>();

  constructor(deps: LimitChangeDeps) {
    this.#deps = deps;
  }

  async change(body: ChangeLimitBody, user: Pick<UserView, 'id' | 'role'>): Promise<ChangeLimitResult> {
    if (isTurnKind(body.kind)) return this.#turn(body, body.kind, user);
    if (isSubagentKind(body.kind)) return this.#subagent(body, body.kind, user);
    // a limit nothing here changes (a provider's, the failed-call limit): carrying on is the action
    if (body.carryOn === true && limitInfo(body.kind).actions.includes('continue')) {
      const turn = await this.#turnOf(body);
      if (turn?.session === undefined) throw new ChatError('not-found', 'No such turn.');
      await this.#chat(turn.session, user);
      await this.#deps.turns.continueTurn(turn.id, user.id);
      return { kind: body.kind, value: body.value, carriedOn: 'continued', message: 'Carrying on.' };
    }
    throw new ChatError('forbidden', `The ${limitInfo(body.kind).label} is changed ${limitInfo(body.kind).changeBy === 'admin' ? 'by an admin' : 'elsewhere'}, not here.`);
  }

  /** A turn's time, steps or spend: of a turn going now or stopped, and from now on for the chat when asked. */
  async #turn(body: ChangeLimitBody, kind: TurnKind, user: Pick<UserView, 'id' | 'role'>): Promise<ChangeLimitResult> {
    const { store, log } = this.#deps;
    const turn = await this.#turnOf(body);
    if (turn?.session === undefined) throw new ChatError('not-found', 'No such turn.');
    const session = await this.#chat(turn.session, user);
    const field = TURN_FIELDS[kind];
    const ceiling = (await readLimitSettings(store)).effective.turn.ceilings[field].value;
    const { value, asked } = held(body.value, user.role === 'admin' ? undefined : ceiling, kind);
    const from = { time: turn.limits.turnFrom?.time ?? 'env', cost: turn.limits.turnFrom?.cost ?? 'env', ...turn.limits.turnFrom, [field]: asked === undefined ? 'raised' : 'ceiling' } as const;
    await store.table('turns').update(turn.id, { limits: { ...turn.limits, turn: { ...turn.limits.turn, [field]: value }, turnFrom: from } });
    if (body.for === 'always') await store.table('sessions').update(session.id, { turnLimits: { ...session.turnLimits, [field]: value } });
    if (field === 'time' && turn.status === 'running') await this.#deps.runs.rearmTurn(turn.id);
    log.info('chat.limit.changed', { kind, turn: turn.id, session: session.id, value, by: user.id, for: body.for });
    let carriedOn: ChangeLimitResult['carriedOn'];
    if (body.carryOn === true && turn.status !== 'running') {
      await this.#deps.turns.continueTurn(turn.id, user.id);
      carriedOn = 'continued';
    }
    return result(kind, value, asked, user.role === 'admin' ? undefined : ceiling, carriedOn, body.for);
  }

  /** A subagent's time, steps, spend, tokens or calls: while it works, or when it stopped (then, asked to, it resumes). */
  async #subagent(body: ChangeLimitBody, kind: SubagentKind, user: Pick<UserView, 'id' | 'role'>): Promise<ChangeLimitResult> {
    const { store, log } = this.#deps;
    const agent = await this.#subagentAgent(body);
    const session = agent?.session === undefined ? undefined : await store.table('sessions').get(agent.session);
    if (agent === undefined || session?.subagent === undefined) throw new ChatError('not-found', 'No such subagent.');
    if (session.owner !== user.id && user.role !== 'admin') throw new ChatError('forbidden', 'Only the person whose subagent it is can change its limits.');
    const turn = await store.table('turns').get(agent.turn);
    if (turn === undefined) throw new ChatError('not-found', 'No such subagent.');
    const { limits: limitField, turn: turnField } = SUBAGENT_FIELDS[kind];
    const ceilings = (await readLimitSettings(store)).effective.subagent.ceilings;
    const field = limitField === 'timeout' ? 'time' : limitField === 'maxSpend' ? 'cost' : limitField === 'maxSteps' ? 'steps' : limitField === 'maxTokens' ? 'tokens' : 'calls';
    const ceiling = ceilings[field].value;
    const { value, asked } = held(body.value, user.role === 'admin' ? undefined : ceiling, kind);
    const limits: SubagentResolvedLimits = { ...session.subagent.limits, [limitField]: value, from: { ...session.subagent.limits.from, [field]: asked === undefined ? 'raised' : 'ceiling' } };
    const running = agent.status === 'running' || agent.status === 'waiting' || agent.status === 'queued' || agent.status === 'awaiting-approval';
    await store.table('sessions').update(session.id, { subagent: { ...session.subagent, limits, ...(limitField === 'maxSteps' ? { maxSteps: value } : {}) } });
    if (turnField !== undefined) await store.table('turns').update(turn.id, { limits: { ...turn.limits, turn: { ...turn.limits.turn, [turnField]: value } } });
    if (turnField === 'time' && running) await this.#deps.runs.rearmTurn(turn.id);
    log.info('chat.limit.changed', { kind, run: agent.id, session: session.id, value, by: user.id, running });
    let carriedOn: ChangeLimitResult['carriedOn'];
    if (body.carryOn === true && !running) {
      await this.#resume(agent, session, limits, user.id);
      carriedOn = 'resumed';
    }
    return result(kind, value, asked, user.role === 'admin' ? undefined : ceiling, carriedOn, 'once');
  }

  /**
   * Carry on a stopped subagent for a person: a `hub/subagent` call with `resume`, made in the background under the
   * calling chat's agent (the one whose call started it), so when it answers, its answer goes back to that chat.
   */
  async #resume(agent: Run, session: Session, limits: SubagentResolvedLimits, by: ActorId): Promise<'started' | 'going'> {
    // one carry-on per subagent at a time: a second ask while the first is on its way finds it
    const pending = this.#resuming.get(session.id);
    if (pending !== undefined) { await pending; return 'going'; }
    const started = this.#startResume(agent, session, limits, by);
    this.#resuming.set(session.id, started);
    try {
      return await started;
    } finally {
      this.#resuming.delete(session.id);
    }
  }

  async #startResume(agent: Run, session: Session, limits: SubagentResolvedLimits, by: ActorId): Promise<'started' | 'going'> {
    const callId = session.subagentOf ?? agent.parent;
    const first = callId === undefined ? undefined : await this.#deps.runs.get(callId);
    if (first === undefined) throw new ChatError('not-found', 'The subagent\'s call is gone.');
    // already carrying on (a carry-on started here or on another hub, not yet running): that one stands
    if (first.args !== null && typeof first.args === 'object' && !Array.isArray(first.args) && first.args['resume'] === session.id && !isSettled(first.status)) return 'going';
    const args = SubagentArgs.parse({
      command: 'Carry on with the job from where you stopped. You have more room now.', resume: session.id,
      limits: { maxSpend: limits.maxSpend, timeout: limits.timeout, ...(limits.maxSteps === undefined ? {} : { maxSteps: limits.maxSteps }), ...(limits.maxTokens === undefined ? {} : { maxTokens: limits.maxTokens }), ...(limits.maxCalls === undefined ? {} : { maxCalls: limits.maxCalls }), ...(limits.depth === 0 ? {} : { depth: limits.depth }) },
    });
    await this.#deps.runs.start({
      fn: SUBAGENT_FN, args: Json.parse(args), turn: first.turn, ...(first.session === undefined ? {} : { session: first.session }), ...(first.parent === undefined ? {} : { parent: first.parent }),
      key: `${SUBAGENT_KEY}.resume.${mintId('run')}`, actor: first.actor, caller: first.caller, priority: first.priority, background: true, handlers: [],
    });
    this.#deps.log.info('chat.subagent.resume-asked', { session: session.id, by });
    return 'started';
  }

  /** Ask the admins for more room on a limit; how many were asked. */
  async request(limit: LimitHit, note: string | undefined, user: Pick<UserView, 'id' | 'name'>): Promise<number> {
    const admins = await activeAdmins(this.#deps.store);
    const words = limitWords(limit);
    const body = `${user.name} asks for more room on the ${words}${note === undefined || note === '' ? '.' : `: ${note}`}`;
    const link: NotificationLink | undefined = limit.where.run !== undefined ? { run: limit.where.run } : limit.where.session !== undefined ? { session: limit.where.session }
      : limit.where.budget !== undefined ? { budget: limit.where.budget } : undefined;
    for (const admin of admins) {
      const title = `More room asked: ${words}`;
      // nothing more specific to open: the budgets page, where the turn and subagent ceilings are
      const input: NotificationInput = { user: admin, reason: 'spend-limit', title, body, link: link ?? { budget: 'limits' } };
      await this.#deps.notifications.notify(input);
    }
    this.#deps.log.info('chat.limit.requested', { kind: limit.kind, by: user.id, admins: admins.length });
    return admins.length;
  }

  /** The turn a change names, else the chat's last turn. */
  async #turnOf(body: ChangeLimitBody): Promise<Turn | undefined> {
    const { store } = this.#deps;
    if (body.turn !== undefined) return store.table('turns').get(body.turn);
    if (body.session === undefined) return undefined;
    return (await store.table('turns').find({ where: { session: body.session }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
  }

  /** The chat a person may change limits in: their own, or any for an admin (others in a shared chat may only ask). */
  async #chat(id: Session['id'], user: Pick<UserView, 'id' | 'role'>): Promise<Session> {
    const session = await this.#deps.store.table('sessions').get(id);
    if (session === undefined || !session.participants.some((p) => p.actor === user.id && p.role !== 'agent')) throw new ChatError('not-found', 'No such chat.');
    refuseViewer(session, user.id);
    if (session.owner !== user.id && user.role !== 'admin') throw new ChatError('forbidden', 'Only the chat\'s owner or an admin can change its limits: ask them, or use Request more.');
    return session;
  }

  /** The subagent's agent run a change names: the run itself, or the agent under a `hub/subagent` call. */
  async #subagentAgent(body: ChangeLimitBody): Promise<Run | undefined> {
    if (body.run === undefined) return undefined;
    const run = await this.#deps.runs.get(body.run);
    if (run?.fn !== SUBAGENT_FN) return run;
    // the newest agent under it (a resumed one answers for a newer call)
    const agents = await allRows(this.#deps.store.table('runs'), { where: { parent: run.id, key: SUBAGENT_KEY }, order: [['createdAt', 'desc']] });
    return agents[0];
  }
}

/** A value held to its ceiling, with what was asked when it was lowered; steps and calls are whole. */
function held(value: number, ceiling: number | undefined, kind: string): { value: number; asked?: number } {
  const rounded = kind.endsWith('steps') || kind.endsWith('calls') || kind.endsWith('tokens') || kind.endsWith('time') ? Math.round(value) : value;
  // no ceiling unless an admin set one
  return ceiling !== undefined && rounded > ceiling ? { value: ceiling, asked: rounded } : { value: rounded };
}

function result(kind: ChangeLimitResult['kind'], value: number, asked: number | undefined, max: number | undefined, carriedOn: ChangeLimitResult['carriedOn'], scope: 'once' | 'always'): ChangeLimitResult {
  const info = limitInfo(kind);
  const now = limitValueText(value, info.unit);
  const message = [
    asked === undefined ? `The ${info.label} is now ${now}${scope === 'always' ? ' for this chat from now on' : ''}.` : `The ${info.label} is now ${now}, the admin's ceiling (you asked for ${limitValueText(asked, info.unit)}).`,
    carriedOn === 'continued' ? 'Carrying on.' : carriedOn === 'resumed' ? 'The subagent is carrying on.' : '',
  ].filter((part) => part !== '').join(' ');
  return { kind, value, ...(asked === undefined ? {} : { asked }), ...(max === undefined ? {} : { max }), ...(carriedOn === undefined ? {} : { carriedOn }), message };
}
