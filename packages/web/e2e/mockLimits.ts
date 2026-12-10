/**
 * The mock hub's limits and subagents (`core/limits.ts`, `core/subagent.ts`): a chat whose last turn ran out of time
 * ("Plan the fixes"), with two subagent calls, one stopped at its time limit and one still working, each with a chat
 * of its own (listed under the chat, never on its own); the admin's ceilings; changing a limit (the turn carries on,
 * a stopped subagent resumes, a working one gets more room) and asking for more. A stand-in for building the UI.
 */
import {
  ChatMessage, effectiveLimits, Json, LIMITS_DEFAULT, limitHit, limitInfo, limitValueText, mintId, Run, Session, SubagentResult, type ChangeLimitBody, type ChangeLimitResult, type LimitSettings, type LimitSettingsView,
  type RunId, type SessionId, type SubagentChat, type SubagentView, type TurnId,
} from '@fnloom/core';
import { fixture } from './fixture.ts';
import type { MockChat } from './mockChat.ts';

const AGENT = 'act_agent';
const SUBAGENT = 'hub/subagent';

/** One mock subagent: its call, its chat and how it stands. */
interface MockSubagent {
  call: RunId;
  session: SessionId;
  view: SubagentView;
}

/** The mock's limits: the admin's settings, and the seeded chat with its subagents. */
export class MockLimits {
  readonly #chat: MockChat;
  readonly #now: () => number;
  #settings: LimitSettingsView = { value: LIMITS_DEFAULT, effective: effectiveLimits(LIMITS_DEFAULT) };
  readonly #subagents = new Map<RunId, MockSubagent>();
  /** The chat whose last turn stopped at its time limit. */
  readonly session: SessionId;

  constructor(chat: MockChat, now: () => number = Date.now) {
    this.#chat = chat;
    this.#now = now;
    const seeded = this.#seed();
    this.session = seeded.session;
  }

  settings(): LimitSettingsView {
    return this.#settings;
  }

  setSettings(value: LimitSettings, by: string): LimitSettingsView {
    this.#settings = { value, effective: effectiveLimits(value), setBy: by, updatedAt: this.#now() };
    return this.#settings;
  }

  /** Change a limit: the stopped turn carries on (and finishes), a stopped subagent resumes, a working one gets more. */
  change(body: ChangeLimitBody): ChangeLimitResult {
    const info = limitInfo(body.kind);
    const words = `The ${info.label} is now ${limitValueText(body.value, info.unit)}${body.for === 'always' ? ' for this chat from now on' : ''}.`;
    if (body.kind.startsWith('turn-')) {
      if (body.carryOn === true && body.session !== undefined) { this.#chat.lastLimits.delete(body.session); }
      return { kind: body.kind, value: body.value, ...(body.carryOn === true ? { carriedOn: 'continued' as const } : {}), message: body.carryOn === true ? `${words} Carrying on.` : words };
    }
    const sub = body.run === undefined ? undefined : this.#subagents.get(body.run);
    if (sub !== undefined) {
      const field = body.kind === 'subagent-time' ? 'timeout' : body.kind === 'subagent-cost' ? 'maxSpend' : 'maxSteps';
      const limits = { ...sub.view.limits, [field]: body.value };
      const resumed = body.carryOn === true && !sub.view.working;
      const { stopped: _stopped, reason: _reason, ...rest } = sub.view;
      sub.view = resumed
        ? { ...rest, limits, working: true, status: 'running', resumable: false, startedAt: this.#now(), endsAt: this.#now() + limits.timeout, used: { ...rest.used, time: 0 } }
        : { ...sub.view, limits, ...(sub.view.working ? { endsAt: sub.view.startedAt + limits.timeout } : {}) };
    }
    return { kind: body.kind, value: body.value, ...(body.carryOn === true ? { carriedOn: 'resumed' as const } : {}), message: body.carryOn === true ? `${words} The subagent is carrying on.` : words };
  }

  view(at: { run?: RunId | undefined; session?: SessionId | undefined }): SubagentView {
    const found = [...this.#subagents.values()].find((sub) => sub.call === at.run || sub.session === at.session || sub.view.agent === at.run);
    if (found === undefined) { throw new Error('No such subagent.'); }
    return found.view;
  }

  chats(parent?: SessionId): SubagentChat[] {
    return [...this.#subagents.values()]
      .filter(() => parent === undefined || parent === this.session)
      .map((sub) => ({ session: sub.session, title: this.#chat.session(sub.session).title, parent: this.session, working: sub.view.working, updatedAt: this.#now() }));
  }

  #seed(): { session: SessionId; turn: TurnId } {
    const now = this.#now();
    const chat = this.#chat;
    const parent = chat.create('Plan the fixes');
    chat.sessions.set(parent.id, { ...parent, updatedAt: now - 30_000 });
    const turn = mintId('turn');
    const stopped = this.#subagent(parent.id, turn, {
      command: 'Read the approval code and list every place a card is raised, with file and line. Change nothing.', title: 'Read the approval code', working: false, started: now - 1_900_000,
      used: { steps: 41, calls: 52, cost: 1.12, time: 1_800_000 }, answer: 'Cards are raised in policies.ts (decide, line 177) and runs.ts (#admit).',
    });
    const working = this.#subagent(parent.id, turn, {
      command: 'Check the bash path parser against the commands in the screenshots and say which words it wrongly reads as paths.', title: 'Check the bash parser', working: true, started: now - 190_000,
      used: { steps: 11, calls: 14, cost: 0.42, time: 190_000 }, answer: 'So far: `add`, `status` and the echo text are read as paths.',
    });
    const ask: ChatMessage = fixture(ChatMessage, {
      id: mintId('message'), session: parent.id, turn, author: chat.session(parent.id).owner, role: 'user', status: 'done', runs: [], replyAll: false, answerers: [AGENT], createdAt: now - 2_000_000,
      parts: [{ type: 'text', text: 'Research the approvals code and the bash parser with two helpers, then plan the fix.' }],
    });
    const answer: ChatMessage = fixture(ChatMessage, {
      id: mintId('message'), session: parent.id, turn, author: AGENT, role: 'assistant', status: 'failed', runs: [stopped, working], replyAll: false, answerers: [], createdAt: now - 1_990_000,
      parts: [{ type: 'text', text: 'I started two helpers to read the code.\n\nI couldn\'t finish: This turn ran out of its time limit (10 min) and was stopped.' }],
    });
    chat.messages.set(parent.id, [ask, answer]);
    chat.lastLimits.set(parent.id, limitHit('turn-time', 600_000, { fn: 'hub/chat', where: { place: 'turn', turn, session: parent.id }, from: 'env' }));
    return { session: parent.id, turn };
  }

  /** A subagent call in the chat, its chat (its command and what it wrote), and how it stands. */
  #subagent(parent: SessionId, turn: TurnId, at: { command: string; title: string; working: boolean; started: number; used: SubagentView['used']; answer: string }): RunId {
    const chat = this.#chat;
    const now = this.#now();
    const call = mintId('run');
    const agent = mintId('run');
    const limits = { maxSpend: 2, timeout: 1_800_000, depth: 0, from: { time: 'env' as const, cost: 'env' as const } };
    const own = fixture(Session, {
      id: mintId('session'), title: at.title, owner: chat.session(parent).owner, agent: 'hub/chat', subagentOf: call,
      subagent: { run: call, turn, chat: parent, state: parent, level: 1, depthLeft: 0, limits },
      participants: [{ actor: chat.session(parent).owner, role: 'owner', notify: 'none', joinedAt: at.started }, { actor: AGENT, role: 'agent', notify: 'none', joinedAt: at.started }],
      systems: 'all', tools: [], context: [], status: at.working ? 'running' : 'idle', transcript: [], createdAt: at.started, updatedAt: now, archived: false,
    });
    chat.sessions.set(own.id, own);
    const ownTurn = mintId('turn');
    chat.messages.set(own.id, [
      fixture(ChatMessage, { id: mintId('message'), session: own.id, turn: ownTurn, author: AGENT, role: 'user', status: 'done', runs: [], replyAll: false, answerers: [], createdAt: at.started, parts: [{ type: 'text', text: at.command }] }),
      fixture(ChatMessage, {
        id: mintId('message'), session: own.id, turn: ownTurn, author: AGENT, role: 'assistant', status: at.working ? 'streaming' : 'failed', runs: [], replyAll: false, answerers: [], createdAt: at.started + 5_000,
        parts: [{ type: 'text', text: at.working ? at.answer : `${at.answer}\n\nI couldn't finish: The subagent "${at.title}" ran out of its time limit (30 min) and was stopped.` }],
      }),
    ]);
    const stop = limitHit('subagent-time', limits.timeout, { where: { place: 'subagent', run: agent, turn: ownTurn, session: own.id }, from: 'env' });
    const result = SubagentResult.parse({
      answer: at.answer, status: 'stopped', reason: `The subagent "${at.title}" ran out of its time limit (30 min) and was stopped.`, calls: [{ fn: 'fs/grep', count: 30, failed: 1 }, { fn: 'fs/read', count: 11, failed: 0 }],
      steps: at.used.steps, modelCalls: at.used.calls, tokens: 182_000, cost: at.used.cost, time: at.used.time, run: agent, session: own.id, limits,
    });
    chat.runs.set(call, fixture(Run, {
      id: call, fn: SUBAGENT, fnVersion: '1', kind: 'native', system: 'hub', root: call, turn, session: parent, key: call, actor: chat.session(parent).owner, caller: AGENT,
      args: { command: at.command }, status: at.working ? 'running' : 'done', allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: at.used.cost, priority: 'interactive',
      background: at.working, attempt: 1, errors: [], stateChanges: [], createdAt: at.started, startedAt: at.started,
      ...(at.working ? { progress: { fraction: at.used.time / limits.timeout, message: `Step ${String(at.used.steps + 1)} · ${String(at.used.calls)} model calls · $${at.used.cost.toFixed(2)} of $2.00 — fs/grep…` } }
        : { endedAt: at.started + at.used.time, outcome: { status: 'done' as const, result: Json.parse(result) } }),
    }));
    const view: SubagentView = {
      call, agent, session: own.id, title: at.title, parent, level: 1, working: at.working, status: at.working ? 'waiting' : 'failed', limits, used: at.used, startedAt: at.started,
      ...(at.working ? { endsAt: at.started + limits.timeout } : { stopped: stop, reason: result.reason ?? '' }), resumable: !at.working,
    };
    this.#subagents.set(call, { call, session: own.id, view });
    return call;
  }
}
