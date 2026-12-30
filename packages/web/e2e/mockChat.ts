/**
 * The mock hub's chat: a few sessions with history across days, and a scripted agent. Sending a message streams an
 * answer token by token while a run reads a file (queued, running with progress, done, with its cost); a message
 * that asks to write something waits for approval first. `!` invocations run, undo reports, the tree, LLM calls,
 * mentions and their hover cards, limits and capabilities all answer from the same in-memory state, and every change
 * goes out on the session's channel as the real hub sends it. A message that says "bad args" first makes a run whose
 * input is refused (retried, as an agent's mistake is), and every LLM call carries what the contextor chose for it
 * (the session's chat mode and contextor, set in its settings). It is a stand-in for building the UI, not a hub.
 */
import { fixture } from './fixture.ts';
import { LATEST_ORDERS, ORDERS_BY_CITY, WAITING_WRITE, WRITE_PREVIEW } from './mockBuild5.ts';
import { PROPOSED_CHANGE, RESCAN_PREVIEW } from './mockDatabase.ts';
import { existsSync } from 'node:fs';
import { FS_CLIENT, INSTALL_PREVIEW, INSTALL_RESULT, MOCK_CLIENTS, WIDGETS_CLIENT } from './mockBuild6.ts';
import {
  splitName, patchInstances, describeChanges, Approval, type ChatInstance, InstanceName, SystemName, type SessionInstancesPatch, type ChatSendTarget, ChatCapabilities, WIDGET_KIND, ChatMessage, HandlerCall, isSettled, LlmInteraction, LlmInteractionId, ModelCallId, ResolvedLimits, Run, RunId, Session, mintId, ActorId, type ApprovalId, Json, type MessagePart, type OutgoingPart,
  QualifiedName, ContentRef, ResourceUri, CHAT_SUGGESTIONS_DEFAULT, type ChatSuggestionsSetting, type HandlerCallId, type RunUpdate, type RunControlAnswer, type RunControls, type SessionControlAction, type SessionControls, type SessionEvent, type LimitHit, type SessionId, type SessionSummary, type TreeNode, type TurnId, type MessageId,
} from '@fnloom/core';
import type { z } from 'zod';
import { summaryOf as summary } from '../src/chat/state/sessions.ts';
import { selectionReport } from '../src/chat/test/fakes.ts';
import { NOTE_TYPE, NOTES_WIDGET, SAMPLE_PAGED_WIDGET, SAMPLE_PROPOSAL, SAMPLE_TABLE, SAMPLE_WIDGET } from '../src/data/test/samples.ts';
import { recordsQueryRunOutput } from './mockRecordsQuery.ts';
import { BASH_CHANGES, FLAGGED_COMMAND, FLAGGED_PREVIEW, RELEASE_COMMAND, RELEASE_PREVIEW, RELEASE_RUN, widgetRunOutput } from './mockBuild8.ts';
import { galleryResult } from './mockDrill.ts';
import { GALLERY } from '../src/components/tables/test/gallery.ts';

/** Send one event on a session's channel. */
export type EmitSession = (session: SessionId, event: SessionEvent) => void;

const AGENT = 'act_agent';
const DAY = 86_400_000;
/** The time between the steps of the mock's thinking turn ("think step by step"), in ms. */
const THINK_STEP = 1_200;
/** How long a mock run takes when nothing says otherwise: four progress steps of this. */
const STEP = 250;
/** The fs system's shell fn, which the mock runs as a stand-in shell (`bashStandIn`). */
const BASH = 'fs/bash';
/** fs's whole-file write, which attaches the file's diff to the message that ran it. */
const WRITE = 'fs/write';
/** The fs system's actor, which posts what its `!` runs attach. */
const FS_ACTOR = 'act_fs';

/** Commands the stand-in shell runs without asking (anything else asks through fs/bash's confirm handler). */
const SAFE_COMMANDS = new Set(['ls', 'echo', 'pwd', 'cat']);

/** A command's text from fs/bash's args. */
function commandOf(args: Json): string {
  return typeof args === 'object' && args !== null && !Array.isArray(args) && typeof args['command'] === 'string' ? args['command'] : '';
}

/** The simple commands a line runs, in order, with `for v in a b; do …; done` loops spelled out and `$v` filled in. */
function simpleCommands(command: string): string[] {
  const split = (text: string): string[] => text.split(/;|&&/).map((p) => p.trim()).filter((p) => p !== '');
  const out: string[] = [];
  let rest = command;
  for (;;) {
    const loop = /for\s+(\w+)\s+in\s+([^;]*);\s*do\s+(.*?);?\s*done/.exec(rest);
    out.push(...split(loop === null ? rest : rest.slice(0, loop.index)));
    if (loop === null) { return out; }
    const [whole, name = '', values = '', body = ''] = loop;
    for (const value of values.trim().split(/\s+/)) { out.push(...split(body).map((p) => p.replaceAll(`$${name}`, value))); }
    rest = rest.slice(loop.index + whole.length);
  }
}

/** The chats whose runs are still going, for their own Stop and Pause: one per viewport a run stops them at. */
export const CONTROLS_CHATS = ['Payment flow', 'Payment flow on the phone'] as const;

/** A chat another person shared with the signed-in account to read only (`#seedShared`): no reply, edit or turn verb. */
export const SHARED_VIEW_CHAT = 'Quarterly numbers, shared to read';
/** The person who shared it. */
export const SHARED_BY = { actor: ActorId.parse('act_mock_nora'), name: 'Nora' } as const;

/**
 * What an fs/bash command does in the mock, as a stand-in shell: `sleep N` takes N seconds, `echo` and `ls` print
 * their words and `seq` its numbers (simple `for` loops spelled out), so a command's card and drawer show what it
 * printed, a slow one runs long showing its latest line, and anything but a few safe commands asks first.
 */
function bashStandIn(args: Json): { took: number; lines: string[]; stdout: string; asks: boolean } {
  const commands = simpleCommands(commandOf(args));
  let took = 0;
  const lines: string[] = [];
  for (const part of commands) {
    const [verb = '', ...words] = part.split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ''));
    if (verb === 'sleep') { took += Number(words[0] ?? 0) * 1_000; }
    if (verb === 'echo') { lines.push(words.join(' ')); }
    if (verb === 'ls') { lines.push(...words.filter((w) => !w.startsWith('-'))); }
    if (verb === 'seq') {
      const [from, to] = words.length === 1 ? [1, Number(words[0])] : [Number(words[0]), Number(words[1])];
      lines.push(...Array.from({ length: Math.max(0, Math.min(10_000, to - from + 1)) }, (_, i) => String(from + i)));
    }
  }
  const asks = commands.some((part) => !SAFE_COMMANDS.has(part.split(/\s+/)[0] ?? ''));
  return { took, lines, stdout: lines.map((line) => `${line}\n`).join(''), asks };
}

const REPLY = [
  'I read **docs/harness.md**. In short:\n\n',
  '- The **hub** owns every LLM call and keeps the record of runs, turns and costs.\n',
  '- **Systems** connect over a WebSocket and add fns, types and resources.\n',
  '- The chat shows each run live, with its status, progress and cost.\n\n',
  'Here is how a system declares a fn:\n\n```ts\nexport const read = fn({\n  description: \'Read a file\',\n  args: g.obj({ path: g.text() }),\n  returns: g.text(),\n});\n```\n\n',
  'Want me to open the fs system next?',
];

/** One fn call of a mock agent turn: a write waits for approval. */
interface ScriptCall {
  readonly fn: QualifiedName;
  readonly args: Json;
  readonly approval: boolean;
}

/** A mock agent turn: its calls one after another, then its answer streams. */
interface Script {
  readonly calls: readonly [ScriptCall, ...ScriptCall[]];
}

/** What the mock agent does for a message: asked for fs/bash, two reads then the shell (approved first); else one read or write. */
function scriptFor(text: string): Script {
  if (text.toLowerCase().includes('fs/bash')) {
    return {
      calls: [
        { fn: 'fs/read_file', args: { path: 'package.json' }, approval: false },
        { fn: 'fs/read_file', args: { path: 'tsconfig.json' }, approval: false },
        { fn: 'fs/bash', args: { command: 'echo approved-once' }, approval: true },
      ],
    };
  }
  const write = /write|save|change/i.test(text);
  return { calls: [{ fn: write ? 'fs/write_file' : 'fs/read_file', args: { path: write ? 'notes/summary.md' : 'docs/harness.md' }, approval: write }] };
}

/** A run of a story's turn: its fn, args and result, or a wait for approval with what it would change. */
export interface MockStoryRun {
  readonly fn: string;
  readonly args: Json;
  readonly result?: Json;
  readonly status?: Run['status'];
  readonly cost?: number;
  readonly ms?: number;
  readonly caller?: string;
  readonly preview?: Approval['preview'];
  readonly children?: readonly MockStoryRun[];
}

/** A model call behind a story's turn. */
export interface MockStoryCall {
  readonly provider: string;
  readonly model: string;
  readonly cost: number;
  readonly input: number;
  readonly output: number;
  readonly ms: number;
  readonly firstToken: number;
  readonly reply?: string;
  readonly messages?: LlmInteraction['request']['messages'];
}

/** A chat told as a story: its turns oldest first, each `ago` before now. */
export interface MockStory {
  readonly title: string;
  readonly ago: number;
  readonly turns: readonly {
    readonly ask: string;
    readonly answer?: string;
    readonly ago: number;
    readonly runs?: readonly MockStoryRun[];
    readonly calls?: readonly MockStoryCall[];
    readonly parts?: readonly MessagePart[];
  }[];
}

/** The mock chat's state and its handlers' logic. */
/** The mock chat the Detail levels are shown on. */
export const DETAIL_CHAT = 'Rename the route helpers';
/** The chat with a file the agent read (`fs/read`), drawn as highlighted code (`#seedRead`). */
export const READ_CHAT = 'Read the route table';

export class MockChat {
  readonly #owner: () => ActorId;
  #emit: EmitSession = () => undefined;
  readonly sessions = new Map<SessionId, Session>();
  /** Chat suggestions after each answer (the admin's setting, off as on a new hub). */
  chatSuggestions: ChatSuggestionsSetting = CHAT_SUGGESTIONS_DEFAULT;
  readonly messages = new Map<SessionId, ChatMessage[]>();
  readonly runs = new Map<RunId, Run>();
  readonly calls = new Map<string, LlmInteraction>();
  readonly approvals = new Map<ApprovalId, { approval: Approval; resume: () => void }>();
  /** Handler questions runs wait on, with what answering does. */
  readonly handlers = new Map<HandlerCallId, { call: HandlerCall; answer: (yes: boolean) => void }>();
  /** The limit a session's last turn stopped at (`mockLimits.ts`), which its controls offer to change and carry on. */
  readonly lastLimits = new Map<SessionId, LimitHit>();
  /** The turns of chats told as stories (`seedStory`), whose run trees show their own calls as told (no made-up retries). */
  readonly #storyTurns = new Set<TurnId>();
  readonly #now: () => number;

  constructor(owner: () => ActorId, now: () => number = Date.now) {
    this.#owner = owner;
    this.#now = now;
    this.#seed();
  }

  /** Where events go, once the server exists. */
  attach(emit: EmitSession): void {
    this.#emit = emit;
  }

  capabilities(): ChatCapabilities {
    // `satisfies` the schema's input, so a field the schema gains breaks this at compile time, not at the first call
    const capabilities = {
      voiceInput: false, voiceOutput: false, uploads: true, meaning: false, display: {},
      // the first-party fns whose runs are never grouped (`FnDecl.ungrouped`)
      ungrouped: ['hub/notify_me', 'hub/chat_send', 'hub/plan', 'hub/plan_expand', 'hub/plan_research', 'fs/send_file', 'widgets/make_widget', 'widgets/save_widget'],
      mentions: [{ provider: 'fs/files', title: 'Files', of: 'fs/Entry' }],
      methods: [{ type: 'fs/Entry', method: 'reveal', fn: 'fs/Entry.reveal', description: 'Show it in the file manager', args: { name: 'obj', props: { self: { type: { name: 'fs/Entry' } } } } }],
      commands: [
        { name: 'tree', context: 'fs/tree', args: [{ name: 'root', hint: 'The folder to start from', required: false }], description: 'Show the project’s file tree' },
        { name: 'docs', context: 'fs/docs', args: [], description: 'Add the design docs to this chat' },
      ],
      agents: [{ fn: 'hub/chat', description: 'The chat agent.' }, { fn: 'fs/explore', description: 'Explores the project and answers questions about it.' }],
      invocations: [
        { fn: 'fs/read_file', description: 'Read a file', args: { name: 'obj', props: { path: { type: { name: 'text', options: { minLength: 1 } }, docs: 'Relative to the project root.' } } } },
        {
          fn: 'fs/edit', description: 'Replace text in a file',
          args: { name: 'obj', props: { path: { type: { name: 'text', options: { minLength: 1 } } }, find: { type: { name: 'text' } }, replace: { type: { name: 'text' } }, all: { type: { name: 'optional', generic: { T: { name: 'bool' } } } } } },
        },
        // the shell (a stand-in here: `bashStandIn`), and a whole-file write whose text is the hub's LongText
        { fn: BASH, description: 'Run a bash command', args: { name: 'obj', props: { command: { type: { name: 'text', options: { minLength: 1 } } } } } },
        { fn: WRITE, description: 'Write a whole file', args: { name: 'obj', props: { path: { type: { name: 'text', options: { minLength: 1 } } }, text: { type: { name: 'hub/LongText' } } } } },
        // "Save to files" on attachments (only with the files chat seeded, so other features' pickers stay as they were)
        ...(this.#files ? [{ fn: 'fs/save_resource' as const, description: 'Save a resource as a file', args: { name: 'obj', props: { uri: { type: { name: 'text', options: { minLength: 1 } } }, path: { type: { name: 'text', options: { minLength: 1 } } } } } }] : []),
      ],
      // fs's client build draws the install card, and the widgets system's draws every chart, when they have been built
      clients: [
        ...(existsSync(FS_CLIENT) ? [{ system: 'fs', url: `/api${MOCK_CLIENTS}fs/index.js`, hash: 'mock-fs' }] : []),
        ...(existsSync(WIDGETS_CLIENT) ? [{ system: 'widgets', url: `/api${MOCK_CLIENTS}widgets/index.js`, hash: 'mock-widgets' }] : []),
      ],
      // fs runs on two machines, so a chat's settings list them under its switch (their on follows the open chat)
      systems: [
        { name: 'fs', status: 'connected', enabled: true, instances: this.fsInstances() },
        { name: 'ollama', status: 'connected', enabled: true }, { name: 'notes', status: 'disconnected', enabled: true },
        // the widgets system is live where its client is built (a result's Save as widget shows then)
        ...(existsSync(WIDGETS_CLIENT) ? [{ name: 'widgets', status: 'connected' as const, enabled: true }] : []),
      ],
      models: [{ id: 'meta-llama/llama-3.3-8b-instruct:free', provider: 'openrouter', name: 'Llama 3.3 8B (free)', contextWindow: 131_072, pricing: { input: 0, output: 0 }, capabilities: ['chat', 'tools'] }],
    } satisfies z.input<typeof ChatCapabilities>;
    return ChatCapabilities.parse(capabilities);
  }

  /** The chat whose settings are open last (the capabilities' instances say whether it uses each). */
  #lastSession: SessionId | undefined;

  /** fs's two machines: the desk's project folder, and a sandbox an admin described. */
  fsInstances(): z.input<typeof ChatInstance>[] {
    const chosen = this.#lastSession === undefined ? undefined : this.sessions.get(this.#lastSession)?.instances?.[SystemName.parse('fs')];
    const on = (name: string): boolean => chosen === undefined || chosen.includes(InstanceName.parse(name));
    return [
      { name: 'main', description: 'On desk-pc, roots: "project" /home/sam/project (writable), "notes" /home/sam/notes (read-only).', machine: 'desk-pc', roots: [{ name: 'project', path: '/home/sam/project', writable: true }, { name: 'notes', path: '/home/sam/notes', writable: false }], connected: true, on: on('main') },
      { name: 'sandbox', description: 'A throwaway folder for trying new systems: nothing here matters.', machine: 'desk-pc', roots: [{ name: 'test', path: '/srv/fnloom-sandbox/test', writable: true }], connected: true, on: on('sandbox') },
    ];
  }

  list(search: string | undefined, archived: boolean): SessionSummary[] {
    const q = search?.toLowerCase() ?? '';
    // a subagent's chat is never listed (its card in the chat that started it opens it)
    return [...this.sessions.values()].filter((s) => s.subagentOf === undefined && s.archived === archived && (q === '' || s.title.toLowerCase().includes(q))).sort((a, b) => b.updatedAt - a.updatedAt).map(summary);
  }

  session(id: SessionId): Session {
    this.#lastSession = id;
    const found = this.sessions.get(id);
    if (found === undefined) { throw new Error(`no session ${id}`); }
    return found;
  }

  create(title?: string): Session {
    const now = this.#now();
    const made = fixture(Session, {
      id: mintId('session'), title: title ?? 'New chat', owner: this.#owner(), agent: 'hub/chat',
      participants: [{ actor: this.#owner(), role: 'owner', notify: 'all', joinedAt: now }, { actor: AGENT, role: 'agent', notify: 'none', joinedAt: now }],
      systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: now, updatedAt: now, archived: false,
    });
    this.sessions.set(made.id, made);
    this.messages.set(made.id, []);
    return made;
  }

  update(id: SessionId, change: Partial<Pick<Session, 'title' | 'archived' | 'systems' | 'agent'>> & {
    notify?: Session['participants'][number]['notify'];
    /** The model, chat mode, contextor and fn mode here; `null` goes back to the agent's. */
    model?: Session['model'] | null;
    mode?: Session['mode'] | null;
    contextor?: Session['contextor'] | null;
    fnMode?: Session['fnMode'] | null;
    /** The chat list's folder; `null` takes it out. */
    folder?: string | null;
    /** Which instances of a fleet the chat uses; a system's `null` clears its choice. */
    instances?: SessionInstancesPatch;
    /** The chat's own instructions and reasoning controls; `null` takes them away. Citations on or off. */
    instructions?: string | null;
    reasoning?: Session['reasoning'] | null;
    citations?: boolean;
  }, explicit = false): Session {
    const current = this.session(id);
    const { notify, model, mode, contextor, fnMode, folder, instances, instructions, reasoning, ...rest } = change;
    const { model: _model, mode: _mode, contextor: _contextor, fnMode: _fnMode, folder: _folder, instances: _instances, instructions: _instructions, reasoning: _reasoning, ...kept } = current;
    const nextInstructions = instructions === undefined ? current.instructions : instructions ?? undefined;
    const nextReasoning = reasoning === undefined ? current.reasoning : reasoning ?? undefined;
    const nextInstances = instances === undefined ? current.instances : patchInstances(current.instances, instances);
    const nextFolder = folder === undefined ? current.folder : folder ?? undefined;
    const nextModel = model === undefined ? current.model : model ?? undefined;
    const nextMode = mode === undefined ? current.mode : mode ?? undefined;
    const nextContextor = contextor === undefined ? current.contextor : contextor ?? undefined;
    const nextFnMode = fnMode === undefined ? current.fnMode : fnMode ?? undefined;
    const next: Session = {
      ...kept, ...rest, updatedAt: this.#now(),
      ...(nextModel === undefined ? {} : { model: nextModel }), ...(nextMode === undefined ? {} : { mode: nextMode }), ...(nextContextor === undefined ? {} : { contextor: nextContextor }),
      ...(nextFnMode === undefined ? {} : { fnMode: nextFnMode }), ...(nextFolder === undefined ? {} : { folder: nextFolder }),
      ...(nextInstances === undefined ? {} : { instances: nextInstances }),
      ...(nextInstructions === undefined ? {} : { instructions: nextInstructions }), ...(nextReasoning === undefined ? {} : { reasoning: nextReasoning }),
      participants: notify === undefined ? current.participants : current.participants.map((p) => (p.actor === this.#owner() ? { ...p, notify } : p)),
    };
    this.sessions.set(id, next);
    this.#emit(id, { type: 'session', session: summary(next) });
    // the person's own change to what the model gets leaves its line, as the hub's does
    const changes = explicit ? describeChanges(current, next) : [];
    if (changes.length > 0) { this.#add(id, { turn: mintId('turn'), author: this.#owner(), role: 'note', status: 'done', parts: [{ type: 'settings-change', by: this.#owner(), changes }] }); }
    return next;
  }

  /**
   * "Branch from here", as the hub does it: a new chat of the person's with the chat's messages up to a message (through
   * its turn, or before it), copied with new ids and turns; the run cards stay the chat's own.
   */
  branch(id: SessionId, at: MessageId, keep: 'through' | 'before' = 'through'): Session {
    const from = this.session(id);
    const all = this.messages.get(id) ?? [];
    const message = all.find((m) => m.id === at);
    if (message === undefined) { throw new Error(`no message ${at} in ${id}`); }
    const turns = [...new Set(all.map((m) => m.turn))];
    const last = turns.indexOf(message.turn) + (keep === 'through' ? 1 : 0);
    const kept = new Set(turns.slice(0, last));
    const made = this.create(`${from.title.replace(/ \(branch\)$/, '')} (branch)`);
    const branch: Session = { ...made, agent: from.agent, branchOf: id, branchAt: at };
    this.sessions.set(branch.id, branch);
    const turnIds = new Map<TurnId, TurnId>();
    const ids = new Map<MessageId, MessageId>();
    const copied = all.filter((m) => kept.has(m.turn)).map((m): ChatMessage => {
      const turn = turnIds.get(m.turn) ?? mintId('turn');
      turnIds.set(m.turn, turn);
      const copy = mintId('message');
      ids.set(m.id, copy);
      const { replyTo, ...rest } = m;
      const reply = replyTo === undefined ? undefined : ids.get(replyTo);
      return { ...rest, id: copy, session: branch.id, turn, ...(reply === undefined ? {} : { replyTo: reply }) };
    });
    this.messages.set(branch.id, copied);
    return branch;
  }

  /** Delete a session for good, with its messages and runs; its work still going is cancelled first. */
  remove(id: SessionId): { deleted: boolean } {
    if (!this.sessions.has(id)) { return { deleted: false }; }
    this.control(id, 'cancel');
    this.sessions.delete(id);
    this.messages.delete(id);
    for (const [run, found] of this.runs) { if (found.session === id) { this.runs.delete(run); } }
    return { deleted: true };
  }

  /** Messages newest first, paged backwards by index. */
  page(id: SessionId, cursor: string | undefined, limit: number): { items: ChatMessage[]; cursor?: string } {
    const all = [...(this.messages.get(id) ?? [])].reverse();
    const start = cursor === undefined ? 0 : Number(cursor);
    const end = start + limit;
    return { items: all.slice(start, end), ...(end < all.length ? { cursor: String(end) } : {}) };
  }

  limits(session: SessionId): ResolvedLimits {
    return fixture(ResolvedLimits, {
      priority: 'interactive', priorityFrom: { default: 'hub' }, turn: { cost: 0.5, time: 600_000 }, turnFrom: { time: 'env', cost: 'budget' }, limitedBy: 'bgt_session',
      budgets: [{ rule: 'bgt_session', scope: { scope: 'session', session }, remaining: 1.2 }, { rule: 'bgt_hub', scope: { scope: 'hub' }, remaining: 48 }],
    });
  }

  send(id: SessionId, parts: readonly OutgoingPart[], replyTo: ChatMessage['replyTo'], waitFor?: readonly RunId[]): { turn: TurnId; message: ChatMessage } {
    const turn = mintId('turn');
    const text = parts.map((p) => (p.type === 'text' ? p.text : '')).join(' ');
    // "Wait for these": held while any of the chat's runs it names still goes
    const going = (waitFor ?? []).filter((run) => { const found = this.runs.get(run); return found?.session === id && !isSettled(found.status); });
    const message = this.#add(id, {
      turn, author: this.#owner(), role: 'user', status: 'done',
      parts: [...parts.map((p): MessagePart => (p.type === 'mention' ? { ...p, text: `the file ${p.label}` } : p)), ...extras()],
      ...(replyTo === undefined ? {} : { replyTo }),
      ...(going.length === 0 ? {} : { hold: { runs: going, state: 'waiting' as const } }),
    });
    if (going.length > 0) {
      this.#held.set(message.id, { session: id, text });
      return { turn, message };
    }
    // "in the background": a long plan that goes on in the background, so the Background strip has something in it
    if (/in the background/i.test(text)) {
      this.#longInBackground(id, turn);
      return { turn, message };
    }
    const retried = /bad args/i.test(text);
    this.#suggest(id, [], turn);
    if (/think step by step/i.test(text)) {
      setTimeout(() => { this.#thinking(id, turn); }, 250);
      return { turn, message };
    }
    setTimeout(() => { this.#answer(id, turn, scriptFor(text), retried); }, 250);
    return { turn, message };
  }

  /**
   * A turn that thinks between its calls, slowly, so a test can watch the answer's shape while it streams: reasoning,
   * a read, reasoning, a second read (one that fails), reasoning, then the words. `THINK_STEP` ms between steps.
   */
  #thinking(id: SessionId, turn: TurnId): void {
    const agentRun = mintId('run');
    this.#setStatus(id, 'running');
    const call = this.#call(id, turn, agentRun);
    const answer = this.#add(id, { turn, author: AGENT, role: 'assistant', status: 'streaming', parts: [], runs: [] });
    const reason = (text: string): void => {
      this.#emit(id, { type: 'reasoning', message: answer.id, text });
      this.#patchMessage(id, answer.id, (m) => {
        const last = m.parts.at(-1);
        return { ...m, parts: last?.type === 'reasoning' ? [...m.parts.slice(0, -1), { type: 'reasoning', text: last.text + text }] : [...m.parts, { type: 'reasoning', text }] };
      });
    };
    const start = (fn: QualifiedName, path: string, fails: boolean): void => {
      const run = this.#run(id, turn, fn, { path }, AGENT, agentRun, 'running');
      this.#patchMessage(id, answer.id, (m) => ({ ...m, runs: [...m.runs, run.id] }));
      const shown = this.messages.get(id)?.find((m) => m.id === answer.id);
      if (shown !== undefined) { this.#emit(id, { type: 'message', message: shown }); }
      setTimeout(() => {
        if (fails) {
          const current = this.runs.get(run.id);
          if (current !== undefined) { this.runs.set(run.id, { ...current, status: 'failed', endedAt: this.#now(), outcome: { status: 'failed', error: { class: 'fatal', message: 'No such file.' } } }); }
          this.#update(id, run.id, { type: 'status', status: 'failed' });
        } else {
          this.#settle(id, run.id, 'done');
        }
      }, THINK_STEP);
    };
    const steps: Array<() => void> = [
      () => { reason('First I should look at the plan. '); },
      () => { reason('It names the chat view files.'); },
      () => { start(QualifiedName.parse('fs/read_file'), 'docs/plan.md', false); },
      () => { reason('The plan reads well. '); },
      () => { reason('Now the component.'); },
      () => { start(QualifiedName.parse('fs/read_file'), 'src/Missing.vue', true); },
      () => { reason('That file is gone; I have enough.'); },
      () => {
        this.#emit(id, { type: 'token', message: answer.id, text: 'The plan covers the chat view.' });
        this.#patchMessage(id, answer.id, (m) => ({ ...m, parts: [...m.parts, { type: 'text', text: 'The plan covers the chat view.' }] }));
      },
      () => { this.#finish(id, answer.id, call); },
    ];
    steps.forEach((step, i) => { setTimeout(step, (i + 1) * THINK_STEP); });
  }

  /**
   * Run a fn by hand: the chat runs while it does (unless it is moved to the background). fs/bash asks first through
   * its confirm handler for a command the stand-in shell doesn't count safe, and waits on the answer.
   */
  invoke(id: SessionId, fn: QualifiedName, args: Json): { turn: TurnId; run: RunId } {
    const turn = mintId('turn');
    const run = this.#run(id, turn, fn, args, this.#owner());
    const message = this.#add(id, { turn, author: this.#owner(), role: 'user', status: 'done', parts: [{ type: 'invocation', run: run.id, fn }], runs: [run.id] });
    this.#setStatus(id, 'running');
    const idle = (): void => {
      // a whole-file write attaches its diff to the message that ran it, as fs does
      if (fn === WRITE && this.runs.get(run.id)?.status === 'done') { this.#attachDiff(id, turn, message.id, args); }
      this.#idleWhenDone(id);
    };
    if (fn === BASH && bashStandIn(args).asks) {
      this.#update(id, run.id, { type: 'status', status: 'waiting' });
      const call = fixture(HandlerCall, {
        id: mintId('handlerCall'), run: run.id, handler: 'confirm', args: { command: commandOf(args), reason: 'Your shell setting asks before running it.' },
        decl: { description: 'Run this command? Your shell setting asks first.', args: { name: 'obj', props: { command: { type: { name: 'text' } }, reason: { type: { name: 'text' } } } }, returns: { name: 'bool' } },
        answerer: { user: this.#owner() }, status: 'pending', createdAt: this.#now(),
      });
      this.handlers.set(call.id, { call, answer: (yes) => { if (yes) { this.#progress(id, run.id, idle); } else { this.#settle(id, run.id, 'cancelled'); idle(); } } });
      this.#emit(id, { type: 'handler', call });
    } else {
      this.#progress(id, run.id, idle);
    }
    this.#emit(id, { type: 'controls', controls: this.controls(id) });
    return { turn, run: run.id };
  }

  /** Answer a handler a run asked the person (fs/bash's confirm: yes runs the command, no cancels it). */
  answer(id: HandlerCallId, value: Json): void {
    const asked = this.handlers.get(id);
    if (asked === undefined) { throw new Error(`no handler call ${id}`); }
    this.handlers.delete(id);
    const session = this.runs.get(asked.call.run)?.session;
    if (session !== undefined) { this.#emit(session, { type: 'handler', call: { ...asked.call, status: 'answered', result: value } }); }
    asked.answer(value === true);
  }

  /** What waits on the person in a session: its runs' pending approvals and the handler questions they ask. */
  waiting(session: SessionId): { approvals: Approval[]; handlers: HandlerCall[] } {
    const mine = (run: RunId): boolean => this.runs.get(run)?.session === session;
    return {
      approvals: [...this.approvals.values()].map((w) => w.approval).filter((a) => mine(a.run)),
      handlers: [...this.handlers.values()].map((h) => h.call).filter((h) => mine(h.run)),
    };
  }

  /** What the session's controls can do now: cancel (or undo the last turn when nothing runs), each active run listed. */
  controls(session: SessionId): SessionControls {
    const active = this.#active(session);
    const limit = active.length === 0 ? this.lastLimits.get(session) : undefined;
    return {
      pause: false, cancel: active.length > 0, uncancellable: [], undoLastTurn: active.length === 0,
      ...(limit === undefined ? {} : { lastLimit: limit, continueLastTurn: true }),
      runs: active.map((run) => ({ run: run.id, fn: run.fn, status: run.status, pause: false, resume: false, cancel: true })),
    };
  }

  /** Cancel the session's work (every active run, or only `runs`); the mock's runs can't pause. */
  control(session: SessionId, action: SessionControlAction, runs?: readonly RunId[]): SessionControls {
    if (action === 'cancel') {
      for (const run of this.#active(session, true)) {
        if (runs !== undefined && !runs.includes(run.id)) { continue; }
        for (const [key, asked] of this.handlers) { if (asked.call.run === run.id) { this.handlers.delete(key); } }
        this.#settle(session, run.id, 'cancelled');
      }
      this.#idleWhenDone(session);
    }
    return this.controls(session);
  }

  /** The runs still going under a run, down its tree. */
  #under(id: RunId): Run[] {
    const found: Run[] = [];
    let level = [id];
    while (level.length > 0) {
      const children = [...this.runs.values()].filter((run) => run.parent !== undefined && level.includes(run.parent) && run.id !== run.parent);
      found.push(...children.filter((run) => !isSettled(run.status)));
      level = children.map((run) => run.id);
    }
    return found;
  }

  /** What the person may do to one run (the mock's account owns every run): Stop while it goes, Pause when its fn can. */
  runControls(id: RunId): RunControls {
    const found = this.run(id);
    const settled = isSettled(found.status);
    const under = settled ? [] : this.#under(id);
    return {
      run: id, status: found.status, may: true, cancel: !settled && found.allowed.cancel,
      pause: found.allowed.pause && (found.status === 'running' || found.status === 'queued' || found.status === 'waiting'), resume: found.status === 'paused',
      children: { runs: under.length, subagents: under.filter((run) => run.fn === 'hub/subagent').length },
      ...(settled ? { reason: 'It has already finished.' } : {}), ...(found.stopped === undefined ? {} : { stopped: found.stopped }),
    };
  }

  /** Stop (with everything under it), pause or resume one run from its own controls, marking who did it. */
  controlRun(id: RunId, action: SessionControlAction): RunControlAnswer {
    const found = this.run(id);
    const session = found.session;
    const mark = { by: this.#owner(), at: this.#now(), action: action === 'pause' ? 'pause' as const : 'cancel' as const };
    let stoppedChildren = 0;
    if (session !== undefined && !isSettled(found.status)) {
      if (action === 'cancel') {
        const under = this.#under(id);
        this.#settle(session, id, 'cancelled');
        for (const child of under) { this.#settle(session, child.id, 'cancelled'); }
        stoppedChildren = under.length;
        this.runs.set(id, { ...this.run(id), stopped: mark });
      } else if (action === 'pause' && found.allowed.pause && found.status !== 'paused') {
        this.#update(session, id, { type: 'status', status: 'paused' });
        this.runs.set(id, { ...this.run(id), stopped: mark });
      } else if (action === 'resume' && found.status === 'paused') {
        const { stopped: _stopped, ...rest } = this.run(id);
        this.runs.set(id, rest);
        this.#update(session, id, { type: 'status', status: 'running' });
      }
      this.#idleWhenDone(session);
    }
    return { accepted: true, stoppedChildren, controls: this.runControls(id) };
  }

  /** Messages held for background runs, by message: their chat and text, answered when sent on. */
  readonly #held = new Map<ChatMessage['id'], { readonly session: SessionId; readonly text: string }>();

  /** A held message: `now` answers it at once, `cancel` calls it off. */
  hold(session: SessionId, turn: TurnId, action: 'now' | 'cancel'): { released: boolean } {
    const message = (this.messages.get(session) ?? []).find((m) => m.turn === turn && m.hold?.state === 'waiting');
    const held = message === undefined ? undefined : this.#held.get(message.id);
    if (message?.hold === undefined || held === undefined) { return { released: false }; }
    this.#held.delete(message.id);
    const next: ChatMessage = { ...message, hold: { ...message.hold, state: action === 'now' ? 'sent' : 'cancelled', at: this.#now() } };
    this.#patchMessage(session, message.id, () => next);
    this.#emit(session, { type: 'message', message: next });
    if (action === 'now') { setTimeout(() => { this.#answer(session, turn, scriptFor(held.text)); }, 250); }
    return { released: true };
  }

  /** A plan that runs on in the background (never ending here), with an answer saying so. */
  #longInBackground(id: SessionId, turn: TurnId): void {
    const agentRun = mintId('run');
    const run = this.#run(id, turn, QualifiedName.parse('hub/plan'), { description: 'Move the office to the new building' }, AGENT, agentRun, 'running');
    this.runs.set(run.id, { ...this.run(run.id), startedAt: this.#now() });
    this.#update(id, run.id, { type: 'status', status: 'running' });
    this.#update(id, run.id, { type: 'background' });
    const answer = this.#add(id, {
      turn, author: AGENT, role: 'assistant', status: 'done', runs: [run.id],
      parts: [{ type: 'call', run: run.id, fn: QualifiedName.parse('hub/plan') }, { type: 'text', text: 'The plan is being written in the background; I\'ll tell you when it\'s ready.' }],
    });
    this.#emit(id, { type: 'message', message: answer });
    this.#idleWhenDone(id);
  }

  /** Move a run to the background: it leaves the turn, so the chat is idle once nothing else runs. */
  background(run: RunId): { accepted: boolean } {
    const found = this.runs.get(run);
    const session = found?.session;
    if (found === undefined || session === undefined || isSettled(found.status)) { return { accepted: false }; }
    this.#update(session, run, { type: 'background' });
    this.#idleWhenDone(session);
    return { accepted: true };
  }

  /** A session's runs still going: those of its turns, and with `background` those moved aside too. */
  #active(session: SessionId, background = false): Run[] {
    return [...this.runs.values()].filter((run) => run.session === session && !isSettled(run.status) && run.status !== 'awaiting-approval' && (background || !run.background));
  }

  /** The chat goes idle once none of its turns' runs is still going. */
  #idleWhenDone(session: SessionId): void {
    if (this.#active(session).length === 0 && this.sessions.get(session)?.status === 'running') { this.#setStatus(session, 'idle'); }
    this.#emit(session, { type: 'controls', controls: this.controls(session) });
  }

  /** The pending approvals of some runs, with their previews (the inbox's cards). */
  approvalsOf(runs: readonly RunId[]): Approval[] {
    const wanted = new Set<string>(runs);
    return [...this.approvals.values()].map((w) => w.approval).filter((a) => wanted.has(a.run)).map((a) => ({ ...a, args: this.runs.get(a.run)?.args }));
  }

  approve(id: ApprovalId, approve: boolean): Approval {
    const waiting = this.approvals.get(id);
    if (waiting === undefined) { throw new Error(`no approval ${id}`); }
    const decided = fixture(Approval, { ...waiting.approval, status: approve ? 'approved' : 'denied', decisions: [{ by: this.#owner(), approve, remember: 'once', at: this.#now() }] });
    this.approvals.delete(id);
    const session = this.runs.get(decided.run)?.session;
    if (session !== undefined) { this.#emit(session, { type: 'approval', approval: decided }); }
    if (approve) { waiting.resume(); } else if (session !== undefined) { this.#settle(session, decided.run, 'cancelled'); }
    return decided;
  }

  undo(turn: TurnId): { turn: TurnId; undone: { run: RunId; fn: QualifiedName; summary: string }[]; failed: []; notUndoable: [] } {
    const undone = [...this.runs.values()].filter((r) => r.turn === turn && r.status === 'done');
    for (const run of undone) { this.runs.set(run.id, { ...run, status: 'undone' }); }
    const session = undone[0]?.session ?? [...this.messages.entries()].find(([, ms]) => ms.some((m) => m.turn === turn))?.[0];
    if (session !== undefined) {
      for (const run of undone) { this.#emit(session, { type: 'run', run: run.id, fn: run.fn, update: { type: 'status', status: 'undone' } }); }
      this.#add(session, { turn, author: 'act_hub', role: 'note', status: 'done', parts: [{ type: 'text', text: undone.length === 0 ? 'Undid this turn. Nothing needed putting back.' : `Undid this turn: ${undone.map((r) => r.fn).join(', ')}.` }] });
    }
    return { turn, undone: undone.map((r) => ({ run: r.id, fn: r.fn, summary: `Put back ${String(Reflect.get(Object(r.args), 'path') ?? '')}` })), failed: [], notUndoable: [] };
  }

  run(id: RunId): Run {
    const found = this.runs.get(id);
    if (found === undefined) { throw new Error(`no run ${id}`); }
    return found;
  }

  tree(turn: TurnId): TreeNode {
    const runs = [...this.runs.values()].filter((r) => r.turn === turn);
    const found = [...this.calls.values()].filter((c) => c.turn === turn).map((c) => ({ id: c.id, model: c.model, cost: c.cost, status: c.status, iteration: c.iteration }));
    // the first step's call was tried three times (a rate limit waited out, a dropped stream), and a later one was
    // stopped by a newer message: as the hub folds tries into their step and says why each failed (a story's turn
    // shows its calls as told)
    const [first, ...others] = found;
    const calls: TreeNode['llmCalls'] = first === undefined || this.#storyTurns.has(turn) ? found : [
      {
        ...first, cost: first.cost + 0.0012,
        attempts: [
          { id: LlmInteractionId.parse('llm_try1'), model: first.model, cost: 0, status: 'failed', error: 'Number of request tokens has exceeded your per-minute rate limit', failure: { kind: 'rate-limit', status: 429, retryIn: 12_000 } },
          { id: LlmInteractionId.parse('llm_try2'), model: first.model, cost: 0.0012, status: 'failed', error: 'terminated', failure: { kind: 'connection', retryIn: 8_000 } },
        ],
      },
      ...others,
      { id: LlmInteractionId.parse('llm_stopped'), model: first.model, cost: 0, status: 'aborted', error: 'a newer message took over', failure: { kind: 'stopped', by: 'newer-message' } },
    ];
    const root = runs[0];
    // each fn run's own share of the agent's model calls: its args, and its result while carried
    const share = (r: Run): Partial<TreeNode['run']> => (r.totalCost > 0 ? {} : { toolCost: { cost: 0.0045, inputTokens: 4_900, cachedTokens: 0, outputTokens: 18, calls: 2, resultTokens: 2_450, method: 'scaled' } });
    // a run another run of the turn called sits under it
    const ids = new Set<string>(runs.map((r) => r.id));
    const top = runs.filter((r) => r.parent === undefined || !ids.has(r.parent));
    const node = (r: Run): TreeNode => ({
      run: { id: r.id, fn: r.fn, status: r.status, cost: r.cost, totalCost: r.totalCost, ...share(r), ...(r.startedAt === undefined ? {} : { startedAt: r.startedAt }), ...(r.endedAt === undefined ? {} : { endedAt: r.endedAt }) },
      llmCalls: [], children: runs.filter((child) => child.parent === r.id).map(node),
    });
    const agent: TreeNode = {
      // the agent's own cost is what its model calls cost, every try of them; with its callees', its total
      run: {
        id: root?.parent ?? RunId.parse('run_agent'), fn: 'hub/chat', status: runs.every((r) => r.status === 'done') ? 'done' : 'running',
        cost: calls.reduce((n, c) => n + c.cost, 0), totalCost: calls.reduce((n, c) => n + c.cost, 0) + top.reduce((n, r) => n + r.totalCost, 0),
      },
      llmCalls: calls, children: top.map(node),
    };
    return agent;
  }

  llmCall(id: string): LlmInteraction {
    const found = this.calls.get(id);
    if (found === undefined) { throw new Error(`no LLM call ${id}`); }
    return found;
  }

  /** Mentions of files. */
  mentions(query: string): { label: string; hint: string; icon: string; target: Json }[] {
    const files = ['docs/harness.md', 'docs/architecture.md', 'packages/web/src/main.ts', 'packages/hub/src/main.ts', 'README.md'];
    return files.filter((f) => f.toLowerCase().includes(query.toLowerCase())).map((f) => ({ label: f.split('/').at(-1) ?? f, hint: f, icon: 'file', target: { path: f } }));
  }

  /** A file's hover card, with the file as its value (an fs/Entry), so the card offers fs/Entry's methods on it. */
  hover(target: Json): { hover: { title: string; subtitle: string; fields: { label: string; value: string }[]; body: string; open: { resource: `${string}://${string}` }; value: Json } } {
    const path = typeof target === 'object' && target !== null && !Array.isArray(target) && typeof target['path'] === 'string' ? target['path'] : 'file';
    const name = path.split('/').at(-1) ?? path;
    return {
      hover: {
        title: name, subtitle: path, fields: [{ label: 'Size', value: '12.4 KB' }, { label: 'Changed', value: 'Today' }], body: '# Harness\nA web-based agent harness.', open: { resource: `file:///${path}` },
        value: { path, name, type: 'file', size: 12_700 },
      },
    };
  }

  #answer(id: SessionId, turn: TurnId, script: Script, retried = false): void {
    const agentRun = mintId('run');
    this.#setStatus(id, 'running');
    // the model's first call had the wrong args: refused before the fn ran, and fed back, so it tries again
    const [first] = script.calls;
    const refused = retried ? [this.#refused(id, turn, first.fn, agentRun)] : [];
    const run = this.#run(id, turn, first.fn, first.args, AGENT, agentRun, first.approval ? 'awaiting-approval' : 'queued');
    const call = this.#call(id, turn, agentRun);
    const answer = this.#add(id, { turn, author: AGENT, role: 'assistant', status: 'streaming', parts: [{ type: 'text', text: '' }], runs: [...refused.map((r) => r.id), run.id] });
    const stream = (): void => {
      let at = 0;
      const timer = setInterval(() => {
        const piece = REPLY[at++];
        if (piece === undefined) {
          clearInterval(timer);
          this.#finish(id, answer.id, call);
          return;
        }
        this.#emit(id, { type: 'token', message: answer.id, text: piece });
        this.#patchMessage(id, answer.id, (m) => {
          const last = m.parts.at(-1);
          return { ...m, parts: last?.type === 'text' ? [...m.parts.slice(0, -1), { type: 'text', text: last.text + piece }] : [...m.parts, { type: 'text', text: piece }] };
        });
      }, 180);
    };
    // each call runs once the one before it is done; a call that needs approval waits for it, then runs
    const perform = (current: Run, step: ScriptCall, index: number): void => {
      const then = (): void => {
        const following = script.calls[index + 1];
        if (following === undefined) { stream(); return; }
        const next = this.#run(id, turn, following.fn, following.args, AGENT, agentRun, following.approval ? 'awaiting-approval' : 'queued');
        this.#patchMessage(id, answer.id, (m) => ({ ...m, runs: [...m.runs, next.id] }));
        const shown = this.messages.get(id)?.find((m) => m.id === answer.id);
        if (shown !== undefined) { this.#emit(id, { type: 'message', message: shown }); }
        perform(next, following, index + 1);
      };
      if (step.approval) {
        const approval = fixture(Approval, { id: mintId('approval'), run: current.id, fn: current.fn, approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: this.#now() });
        this.approvals.set(approval.id, { approval, resume: () => { this.#progress(id, current.id, then); } });
        this.#emit(id, { type: 'approval', approval });
        return;
      }
      this.#progress(id, current.id, then);
    };
    perform(run, first, 0);
  }

  #progress(id: SessionId, run: RunId, then: () => void): void {
    this.#update(id, run, { type: 'status', status: 'running' });
    let fraction = 0;
    const current = this.runs.get(run);
    // a shell command takes as long as it sleeps, and its latest line is its progress
    const shell = current?.fn === BASH ? bashStandIn(current.args) : undefined;
    const step = Math.max(STEP, (shell?.took ?? 0) / 4);
    const timer = setInterval(() => {
      // a run cancelled meanwhile stays cancelled
      if (this.runs.get(run)?.status === 'cancelled') { clearInterval(timer); return; }
      fraction = Math.min(1, fraction + 0.25);
      const line = shell?.lines[Math.ceil(fraction * shell.lines.length) - 1];
      this.#update(id, run, { type: 'progress', progress: { fraction, message: shell !== undefined ? line ?? '' : fraction < 1 ? 'Reading…' : 'Read 12.4 KB' } });
      if (fraction >= 1) {
        clearInterval(timer);
        this.#update(id, run, { type: 'cost', cost: 0.0004, total: 0.0004 });
        this.#settle(id, run, 'done');
        then();
      }
    }, step);
  }

  #settle(id: SessionId, run: RunId, status: 'done' | 'cancelled'): void {
    const current = this.runs.get(run);
    if (current !== undefined) {
      const result = widgetRunOutput(current.fn, current.args) ?? recordsQueryRunOutput(current.fn, current.args)
        ?? (current.fn === BASH ? Json.parse({ exitCode: 0, stdout: bashStandIn(current.args).stdout, stderr: '' }) : current.fn === WRITE ? { created: true } : '# Harness\n\nA web-based agent harness…');
      this.runs.set(run, { ...current, status, endedAt: this.#now(), ...(status === 'done' ? { outcome: { status: 'done', result } } : {}) });
    }
    this.#update(id, run, { type: 'status', status });
  }

  #finish(id: SessionId, message: ChatMessage['id'], call: LlmInteraction): void {
    this.#patchMessage(id, message, (m) => ({ ...m, status: 'done' }));
    const done = this.messages.get(id)?.find((m) => m.id === message);
    if (done !== undefined) { this.#emit(id, { type: 'message', message: done }); }
    this.calls.set(call.id, { ...call, status: 'done', endedAt: this.#now(), response: { content: REPLY.join(''), finishReason: 'stop' }, usage: { input: 2_140, output: 312 }, cost: 0.0031 });
    this.#setStatus(id, 'idle');
    this.#emit(id, { type: 'controls', controls: { pause: false, cancel: false, uncancellable: [], undoLastTurn: true } });
    // chat suggestions after the answer, when on: one when the question asks for "one", else up to the count
    const setting = this.chatSuggestions;
    if (done === undefined || !setting.enabled || setting.count === 0) { return; }
    const asked = this.messages.get(id)?.find((m) => m.turn === done.turn && m.role === 'user')?.parts.map((p) => (p.type === 'text' ? p.text : '')).join(' ') ?? '';
    const texts = /\bone\b/i.test(asked) ? ['Yes, go ahead'] : ['Show me the rest of the README', 'Summarize it in three bullet points', 'What should I change first?'].slice(0, setting.count);
    setTimeout(() => { this.#suggest(id, texts, done.turn); }, 400);
  }

  /** Keep a chat's suggestions (none: clear them) and tell its browsers. */
  #suggest(id: SessionId, texts: readonly string[], turn: TurnId): void {
    const current = this.sessions.get(id);
    if (current === undefined) { return; }
    const { chatSuggestions: old, ...rest } = current;
    if (texts.length === 0 && old === undefined) { return; }
    this.sessions.set(id, texts.length === 0 ? rest : { ...rest, chatSuggestions: { texts: [...texts], turn, at: this.#now() } });
    this.#emit(id, { type: 'chat-suggestions', texts: [...texts], turn });
  }

  #update(id: SessionId, run: RunId, update: RunUpdate): void {
    const current = this.runs.get(run);
    if (current === undefined) { return; }
    const next: Run = update.type === 'status'
      ? { ...current, status: update.status, ...(update.status === 'running' && current.startedAt === undefined ? { startedAt: this.#now() } : {}) }
      : update.type === 'progress' ? { ...current, progress: update.progress }
        : update.type === 'cost' ? { ...current, cost: update.cost, totalCost: update.total }
          : update.type === 'background' ? { ...current, background: true }
            : update.type === 'result' ? { ...current, resultRevision: update.revision }
              : update.type === 'stream' ? current
                : update.type === 'text' ? { ...current, text: update.text } : { ...current, allowed: update.operations };
    this.runs.set(run, next);
    this.#emit(id, { type: 'run', run, fn: current.fn, update });
  }

  #setStatus(id: SessionId, status: Session['status']): void {
    const current = this.session(id);
    const next = { ...current, status, updatedAt: this.#now() };
    this.sessions.set(id, next);
    this.#emit(id, { type: 'session', session: summary(next) });
  }

  /** A run whose input the hub refused (the model wrote `file` where the fn takes `path`): settled at once, retried by the agent. */
  #refused(session: SessionId, turn: TurnId, fn: QualifiedName, parent: RunId): Run {
    const run = this.#run(session, turn, fn, { file: 'docs/harness.md' }, AGENT, parent);
    const settled: Run = {
      ...run, status: 'invalid-input', startedAt: this.#now(), endedAt: this.#now(),
      outcome: { status: 'invalid-input', invalid: { source: 'schema', problems: [{ path: 'path', message: 'Required' }, { path: 'file', message: 'Not a field of fs/read_file' }] } },
    };
    this.runs.set(run.id, settled);
    this.#emit(session, { type: 'run', run: run.id, fn, update: { type: 'status', status: 'invalid-input' } });
    return settled;
  }

  /** A run of `fn`: native, but the saved notes widget's runs are of the widget kind, which the widgets client draws. */
  #run(session: SessionId, turn: TurnId, fn: QualifiedName, args: Json, caller: string, parent?: RunId, status: Run['status'] = 'queued'): Run {
    const id = mintId('run');
    const run = fixture(Run, {
      id, fn, fnVersion: '1', kind: fn === NOTES_WIDGET ? WIDGET_KIND : 'native', system: splitName(fn).system, root: parent ?? id, ...(parent === undefined ? {} : { parent }), turn, session, key: id,
      actor: this.#owner(), caller, args, status, allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'interactive',
      background: false, attempt: 1, errors: [], stateChanges: [], createdAt: this.#now(),
    });
    this.runs.set(id, run);
    this.#emit(session, { type: 'run', run: id, fn, update: { type: 'status', status } });
    return run;
  }

  #call(session: SessionId, turn: TurnId, run: RunId): LlmInteraction {
    const chosen = this.sessions.get(session);
    const call = fixture(LlmInteraction, {
      // what the contextor chose for this prompt, in the session's own mode and contextor
      selection: selectionReport({ mode: chosen?.mode?.type ?? 'tools', contextor: chosen?.contextor?.type ?? 'graph' }),
      id: mintId('llmInteraction'), turn, run, session, iteration: 0, provider: 'openrouter', model: 'meta-llama/llama-3.3-8b-instruct:free',
      request: {
        messages: [
          { role: 'system', content: 'You are the chat agent of harness. Use the fns you are given; ask before changing files.' },
          { role: 'user', content: 'Read the docs and sum them up.\n<local-time>2026-11-07T09:30:00-05:00</local-time>\n<suggested-fns>fs/read_file, fs/tree</suggested-fns>' },
        ],
        tools: [{ name: 'fs_read_file', description: 'Read a file', parameters: { type: 'object' } }, { name: 'fs_tree', description: 'List files', parameters: { type: 'object' } }],
      },
      cost: 0, status: 'streaming', priority: 'interactive', queuedAt: this.#now(), startedAt: this.#now() + 80, firstTokenAt: this.#now() + 420,
    });
    this.calls.set(call.id, call);
    return call;
  }

  #add(id: SessionId, fields: Pick<ChatMessage, 'turn' | 'author' | 'role' | 'status' | 'parts'> & Partial<Pick<ChatMessage, 'runs' | 'replyTo' | 'createdAt' | 'cacheMiss' | 'received'>>): ChatMessage {
    const message = fixture(ChatMessage, { id: mintId('message'), session: id, runs: [], replyAll: false, answerers: [], createdAt: this.#now(), ...fields });
    this.messages.set(id, [...(this.messages.get(id) ?? []), message]);
    this.#emit(id, { type: 'message', message });
    return message;
  }

  /**
   * The diff of an fs/write (a new file: nothing before, its text after), as the hub posts what a `!` run attached:
   * a message by the system replying to the message that ran it, which the thread shows under that message.
   */
  #attachDiff(id: SessionId, turn: TurnId, replyTo: ChatMessage['id'], args: Json): void {
    const given = typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {};
    const path = typeof given['path'] === 'string' ? given['path'] : 'file';
    const text = typeof given['text'] === 'string' ? given['text'] : '';
    this.#add(id, {
      turn, author: FS_ACTOR, role: 'assistant', status: 'done', replyTo,
      parts: [{ type: 'attachment', attachment: 'fs/diff', title: `Wrote ${path}`, data: { path, before: '', after: text } }],
    });
  }

  #patchMessage(id: SessionId, message: ChatMessage['id'], change: (m: ChatMessage) => ChatMessage): void {
    this.messages.set(id, (this.messages.get(id) ?? []).map((m) => (m.id === message ? change(m) : m)));
  }

  /** Build 5: query results as the database system attaches them, and a write waiting for approval with its preview. */
  #seedQueries(now: number): void {
    const shop = this.create('Orders this month');
    this.sessions.set(shop.id, { ...shop, updatedAt: now - 60_000 });
    const turn = mintId('turn');
    this.#add(shop.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 300_000, parts: [{ type: 'text', text: 'Which cities ordered most this month, and what came in last?' }] });
    this.#add(shop.id, {
      turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 290_000,
      parts: [
        { type: 'text', text: 'Oslo leads with 128 orders, then Lima and Rome. The latest orders are below; 312 in all.' },
        { type: 'attachment', attachment: 'database/result', title: 'Orders by city', data: Json.parse(ORDERS_BY_CITY) },
        { type: 'attachment', attachment: 'database/result', title: 'Latest orders', data: Json.parse(LATEST_ORDERS) },
      ],
    });
    const write = fixture(Run, {
      id: WAITING_WRITE, fn: 'database/shop.refund_orders', fnVersion: '1', kind: 'database/query', system: 'database', root: WAITING_WRITE, turn, session: shop.id, key: WAITING_WRITE,
      actor: this.#owner(), caller: AGENT, args: { ids: [1037, 1033] }, status: 'awaiting-approval', allowed: { cancel: true, pause: false, background: false }, cost: 0, totalCost: 0,
      priority: 'interactive', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: now - 280_000,
    });
    this.runs.set(write.id, write);
    const approval = fixture(Approval, { id: 'apr_orders_write', run: write.id, fn: write.fn, approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: now - 280_000, preview: WRITE_PREVIEW });
    this.approvals.set(approval.id, { approval, resume: () => { this.#settle(shop.id, write.id, 'done'); } });
    // a rescan of the shop database found a change that breaks a saved query: proposed for an admin
    const rescan = fixture(Run, {
      ...write, id: PROPOSED_CHANGE, fn: 'database/apply_type_changes', kind: 'native', root: PROPOSED_CHANGE, key: PROPOSED_CHANGE, instance: 'shop', args: { scan: 'scan_7f1c' },
      createdAt: now - 3_600_000,
    });
    this.runs.set(rescan.id, rescan);
    const proposal = fixture(Approval, { id: 'apr_shop_rescan', run: rescan.id, fn: rescan.fn, approver: { by: 'hub' }, status: 'pending', decisions: [], createdAt: rescan.createdAt, preview: RESCAN_PREVIEW, proposed: true });
    this.approvals.set(proposal.id, { approval: proposal, resume: () => { this.#settle(shop.id, rescan.id, 'done'); } });
  }

  /**
   * Build 6: a system installed from the chat (the install card, done) and its update waiting for an admin (the
   * approval card with what the install binds).
   */
  #seedInstall(now: number): void {
    const chat = this.create('Install the dice system');
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 2 * DAY });
    const first = mintId('turn');
    this.#add(chat.id, { turn: first, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 600_000, parts: [{ type: 'text', text: 'Make a dice system and install it.' }] });
    const installed = this.#run(chat.id, first, 'fs/install_system', { path: 'systems/random' }, AGENT);
    this.runs.set(installed.id, { ...installed, status: 'done', startedAt: now - 590_000, endedAt: now - 560_000, outcome: { status: 'done', result: INSTALL_RESULT } });
    this.#add(chat.id, {
      turn: first, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 550_000, runs: [installed.id],
      parts: [{ type: 'text', text: 'random 0.1.0 is installed and connected. Its fn `random/roll` rolls dice.' }],
    });
    const second = mintId('turn');
    this.#add(chat.id, { turn: second, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 60_000, parts: [{ type: 'text', text: 'Add a coin flip and update it.' }] });
    const update = this.#run(chat.id, second, 'fs/install_system', { path: 'systems/random' }, AGENT, undefined, 'awaiting-approval');
    this.runs.set(update.id, { ...update, createdAt: now - 50_000 });
    const approval = fixture(Approval, { id: 'apr_random_update', run: update.id, fn: update.fn, approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: now - 50_000, preview: INSTALL_PREVIEW });
    this.approvals.set(approval.id, { approval, resume: () => { this.#settle(chat.id, update.id, 'done'); } });
    this.#add(chat.id, {
      turn: second, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 45_000, runs: [update.id],
      parts: [{ type: 'text', text: 'I added `flip` and built it again. The update waits for your approval.' }],
    });
  }

  /**
   * The widget pass: a saved widget run in a chat (bar chart and table, row actions), a plain result table that can be
   * made into one, the widget with chips, presets, a pager and a drill, and a proposal with its preview and Save.
   */
  #seedWidgets(now: number): void {
    const chat = this.create('Notes widget');
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 30_000 });
    const turn = mintId('turn');
    this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 200_000, parts: [{ type: 'text', text: 'Show my open notes, and the records table too.' }] });
    const widget = this.#run(chat.id, turn, NOTES_WIDGET, {}, AGENT);
    const table = this.#run(chat.id, turn, QualifiedName.parse('hub/records_table'), { type: NOTE_TYPE }, AGENT);
    this.runs.set(widget.id, { ...widget, status: 'done', startedAt: now - 190_000, endedAt: now - 189_000, outcome: { status: 'done', result: Json.parse(SAMPLE_WIDGET) } });
    this.runs.set(table.id, { ...table, status: 'done', startedAt: now - 188_000, endedAt: now - 187_500, outcome: { status: 'done', result: Json.parse(SAMPLE_TABLE) } });
    // the same widget with chips, presets, its first window of two and a drill, Status set to open
    const paged = this.#run(chat.id, turn, NOTES_WIDGET, { status: 'open' }, AGENT);
    this.runs.set(paged.id, { ...paged, status: 'done', startedAt: now - 187_000, endedAt: now - 186_500, outcome: { status: 'done', result: Json.parse(SAMPLE_PAGED_WIDGET) } });
    const proposal = this.#run(chat.id, turn, QualifiedName.parse('widgets/make_widget'), { source: 'hub/records_table', request: 'a chart of my notes', show: true }, AGENT);
    this.runs.set(proposal.id, { ...proposal, status: 'done', startedAt: now - 186_000, endedAt: now - 185_000, outcome: { status: 'done', result: Json.parse(SAMPLE_PROPOSAL) } });
    this.#add(chat.id, {
      turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 180_000, runs: [widget.id, table.id, paged.id, proposal.id],
      parts: [{ type: 'text', text: 'Here are your open notes as a widget, and the raw records below.' }],
    });
  }

  /**
   * A chat of given run results, newest last (a script's screenshot set: `npm run charts:shots` seeds one widget result
   * per chart family and style). Each run is `fn` with `args`, done with `result`.
   */
  /** Whether the files chat was seeded (`seedFiles`). */
  #files = false;

  /**
   * Phone and files (plan 1208 phase 6): a chat where the person attached a PDF (kept as a hub upload, so its chip
   * saves to files) and the agent sent back a file as a download (`fs/send_file`), with the run that sent it.
   */
  seedFiles(): void {
    this.#files = true;
    const now = Date.now();
    const chat = this.create('Send me the build log');
    const turn = mintId('turn');
    const pdf = ContentRef.parse({ hash: 'f'.repeat(64), size: 182_340, mime: 'application/pdf' });
    this.#add(chat.id, {
      turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 100_000,
      parts: [
        { type: 'text', text: 'Here is the release checklist. Send me the build log too.' },
        { type: 'file', ref: pdf, name: 'release-checklist.pdf', uri: ResourceUri.parse('hub://resources/uploads/2026-12-09/release-checklist.pdf') },
      ],
    });
    const run = this.#run(chat.id, turn, QualifiedName.parse('fs/send_file'), { path: 'logs/build.log' }, AGENT);
    const log = ContentRef.parse({ hash: 'e'.repeat(64), size: 48_213, mime: 'text/plain' });
    this.runs.set(run.id, { ...run, status: 'done', startedAt: now - 90_000, endedAt: now - 89_000, outcome: { status: 'done', result: { name: 'build.log', mime: 'text/plain', size: 48_213 } } });
    this.#add(chat.id, {
      turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 80_000, runs: [run.id],
      parts: [
        { type: 'call', run: run.id, fn: QualifiedName.parse('fs/send_file') },
        { type: 'text', text: 'The build log is below to download. I sent it without reading it into the chat.' },
        { type: 'link', link: { file: log, title: 'build.log', uri: ResourceUri.parse('hub://resources/uploads/2026-12-09/build.log') } },
      ],
    });
    const seeded = this.sessions.get(chat.id);
    if (seeded !== undefined) { this.sessions.set(chat.id, { ...seeded, updatedAt: now + 120_000 }); }
  }

  /**
   * Chats talking to chats (`hub/chat_send`): "Planning", whose agent sent a message to "Launch checklist" and "Budget
   * review" with "Old notes" (archived) skipped on the card (its call row says "Sent to Launch checklist, Budget review
   * (skipped Old notes)"), and "Launch checklist", which shows it as a received row, and its answer. "Coordinator" has a
   * send waiting on its card: three chats to tick (one archived, one running) and one that can't take it.
   */
  seedChatMessages(): { readonly sender: SessionId; readonly target: SessionId; readonly asking: SessionId } {
    const now = Date.now();
    const sender = this.create('Planning');
    const target = this.create('Launch checklist');
    const budget = this.create('Budget review');
    const old = this.create('Old notes');
    this.sessions.set(old.id, { ...old, archived: true, updatedAt: now - 9 * 86_400_000 });
    const sendTurn = mintId('turn');
    this.#add(sender.id, { turn: sendTurn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 200_000, parts: [{ type: 'text', text: 'Tell my launch checklist chat the launch moved to 12 March.' }] });
    const text = 'The launch moved from 5 March to 12 March. Please move the dates on the checklist and tell me which items now fall in the same week as the board review.';
    const run = this.#run(sender.id, sendTurn, QualifiedName.parse('hub/chat_send'), { to: [target.id, budget.id], text }, AGENT);
    const received = this.#add(target.id, {
      turn: mintId('turn'), author: this.#owner(), role: 'user', status: 'done', createdAt: now - 190_000, parts: [{ type: 'text', text }],
      received: { key: sender.id, name: 'Planning', kind: 'chat', sentAt: now - 190_000, run: run.id },
    });
    this.runs.set(run.id, {
      ...run, status: 'done', startedAt: now - 191_000, endedAt: now - 190_000,
      outcome: {
        status: 'done', result: {
          chats: [
            { key: target.id, name: 'Launch checklist', outcome: 'sent', delivered: 'started', message: received.id, note: 'Its agent starts a new (paid) turn to answer your message now.' },
            { key: budget.id, name: 'Budget review', outcome: 'sent', delivered: 'joined', note: 'Its agent is working: it reads your message at its next step.' },
            { key: old.id, name: 'Old notes', outcome: 'skipped', note: 'The person chose not to send it to this chat.' },
          ],
          note: 'Sent to 2 chats; the person skipped 1.',
        },
      },
    });
    this.#add(sender.id, {
      turn: sendTurn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 189_000, runs: [run.id],
      parts: [{ type: 'call', run: run.id, fn: QualifiedName.parse('hub/chat_send') }, { type: 'text', text: 'I told your launch checklist and budget chats; they will answer here when they have moved the dates.' }],
    });
    this.#add(target.id, {
      turn: received.turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 180_000,
      parts: [{ type: 'text', text: 'Moved every date by a week. Two items now fall in the board review week: the press kit and the pricing page.' }],
    });
    const at = this.sessions.get(target.id);
    if (at !== undefined) { this.sessions.set(target.id, { ...at, updatedAt: now + 150_000 }); }

    // a send waiting on its card: the person ticks which chats get it
    const asking = this.create('Coordinator');
    const askTurn = mintId('turn');
    this.#add(asking.id, { turn: askTurn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 70_000, parts: [{ type: 'text', text: 'Let my launch, budget and old notes chats know the board review moved to Friday.' }] });
    const note = 'The board review moved from Thursday to Friday 14 March, 10:00. Please check anything you are keeping that depends on it.';
    const keys = [target.id, budget.id, old.id, 'run_notes_digest'];
    const asked = this.#run(asking.id, askTurn, QualifiedName.parse('hub/chat_send'), { to: keys, text: note }, AGENT, undefined, 'awaiting-approval');
    this.runs.set(asked.id, { ...asked, createdAt: now - 60_000 });
    const chats: ChatSendTarget[] = [
      { key: target.id, name: 'Launch checklist', kind: 'chat', status: 'idle', updated: '3 min ago', updatedAt: now - 180_000, delivery: 'started' },
      { key: budget.id, name: 'Budget review', kind: 'chat', status: 'running', updated: 'just now', updatedAt: now - 20_000, delivery: 'joined' },
      { key: old.id, name: 'Old notes', kind: 'chat', status: 'idle', archived: true, updated: '9 days ago', updatedAt: now - 9 * 86_400_000, delivery: 'started', unticked: 'archived' },
      { key: 'run_notes_digest', name: 'Notes digest', cantSend: 'It isn\'t a chat: it works from its own input and has no conversation a message could join, so nothing can be sent to it.' },
    ];
    const values = Object.fromEntries(keys.slice(0, 3).map((key) => [key, key]));
    const approval = fixture(Approval, {
      id: 'apr_chat_send', run: asked.id, fn: asked.fn, approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: now - 60_000,
      preview: {
        title: 'Send a message to 3 chats?', irreversible: false,
        parts: [
          { type: 'chats', chats },
          { type: 'text', text: `**Message**\n\n> ${note}` },
          { type: 'text', text: 'One chat starts unticked (archived or idle a while): sending wakes it with a paid turn, so tick it only if it needs the message.' },
        ],
      },
      ask: { type: { name: 'list', generic: { V: { name: 'enum', generic: { V: { name: 'text' } }, options: { values } } }, options: { minLength: 1 } }, into: 'to', label: 'Send to', remember: true },
    });
    this.approvals.set(approval.id, { approval, resume: () => { this.#settle(asking.id, asked.id, 'done'); } });
    this.#add(asking.id, { turn: askTurn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 55_000, runs: [asked.id], parts: [{ type: 'text', text: 'Pick which chats get it: sending to an idle chat starts a paid turn there.' }] });
    this.sessions.set(asking.id, { ...asking, updatedAt: now + 160_000 });
    return { sender: sender.id, target: target.id, asking: asking.id };
  }

  seedResults(title: string, results: readonly { readonly fn: string; readonly args: Json; readonly result: Json }[]): void {
    const now = Date.now();
    const chat = this.create(title);
    this.sessions.set(chat.id, { ...chat, updatedAt: now });
    const turn = mintId('turn');
    this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 100_000, parts: [{ type: 'text', text: title }] });
    const runs = results.map(({ fn, args, result }, i) => {
      const run = this.#run(chat.id, turn, QualifiedName.parse(fn), args, AGENT);
      this.runs.set(run.id, { ...run, status: 'done', startedAt: now - 90_000 + i, endedAt: now - 89_000 + i, outcome: { status: 'done', result } });
      return run.id;
    });
    this.#add(chat.id, { turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 80_000, runs, parts: [{ type: 'text', text: `${String(runs.length)} results.` }] });
    // first in the list, so a script finds it on the first page
    const seeded = this.sessions.get(chat.id);
    if (seeded !== undefined) { this.sessions.set(chat.id, { ...seeded, updatedAt: now + 60_000 }); }
  }

  /**
   * A chat Nora owns and shared with the account to read only: her question and the agent's answer, the latest turn,
   * which the hub would let its owner undo, retry or continue, but never a viewer.
   */
  #seedShared(now: number): void {
    const made = this.create(SHARED_VIEW_CHAT);
    this.sessions.set(made.id, {
      ...made, owner: SHARED_BY.actor, updatedAt: now - 2 * DAY,
      participants: [
        { actor: SHARED_BY.actor, role: 'owner', notify: 'all', joinedAt: now - 3 * DAY }, { actor: this.#owner(), role: 'viewer', notify: 'all', joinedAt: now - 2 * DAY },
        { actor: AGENT, role: 'agent', notify: 'none', joinedAt: now - 3 * DAY },
      ],
    });
    const turn = mintId('turn');
    this.#add(made.id, { turn, author: SHARED_BY.actor, role: 'user', status: 'done', createdAt: now - 2 * DAY - 60_000, parts: [{ type: 'text', text: 'What were the third quarter numbers against plan?' }] });
    this.#add(made.id, { turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 2 * DAY - 40_000, parts: [{ type: 'text', text: 'Revenue came in **4% over plan** at $1.24M; costs were 2% under, mostly from the delayed hiring.' }] });
  }

  /**
   * Action messages: a chat whose MCP action runs (Linear's tools) show the words a model wrote for them, a template's
   * for the search and live words for the issue it filed, with one call still running on its live running words.
   */
  #seedActions(now: number): void {
    const chat = this.create('File the login bug in Linear');
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 4 * DAY });
    const turn = mintId('turn');
    this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 4 * DAY - 100_000, parts: [{ type: 'text', text: 'Check Linear for login bugs, then file the Safari one and assign it to me.' }] });
    // words a model wrote (action messages): a finished card shows its done words on the line, its input on hover
    const words = (phase: 'active' | 'done', one: string, many: string) => ({ phase, one, many, written: true as const });
    const search = this.#run(chat.id, turn, QualifiedName.parse('mcp/linear_search_issues'), { query: 'login', team: 'Web' }, AGENT);
    const file = this.#run(chat.id, turn, QualifiedName.parse('mcp/linear_create_issue'), { title: 'Login fails on Safari', team: 'Web', apiKey: '[redacted]' }, AGENT);
    const assign = this.#run(chat.id, turn, QualifiedName.parse('mcp/linear_update_issue'), { id: 'WEB-142', assignee: 'me' }, AGENT);
    this.runs.set(search.id, { ...search, kind: 'mcp/tool', status: 'done', startedAt: now - 4 * DAY - 90_000, endedAt: now - 4 * DAY - 89_200, outcome: { status: 'done', result: { text: '3 issues' } }, text: words('done', 'Searched Linear issues for “login”', 'Searched issues {n} times') });
    this.runs.set(file.id, { ...file, kind: 'mcp/tool', status: 'done', startedAt: now - 4 * DAY - 88_000, endedAt: now - 4 * DAY - 86_500, outcome: { status: 'done', result: { text: 'Created WEB-142' } }, text: words('done', 'Filed “Login fails on Safari” as WEB-142 for the Web team', 'Created {n} issues') });
    this.runs.set(assign.id, { ...assign, kind: 'mcp/tool', status: 'running', startedAt: now - 4 * DAY - 85_000, text: words('active', 'Assigning WEB-142 to you…', 'Updating {n} issues…') });
    this.#add(chat.id, { turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 4 * DAY - 80_000, runs: [search.id, file.id, assign.id], parts: [{ type: 'text', text: 'Three login issues are open; I filed the Safari one as **WEB-142** and am assigning it to you.' }] });
  }

  /**
   * A chat whose work is still going, for a run's own Stop and Pause: a saved llm fn digesting the payment docs (it can
   * pause) with a subagent and its agent under it, and a context plan running in the background.
   */
  #seedControls(now: number, title: string): void {
    const chat = this.create(title);
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 60_000, status: 'running' });
    const turn = mintId('turn');
    this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 110_000, parts: [{ type: 'text', text: 'Digest the payment docs and plan what context the refund flow needs.' }] });
    const going = (phase: 'active', one: string) => ({ phase, one, many: one });
    const digest = this.#run(chat.id, turn, QualifiedName.parse('notes/digest'), { topic: 'payments', depth: 'full' }, AGENT, undefined, 'running');
    this.runs.set(digest.id, { ...digest, kind: 'hub/llm', allowed: { cancel: true, pause: true, background: true }, startedAt: now - 95_000, cost: 0.0142, totalCost: 0.0318, text: going('active', 'Reading the refunds guide…') });
    const sub = this.#run(chat.id, turn, QualifiedName.parse('hub/subagent'), { task: 'Find how refunds are approved' }, AGENT, digest.id, 'running');
    this.runs.set(sub.id, { ...this.run(sub.id), startedAt: now - 70_000 });
    const agent = this.#run(chat.id, turn, QualifiedName.parse('hub/chat'), {}, AGENT, sub.id, 'running');
    this.runs.set(agent.id, { ...this.run(agent.id), kind: 'hub/llm', startedAt: now - 69_000 });
    const plan = this.#run(chat.id, turn, QualifiedName.parse('hub/plan'), { goal: 'The refund flow' }, AGENT, undefined, 'running');
    this.runs.set(plan.id, { ...this.run(plan.id), background: true, startedAt: now - 108_000, text: going('active', 'Matching questions to context…') });
    this.#add(chat.id, { turn, author: AGENT, role: 'assistant', status: 'streaming', createdAt: now - 100_000, runs: [digest.id, plan.id], parts: [{ type: 'text', text: 'Digesting the payment docs now; the context plan runs in the background.' }] });
  }

  /**
   * A chat told as a story (a screenshot script's: `npm run site:shots`): each turn's question, its runs (done with a
   * result and cost, or waiting for approval with a preview), the model calls behind it, and the answer, set `ago`
   * before now. Its runs and calls answer the run page, the tree and the inspectors as the mock's own do.
   */
  /** Whether a turn is a story's (its tree shows its calls as told). */
  isStoryTurn(turn: TurnId): boolean {
    return this.#storyTurns.has(turn);
  }

  /**
   * Take in a chat restored from an export (`mockTransfer.ts`): its chats, messages, runs, model calls, approvals and
   * questions, settled as history; `stories` are the turns whose trees show their calls as told.
   */
  adopt(rows: { sessions: readonly Session[]; messages: readonly ChatMessage[]; runs: readonly Run[]; calls: readonly LlmInteraction[]; approvals: readonly Approval[]; handlers: readonly HandlerCall[] }, stories: readonly TurnId[]): void {
    for (const session of rows.sessions) { this.sessions.set(session.id, session); this.messages.set(session.id, []); }
    for (const message of [...rows.messages].sort((a, b) => a.createdAt - b.createdAt)) { this.messages.set(message.session, [...(this.messages.get(message.session) ?? []), message]); }
    for (const run of rows.runs) { this.runs.set(run.id, run); }
    for (const call of rows.calls) { this.calls.set(call.id, call); }
    for (const approval of rows.approvals) { this.approvals.set(approval.id, { approval, resume: () => undefined }); }
    for (const call of rows.handlers) { this.handlers.set(call.id, { call, answer: () => undefined }); }
    for (const turn of stories) { this.#storyTurns.add(turn); }
  }

  seedStory(story: MockStory): { session: SessionId; runs: RunId[]; turns: TurnId[] } {
    const now = this.#now();
    const chat = this.create(story.title);
    const made: RunId[] = [];
    const turns: TurnId[] = [];
    const runOf = (turn: TurnId, step: MockStoryRun, at: number, parent?: RunId): RunId => {
      const run = this.#run(chat.id, turn, QualifiedName.parse(step.fn), step.args, step.caller ?? AGENT, parent, step.status ?? 'done');
      const ms = step.ms ?? 800;
      const cost = step.cost ?? 0;
      const children = (step.children ?? []).map((child) => runOf(turn, child, at, run.id));
      const totalCost = cost + children.reduce((sum, id) => sum + (this.runs.get(id)?.totalCost ?? 0), 0);
      const settled: Run = step.status === 'awaiting-approval'
        ? { ...run, createdAt: at }
        : { ...run, status: step.status ?? 'done', createdAt: at, startedAt: at, endedAt: at + ms, cost, totalCost, ...(step.result === undefined ? {} : { outcome: { status: 'done', result: step.result } }) };
      this.runs.set(run.id, settled);
      if (step.preview !== undefined) {
        const approval = fixture(Approval, { id: mintId('approval'), run: run.id, fn: run.fn, approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: at, preview: step.preview });
        this.approvals.set(approval.id, { approval, resume: () => { this.#settle(chat.id, run.id, 'done'); } });
      }
      made.push(run.id);
      return run.id;
    };
    for (const step of story.turns) {
      const turn = mintId('turn');
      turns.push(turn);
      this.#storyTurns.add(turn);
      const at = now - step.ago;
      this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: at, parts: [{ type: 'text', text: step.ask }] });
      const agentRun = mintId('run');
      const runs = (step.runs ?? []).map((one) => runOf(turn, one, at + 2_000, agentRun));
      for (const [i, call] of (step.calls ?? []).entries()) {
        const made = this.#call(chat.id, turn, runs[0] ?? agentRun);
        const started = at + 400 + i * 3_000;
        this.calls.set(made.id, {
          ...made, provider: call.provider, model: call.model, iteration: i, status: 'done', cost: call.cost, usage: { input: call.input, output: call.output },
          request: { ...made.request, messages: call.messages ?? made.request.messages },
          response: { content: call.reply ?? step.answer ?? '', finishReason: 'stop' }, queuedAt: started, startedAt: started + 60, firstTokenAt: started + call.firstToken, endedAt: started + call.ms,
        });
      }
      this.#add(chat.id, {
        turn, author: AGENT, role: 'assistant', status: 'done', createdAt: at + 20_000, runs: runs.filter((id) => this.runs.get(id)?.parent === agentRun || this.runs.get(id)?.parent === undefined),
        parts: [...(step.answer === undefined ? [] : [{ type: 'text' as const, text: step.answer }]), ...(step.parts ?? [])],
      });
    }
    this.sessions.set(chat.id, { ...this.session(chat.id), updatedAt: now - story.ago });
    return { session: chat.id, runs: made, turns };
  }

  /** The chart gallery: results the widgets system's chart families draw in every style (the browser check draws each, at each width and theme). */
  #seedCharts(now: number): void {
    const chat = this.create('Chart gallery');
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 10_000 });
    const turn = mintId('turn');
    this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 100_000, parts: [{ type: 'text', text: 'Show me every kind of chart.' }] });
    const runs = GALLERY.map(({ id, table }, i) => {
      const run = this.#run(chat.id, turn, QualifiedName.parse('database/shop.sample'), { family: id }, AGENT);
      this.runs.set(run.id, { ...run, status: 'done', startedAt: now - 90_000 + i, endedAt: now - 89_000 + i, outcome: { status: 'done', result: galleryResult(id, table) } });
      return run.id;
    });
    this.#add(chat.id, { turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 80_000, runs, parts: [{ type: 'text', text: `${String(runs.length)} results that the widgets system's charts draw in every style.` }] });
  }

  /**
   * A saved query's run drawn as bars (`hub/data.tasks_per_state`, a window of a paged query): its card's 3-dot menu
   * offers Save as widget while the widgets system is live (`ui-tests/features/save-widget.ts`).
   */
  #seedTasksPerState(now: number): void {
    const chat = this.create('Tasks per state');
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 12_000 });
    const turn = mintId('turn');
    this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 60_000, parts: [{ type: 'text', text: 'How many tasks are in each state?' }] });
    const run = this.#run(chat.id, turn, QualifiedName.parse('hub/data.tasks_per_state'), { board: 'Home' }, AGENT);
    const table = {
      columns: [{ name: 'state', kind: 'text', nullable: false }, { name: 'count', kind: 'integer', nullable: false }],
      rows: [['Backlog', 9], ['To do', 6], ['Doing', 3], ['Review', 2], ['Done', 14]], offset: 0, limit: 50, total: 5, truncated: false, sort: [],
    };
    this.runs.set(run.id, { ...run, status: 'done', startedAt: now - 58_000, endedAt: now - 57_600, outcome: { status: 'done', result: Json.parse(table) } });
    this.#add(chat.id, { turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 57_000, runs: [run.id], parts: [{ type: 'text', text: 'Most of your tasks are done; nine wait in the backlog.' }] });
  }

  /**
   * Build 8: a `bash` run that changed files (the change tabs under its output, the files without a diff listed with
   * why), then a `bash` call that touches sensitive files waiting for approval with them listed.
   */
  #seedChanges(now: number): void {
    const chat = this.create('Tidy the routes');
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 20_000 });
    const first = mintId('turn');
    this.#add(chat.id, { turn: first, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 400_000, parts: [{ type: 'text', text: 'Run the route script and show me what it changed.' }] });
    const ran = this.#run(chat.id, first, QualifiedName.parse('fs/bash'), { command: 'npm run routes:tidy' }, AGENT);
    this.runs.set(ran.id, {
      ...ran, status: 'done', startedAt: now - 390_000, endedAt: now - 384_000,
      outcome: { status: 'done', result: Json.parse({ exitCode: 0, stdout: '> routes:tidy\nmoved docs/routes.md to docs/routing.md\nadded 1 route', stderr: '', changes: BASH_CHANGES }) },
    });
    this.#add(chat.id, { turn: first, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 380_000, runs: [ran.id], parts: [{ type: 'text', text: 'Done. It changed five files; the diffs are under the command.' }] });
    const second = mintId('turn');
    this.#add(chat.id, { turn: second, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 60_000, parts: [{ type: 'text', text: 'Set up the env file with my key.' }] });
    const asked = this.#run(chat.id, second, QualifiedName.parse('fs/bash'), { command: FLAGGED_COMMAND }, AGENT, undefined, 'awaiting-approval');
    this.runs.set(asked.id, { ...asked, createdAt: now - 50_000 });
    const approval = fixture(Approval, { id: 'apr_env_setup', run: asked.id, fn: asked.fn, approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: now - 50_000, preview: FLAGGED_PREVIEW });
    this.approvals.set(approval.id, { approval, resume: () => { this.#settle(chat.id, asked.id, 'done'); } });
    this.#add(chat.id, { turn: second, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 45_000, runs: [asked.id], parts: [{ type: 'text', text: 'This touches your env file and a key, so it waits for you.' }] });
  }

  /**
   * Phase 1 item 1 (s175653): a `bash` call whose card lists twenty files waits for approval, in its chat and in the
   * inbox (the sample notification `run_release_add`), so the card's height and its buttons can be checked.
   */
  #seedRelease(now: number): void {
    const chat = this.create('Release hitl 0.8.0');
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 30_000 });
    const turn = mintId('turn');
    this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 200_000, parts: [{ type: 'text', text: 'Commit the worktree changes and release 0.8.0.' }] });
    const asked = this.#run(chat.id, turn, QualifiedName.parse('fs/bash'), { command: RELEASE_COMMAND }, AGENT, undefined, 'awaiting-approval');
    const id = RunId.parse(RELEASE_RUN);
    this.runs.delete(asked.id);
    this.runs.set(id, { ...asked, id, root: id, key: id, createdAt: now - 150_000 });
    const approval = fixture(Approval, { id: 'apr_release_add', run: id, fn: asked.fn, approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: now - 150_000, preview: RELEASE_PREVIEW, timeLeft: 11 * 60_000 + 20_000 });
    this.approvals.set(approval.id, { approval, resume: () => { this.#settle(chat.id, id, 'done'); } });
    this.#add(chat.id, { turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 140_000, runs: [id], parts: [{ type: 'text', text: 'Staging the source changes first; this waits for you.' }] });
  }

  /**
   * Chat detail levels (2026-12-11): one turn with reasoning, a stretch of calls (three searches, two edits, a test
   * run) and words between and after them, drawn the same at each Detail level; before it the line a change of the
   * chat's instructions and model left, and the person's message records what went to the model with it.
   */
  #seedDetail(now: number): void {
    const chat = this.create(DETAIL_CHAT);
    this.sessions.set(chat.id, { ...chat, instructions: 'Answer in short bullet points.', model: { model: 'anthropic/claude-sonnet-4' }, updatedAt: now - 15_000 });
    const turn = mintId('turn');
    this.#add(chat.id, {
      turn: mintId('turn'), author: this.#owner(), role: 'note', status: 'done', createdAt: now - 130_000,
      parts: [{ type: 'settings-change', by: this.#owner(), changes: [
        { setting: 'model', label: 'Model', from: 'openrouter/auto', to: 'anthropic/claude-sonnet-4' },
        { setting: 'instructions', label: 'Instructions', from: 'Be brief.', to: 'Answer in short bullet points.\nName every file you change.' },
      ] }],
    });
    this.#add(chat.id, {
      turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 120_000, parts: [
        { type: 'text', text: 'Rename the route helpers and make sure the tests still pass.' },
        { type: 'told', kind: 'settings', title: 'Settings you changed', text: '<settings_changed note="The person changed these chat settings since their last message.">\n- Model: openrouter/auto → anthropic/claude-sonnet-4.\n</settings_changed>' },
        { type: 'told', kind: 'instructions', title: 'Changed instructions', text: '<chat_instructions changed="true">\nAnswer in short bullet points.\nName every file you change.\n</chat_instructions>' },
      ],
    });
    const at = now - 110_000;
    const step = (fn: string, args: Json, result: Json, ms: number, i: number): RunId => {
      const run = this.#run(chat.id, turn, QualifiedName.parse(fn), args, AGENT);
      this.runs.set(run.id, { ...run, status: 'done', createdAt: at + i * 2_000, startedAt: at + i * 2_000, endedAt: at + i * 2_000 + ms, outcome: { status: 'done', result } });
      return run.id;
    };
    const runs = [
      step('fs/grep', { pattern: 'routeHelper' }, ['src/app/routes.ts', 'src/app/links.ts'], 300, 0),
      step('fs/grep', { pattern: 'linkTo(' }, ['src/app/links.ts'], 280, 1),
      step('fs/grep', { pattern: 'routes.test' }, ['src/app/routes.test.ts'], 260, 2),
      step('fs/edit', { path: 'src/app/routes.ts' }, 'ok', 900, 3),
      step('fs/edit', { path: 'src/app/links.ts' }, 'ok', 700, 4),
      step('fs/bash', { command: 'npm test -- routes' }, '12 passed', 4_200, 5),
      // a file sent to the person: a fn that is never grouped (`ungrouped`), so it stands as its own card at every level
      step('fs/send_file', { path: 'reports/routes-test.txt' }, { name: 'routes-test.txt', mime: 'text/plain', size: 1_284 }, 150, 6),
    ];
    const call = (id: RunId): MessagePart => ({ type: 'call', run: id, fn: this.runs.get(id)?.fn ?? QualifiedName.parse('fs/read_file') });
    this.#add(chat.id, {
      turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 90_000, runs,
      parts: [
        { type: 'reasoning', text: 'The helpers are named in two files. I will find every use first, then rename, then run the route tests.' },
        ...runs.slice(0, 3).map(call),
        { type: 'reasoning', text: 'Three uses in two files; the test file only imports them.' },
        ...runs.slice(3).map(call),
        { type: 'text', text: '- Renamed `routeHelper` to `routeFor` in `src/app/routes.ts` and `src/app/links.ts`.\n- The route tests pass (12 of 12).' },
      ],
    });
  }

  /** A chat where the agent read a TypeScript file (`fs/read`): its card draws the file's text highlighted. */
  #seedRead(now: number): void {
    const chat = this.create(READ_CHAT);
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 20_000 });
    const turn = mintId('turn');
    this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 60_000, parts: [{ type: 'text', text: 'What does the route table look like?' }] });
    const text = [
      "import type { RouteRecordRaw } from 'vue-router';",
      '',
      '/** Every page of the app, by its path. */',
      'export const routes: RouteRecordRaw[] = [',
      "  { path: '/', name: 'home', component: () => import('./HomeView.vue') },",
      "  { path: '/chat/:session?', name: 'chat', component: () => import('../chat/views/ChatView.vue'), props: true },",
      "  { path: '/admin', name: 'admin', meta: { admin: true }, children: [] },",
      '];',
      '',
      '// the page a link goes to, or home when it names none',
      'export function routeFor(name: string | undefined): string {',
      "  return routes.find((route) => route.name === name)?.path ?? '/';",
      '}',
    ].join('\n');
    const read = this.#run(chat.id, turn, QualifiedName.parse('fs/read'), { path: 'src/app/routes.ts' }, AGENT);
    this.runs.set(read.id, { ...read, status: 'done', createdAt: now - 58_000, startedAt: now - 58_000, endedAt: now - 57_600, outcome: { status: 'done', result: { text, lines: 13, truncated: false } } });
    this.#add(chat.id, {
      turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 55_000, runs: [read.id],
      parts: [{ type: 'call', run: read.id, fn: QualifiedName.parse('fs/read') }, { type: 'text', text: 'Three routes: home, chat and admin; `routeFor` finds a route by name.' }],
    });
  }

  /**
   * Build 9: the chat a Claude session was started from, with two runs the claude system proposed for the person (a
   * tool Claude wants to use, and a question with a form) waiting in it; the waiting runs, for the session's record.
   */
  /** A chat where the agent made a plan (`hub/plan`): the person's request, the plan's run with its result, the reply. */
  seedPlan(description: string, plan: Json): { chat: SessionId; run: RunId } {
    const now = this.#now();
    const chat = this.create('Plan the weekly report');
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 5_000 });
    const turn = mintId('turn');
    this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 120_000, parts: [{ type: 'text', text: 'Help me plan moving our weekly report out of the spreadsheet.' }] });
    const run = this.#run(chat.id, turn, QualifiedName.parse('hub/plan'), { description }, AGENT);
    this.runs.set(run.id, { ...run, status: 'done', startedAt: now - 110_000, endedAt: now - 16_000, cost: 0.084, totalCost: 0.084, outcome: { status: 'done', result: plan } });
    this.#add(chat.id, {
      turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 15_000, runs: [run.id],
      parts: [{ type: 'text', text: 'Here is the plan. Two questions are decided; start with when the report should be ready, then how often the spreadsheet is read.' }],
    });
    return { chat: chat.id, run: run.id };
  }

  /**
   * A plan's research waiting for approval (`hub/plan_research`): the hub's own card, with what it would read and
   * where it would stage, and its fields to change before it starts (`edit`, the plan and its question locked).
   */
  seedResearch(plan: RunId, args: Json, preview: Approval['preview'], argsType: Approval['edit']): { chat: SessionId; run: RunId } {
    const now = this.#now();
    const chat = this.create('Research the weekly report plan');
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 4_000 });
    const turn = mintId('turn');
    this.#add(chat.id, { turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 60_000, parts: [{ type: 'text', text: `Research plan ${plan}: check the spreadsheet API's limits and our report folder.` }] });
    const run = this.#run(chat.id, turn, QualifiedName.parse('hub/plan_research'), args, AGENT, undefined, 'awaiting-approval');
    this.runs.set(run.id, run);
    const approval = fixture(Approval, { id: mintId('approval'), run: run.id, fn: run.fn, approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: now - 50_000, preview, ...(argsType === undefined ? {} : { edit: argsType }) });
    this.approvals.set(approval.id, { approval, resume: () => { this.#settle(chat.id, run.id, 'done'); } });
    this.#add(chat.id, { turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 45_000, runs: [run.id], parts: [{ type: 'text', text: 'I can research it with the web and your laptop\'s files; approve to start.' }] });
    return { chat: chat.id, run: run.id };
  }

  /** A person's own run outside any chat (`startRun`), finished at once with its result. */
  personRun(fn: QualifiedName, args: Json, result: Json): { turn: TurnId; run: RunId } {
    const now = this.#now();
    const id = mintId('run');
    const turn = mintId('turn');
    this.runs.set(id, fixture(Run, {
      id, fn, fnVersion: '1', kind: 'native', system: splitName(fn).system, root: id, turn, key: id, actor: this.#owner(), caller: this.#owner(), args, status: 'done',
      allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [], stateChanges: [],
      createdAt: now, startedAt: now, endedAt: now, outcome: { status: 'done', result },
    }));
    return { turn, run: id };
  }

  /** A finished run's saved result changed (a plan answered): keep it and tell the chat, as the hub does. */
  updateResult(run: RunId, result: Json): void {
    const current = this.runs.get(run);
    if (current?.outcome?.status !== 'done' || current.session === undefined) return;
    const revision = (current.resultRevision ?? 0) + 1;
    this.runs.set(run, { ...current, outcome: { ...current.outcome, result }, resultRevision: revision });
    this.#emit(current.session, { type: 'run', run, fn: current.fn, update: { type: 'result', revision } });
  }

  seedClaude(sessionArgs: { instance: string; session: string }, permit: Approval['preview'], ask: Approval['ask']): { chat: SessionId; waiting: RunId[] } {
    const now = this.#now();
    const chat = this.create('Claude: Fix checkout');
    this.sessions.set(chat.id, { ...chat, updatedAt: now - 300_000 });
    const turn = mintId('turn');
    const proposals = [
      { fn: QualifiedName.parse('claude/permit'), args: { ...sessionArgs, request: 'toolu_1', tool: 'Bash', input: { command: 'npm test -- checkout' }, always: false }, preview: permit, ask: undefined },
      { fn: QualifiedName.parse('claude/answer'), args: { ...sessionArgs, request: 'q_1', from: 'question', answer: null }, preview: { title: 'Which database should the fix target?', parts: [{ type: 'text' as const, text: 'Claude found two configs and asks which one the checkout uses.' }], irreversible: false }, ask },
    ];
    const waiting: RunId[] = [];
    for (const [index, proposal] of proposals.entries()) {
      const run = this.#run(chat.id, turn, proposal.fn, proposal.args, 'act_claude', undefined, 'awaiting-approval');
      waiting.push(run.id);
      const approval = fixture(Approval, {
        id: mintId('approval'), run: run.id, fn: proposal.fn, approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: now - 60_000 + index, proposed: true,
        ...(proposal.preview === undefined ? {} : { preview: proposal.preview }), ...(proposal.ask === undefined ? {} : { ask: proposal.ask }),
      });
      this.approvals.set(approval.id, { approval, resume: () => { this.#settle(chat.id, run.id, 'done'); } });
    }
    return { chat: chat.id, waiting };
  }

  #seed(): void {
    const now = this.#now();
    const router = this.create('Refactor the router');
    const notes = this.create('Meeting notes, Thursday');
    const budget = this.create('Why did the build get slower?');
    this.sessions.set(router.id, { ...router, id: router.id, updatedAt: now - 120_000 });
    this.sessions.set(notes.id, { ...notes, updatedAt: now - DAY - 3_600_000 });
    this.sessions.set(budget.id, { ...budget, updatedAt: now - 3 * DAY });
    this.#seedQueries(now);
    this.#seedInstall(now);
    this.#seedWidgets(now);
    this.#seedCharts(now);
    this.#seedTasksPerState(now);
    this.#seedChanges(now);
    this.#seedRelease(now);
    this.#seedActions(now);
    for (const title of CONTROLS_CHATS) { this.#seedControls(now, title); }
    this.#seedDetail(now);
    this.#seedRead(now);
    this.#seedShared(now);
    // a call past the hub's keep time (FNLOOM_MODEL_CALLS_KEEP): what it saw and said were removed, its usage and cost stay
    const prunedCall = this.#call(budget.id, mintId('turn'), mintId('run'));
    const { response: _removed, ...prunedKept } = prunedCall;
    const prunedAsked = now - 3 * DAY;
    this.calls.set(prunedCall.id, {
      ...prunedKept, request: { messages: [] }, status: 'done', usage: { input: 3_120, output: 410 }, cost: 0.0042, queuedAt: prunedAsked, startedAt: prunedAsked + 80, firstTokenAt: prunedAsked + 520, endedAt: prunedAsked + 2_400,
      prunedAt: now - 3_600_000,
    });
    const turn = mintId('turn');
    const refused = this.#refused(router.id, turn, 'fs/read_file', RunId.parse('run_agent'));
    this.runs.set(refused.id, { ...refused, startedAt: now - DAY - 62_000, endedAt: now - DAY - 62_000 });
    const read = this.#run(router.id, turn, 'fs/read_file', { path: 'packages/web/src/app/routes.ts' }, AGENT);
    const edit = this.#run(router.id, turn, 'fs/edit', { path: 'packages/web/src/app/routes.ts', find: 'props: true', replace: 'meta: { group: \'chat\' }' }, AGENT);
    for (const [run, ms] of [[read, 640], [edit, 1_820]] as const) {
      this.runs.set(run.id, { ...run, status: 'done', startedAt: now - DAY - 60_000, endedAt: now - DAY - 60_000 + ms, cost: 0.0004, totalCost: 0.0004, outcome: { status: 'done', result: 'ok' } });
    }
    this.#call(router.id, turn, read.id);
    this.#add(router.id, {
      turn, author: this.#owner(), role: 'user', status: 'done', createdAt: now - DAY - 90_000,
      parts: [
        { type: 'text', text: 'Can you make the chat routes share one page so switching sessions keeps it mounted? Look at ' },
        { type: 'mention', provider: 'fs/files', label: 'routes.ts', target: { path: 'packages/web/src/app/routes.ts' }, text: 'the file routes.ts' },
        ...extras(),
      ],
    });
    this.#add(router.id, {
      turn, author: AGENT, role: 'assistant', status: 'done', createdAt: now - DAY - 80_000, runs: [refused.id, read.id, edit.id],
      parts: [{ type: 'text', text: 'Done. All three chat routes now carry `meta.group = \'chat\'`, and the shell keys the page by group:\n\n```ts\n<component :is="Component" :key="shown.meta.group ?? shown.path" />\n```\n\n| Route | Group |\n|---|---|\n| `/chat` | chat |\n| `/chat/:session` | chat |\n| `/chat/:session/turn/:turn/tree` | chat |' },
        { type: 'attachment', attachment: 'fs/diff', title: 'Edited packages/web/src/app/routes.ts', data: { path: 'packages/web/src/app/routes.ts', before: 'props: true', after: "meta: { group: 'chat' }" } },
        { type: 'link', link: { resource: 'file:///repo/packages/web/src/app/routes.ts', title: 'routes.ts' } },
        { type: 'link', link: { url: 'https://router.vuejs.org/guide/essentials/passing-props', title: 'Passing props to route components' } },
      ],
    });
    this.#add(router.id, { turn: mintId('turn'), author: 'act_hub', role: 'note', status: 'done', createdAt: now - 3_600_000, parts: [{ type: 'text', text: 'notes went offline. Its fns are unavailable until it reconnects.' }] });
    // build 4: a form's answers (hidden unless in debug mode), then an answer whose call missed the prompt cache
    const later = mintId('turn');
    const form = RunId.parse('run_project_form');
    this.#add(router.id, {
      turn: later, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 1_900_000,
      parts: [{ type: 'input-answer', run: form, title: 'Route groups', value: { groups: ['chat'], keepMounted: true }, text: 'Groups: chat\nKeep mounted: yes' }],
    });
    this.#add(router.id, {
      turn: later, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 1_800_000, cacheMiss: { call: ModelCallId.parse('mdl_cache_miss'), at: now - 1_800_000 },
      parts: [{ type: 'text', text: 'Thanks. I kept the chat routes in one group and left the page mounted between sessions.' }],
    });
    this.#add(notes.id, { turn: mintId('turn'), author: this.#owner(), role: 'user', status: 'done', createdAt: now - DAY - 3_600_000, parts: [{ type: 'text', text: 'Sum up Thursday’s meeting notes.' }] });
    // images: an answer showing a picture (a hub resource), which the person adds to the chat or marks up
    const logo = this.create('Logo ideas');
    this.sessions.set(logo.id, { ...logo, updatedAt: now - 5 * DAY });
    const asked = mintId('turn');
    this.#add(logo.id, { turn: asked, author: this.#owner(), role: 'user', status: 'done', createdAt: now - 5 * DAY - 60_000, parts: [{ type: 'text', text: 'Show me the logo we have now.' }] });
    this.#add(logo.id, {
      turn: asked, author: AGENT, role: 'assistant', status: 'done', createdAt: now - 5 * DAY - 50_000,
      parts: [{ type: 'text', text: 'Here is the current logo:\n\n![The current logo](fs://work/art/logo.png)\n\nIt is a soft blue gradient, darker at the top left.' }],
    });
  }
}

/** What the hub adds to a message by itself: the local time and what the index suggested. */
function extras(): MessagePart[] {
  return [
    { type: 'extra', extra: 'local-time', blocks: [{ type: 'text', tag: 'local-time', text: '2026-11-07T09:30:00-05:00' }] },
    { type: 'extra', extra: 'suggested-context', blocks: [{ type: 'suggest-context', items: [{ context: 'fs/docs', why: 'The message asks about the design' }] }] },
    { type: 'extra', extra: 'suggested-fns', blocks: [{ type: 'suggest-fns', items: [{ fn: 'fs/read_file', why: 'Reads the file it mentions' }, { fn: 'fs/tree' }] }, { type: 'load', fns: ['fs/edit'] }] },
  ];
}

