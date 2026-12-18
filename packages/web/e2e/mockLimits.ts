/**
 * The mock hub's limits and subagents (`core/limits.ts`, `core/subagent.ts`): a chat whose last turn ran out of time
 * ("Plan the fixes"), with two subagent calls, one stopped at its time limit and one still working, each with a chat
 * of its own (listed under the chat, never on its own); the admin's ceilings; changing a limit (the turn carries on,
 * a stopped subagent resumes, a working one gets more room) and asking for more. A stand-in for building the UI.
 */
import {
  ChatMessage, type ContextPlan, effectiveLimits, Json, LIMITS_DEFAULT, limitHit, limitInfo, limitValueText, mintId, Run, Session, SubagentResult, type ChangeLimitBody, type ChangeLimitResult, type LimitSettings, type LimitSettingsView,
  type RunId, type SessionId, type SubagentView, type TurnId,
} from '@fnloom/core';
import { fixture } from './fixture.ts';
import type { MockChat } from './mockChat.ts';

const AGENT = 'act_agent';
const SUBAGENT = 'hub/subagent';

/** The request of the plan being written in the mock's "Plan the game system" chat (long, as the person wrote it). */
export const LIVE_PLAN_REQUEST = 'Build a system for authoring games: levels, characters and rules written as data, a preview that runs them as you edit, and a way to share a game with the family.';

/** Where the mock keeps a plan being written (`PlanDouble.drafts`) and a done one (`PlanDouble.plans`). */
export interface LivePlans {
  readonly drafts: Map<RunId, { readonly plan: ContextPlan; shown: number }>;
  readonly plans: Map<RunId, { readonly plan: ContextPlan; readonly createdAt: number }>;
}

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

  /**
   * "Plan the game system" (2026-12-17, watching a plan live): a plan being written in the background, made with
   * research (`hub/plan`, its draft growing on each read: "Watch the plan"), and an earlier plan done whose research is
   * running (`hub/plan_research`), with the plan agent's own chat reading the engines' docs ("Watch the agent").
   */
  seedLivePlan(plan: ContextPlan, plans: LivePlans): { session: SessionId; writing: RunId; done: RunId; research: RunId; agentChat: SessionId } {
    const chat = this.#chat;
    const now = this.#now();
    const parent = chat.create('Plan the game system');
    chat.sessions.set(parent.id, { ...parent, updatedAt: now - 5_000, status: 'running' });
    const owner = chat.session(parent.id).owner;
    const turn = mintId('turn');
    const research = mintId('run');
    const done = mintId('run');
    const writing = mintId('run');
    const later = mintId('turn');
    const agent = mintId('run');
    const base = { fnVersion: '1', kind: 'native' as const, system: 'hub', turn, session: parent.id, actor: owner, caller: AGENT, allowed: { cancel: true, pause: false, background: true }, priority: 'interactive' as const, attempt: 1, errors: [], stateChanges: [] };
    const researched: ContextPlan = { ...plan, description: 'Pick a game engine for the authoring system.', research: [{ run: research, status: 'running', cost: 0.12, time: 95_000, questions: [] }] };
    chat.runs.set(done, fixture(Run, {
      ...base, id: done, fn: 'hub/plan', root: done, key: done, args: { description: researched.description }, status: 'done', cost: 0.05, totalCost: 0.17, background: false,
      createdAt: now - 400_000, startedAt: now - 400_000, endedAt: now - 300_000, outcome: { status: 'done', result: Json.parse(researched) },
    }));
    plans.plans.set(done, { plan: researched, createdAt: now - 400_000 });
    const researchArgs = { run: done, sources: { context: 'all' }, systems: [{ system: 'web' }], target: 'me' };
    chat.runs.set(research, fixture(Run, {
      ...base, id: research, fn: 'hub/plan_research', root: done, parent: done, key: 'plan-research', args: researchArgs, status: 'running', cost: 0, totalCost: 0.12, background: false,
      createdAt: now - 296_000, startedAt: now - 95_000, progress: { fraction: 0.32, message: 'Staged 3 (3 new, 0 updates, 0 conflicts, 0 known) · 1 question added' },
    }));
    chat.runs.set(writing, fixture(Run, {
      ...base, turn: later, id: writing, fn: 'hub/plan', root: writing, key: writing, status: 'running', cost: 0.0684, totalCost: 0.0684, background: true, createdAt: now - 172_000, startedAt: now - 172_000,
      args: { description: LIVE_PLAN_REQUEST, research: { sources: { context: 'all' }, systems: [{ system: 'web' }], target: 'me' } },
      progress: { fraction: 0.29, message: 'Writing options at level 2 · 45 questions (40 open) · level 3 · $0.0684 · 172 s' },
    }));
    plans.drafts.set(writing, { plan: { ...plan, description: LIVE_PLAN_REQUEST }, shown: 1 });
    // the plan agent's own chat: what it was told, and what it is reading now
    const limits = { maxSpend: 1, timeout: 600_000, depth: 0, from: { time: 'asked' as const, cost: 'asked' as const } };
    const own = fixture(Session, {
      id: mintId('session'), title: 'Research: Pick a game engine for the authoring system.', owner, agent: 'hub/plan_agent', subagentOf: research, fnMode: 'read',
      subagent: { run: research, turn, chat: parent.id, state: parent.id, level: 1, depthLeft: 0, limits },
      participants: [{ actor: owner, role: 'owner', notify: 'none', joinedAt: now - 95_000 }, { actor: AGENT, role: 'agent', notify: 'none', joinedAt: now - 95_000 }],
      systems: 'all', tools: [], context: [], status: 'running', transcript: [], createdAt: now - 95_000, updatedAt: now - 2_000, archived: false,
    });
    chat.sessions.set(own.id, own);
    const ownTurn = mintId('turn');
    const read = mintId('run');
    const reading = mintId('run');
    const ownBase = { ...base, turn: ownTurn, session: own.id, root: agent, parent: agent };
    chat.runs.set(read, fixture(Run, { ...ownBase, id: read, fn: 'web/fetch', system: 'web', key: read, args: { url: 'https://docs.godotengine.org/en/stable/about/introduction.html' }, status: 'done', cost: 0, totalCost: 0, background: false, createdAt: now - 60_000, startedAt: now - 60_000, endedAt: now - 52_000, outcome: { status: 'done', result: { title: 'Introduction — Godot Engine', text: 'Godot is a free and open source game engine…' } } }));
    chat.runs.set(reading, fixture(Run, { ...ownBase, id: reading, fn: 'web/fetch', system: 'web', key: reading, args: { url: 'https://docs.defold.com/manuals/introduction/' }, status: 'running', cost: 0, totalCost: 0, background: false, createdAt: now - 6_000, startedAt: now - 6_000 }));
    chat.messages.set(own.id, [
      fixture(ChatMessage, { id: mintId('message'), session: own.id, turn: ownTurn, author: AGENT, role: 'user', status: 'done', runs: [], replyAll: false, answerers: [], createdAt: now - 95_000, parts: [{ type: 'text', text: 'Research this plan: Pick a game engine for the authoring system.\nRead with the read fns of: web. What you stage goes into Ada (me).' }] }),
      fixture(ChatMessage, {
        id: mintId('message'), session: own.id, turn: ownTurn, author: AGENT, role: 'assistant', status: 'streaming', runs: [read, reading], replyAll: false, answerers: [], createdAt: now - 90_000,
        parts: [{ type: 'text', text: 'The plan asks which engine runs the preview. Godot\'s docs say it is free and open source and exports to the web; now reading Defold\'s introduction to compare.' }],
      }),
    ]);
    const view: SubagentView = {
      call: research, agent, session: own.id, title: own.title, parent: parent.id, level: 1, working: true, status: 'running', limits,
      used: { steps: 4, calls: 5, cost: 0.12, time: 95_000 }, startedAt: now - 95_000, endsAt: now - 95_000 + limits.timeout, resumable: false,
    };
    this.#subagents.set(research, { call: research, session: own.id, view });
    chat.messages.set(parent.id, [
      fixture(ChatMessage, { id: mintId('message'), session: parent.id, turn, author: owner, role: 'user', status: 'done', runs: [], replyAll: false, answerers: [AGENT], createdAt: now - 410_000, parts: [{ type: 'text', text: 'Plan which game engine the authoring system should use, and research the engines.' }] }),
      fixture(ChatMessage, { id: mintId('message'), session: parent.id, turn, author: AGENT, role: 'assistant', status: 'done', runs: [done, research], replyAll: false, answerers: [], createdAt: now - 300_000, parts: [{ type: 'text', text: 'The plan is on its card; its research is reading the engines\' docs now.' }] }),
      fixture(ChatMessage, { id: mintId('message'), session: parent.id, turn: later, author: owner, role: 'user', status: 'done', runs: [], replyAll: false, answerers: [AGENT], createdAt: now - 180_000, parts: [{ type: 'text', text: LIVE_PLAN_REQUEST }] }),
      fixture(ChatMessage, { id: mintId('message'), session: parent.id, turn: later, author: AGENT, role: 'assistant', status: 'done', runs: [writing], replyAll: false, answerers: [], createdAt: now - 170_000, parts: [{ type: 'text', text: 'The plan is being written on its card: watch the questions appear there, and answer them once it is done.' }] }),
    ]);
    return { session: parent.id, writing, done, research, agentChat: own.id };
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
