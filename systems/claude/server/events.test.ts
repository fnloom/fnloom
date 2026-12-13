/**
 * The claude system's events, served to the fake hub with a scripted Claude: each fires where it happens (a session
 * going live, changing status, finishing a turn, waiting, its mode, its tasks, a tool use and a question asked and
 * settled, closing and failing, an import) with a payload of its declared type, the record events of claude/Session are
 * off, and nothing is stored for an event an admin turned off.
 */
import { jsonOf, mintId } from '@fnloom/core';
import { eventDecl } from '@fnloom/sdk';
import { TEST_USER, testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resolve } from 'node:path';
import { claude } from '../shared/index.ts';
import { claudeEvents } from '../shared/events.ts';
import { claudeEnv } from './env.ts';
import { FakeClaudeDriver } from './fake-driver.ts';
import { createClaudeImpl, type ClaudeRuntime } from './impl.ts';

claudeEnv.set({ CLAUDE_RECORD_DEBOUNCE: '0' });

const ROOT = resolve('.harness-test/claude-folders');
const FOLDER = resolve(ROOT, 'shop');

let kit: TestSystem<'claude', typeof claude.defs> | undefined;
afterEach(async () => { await kit?.stop(); kit = undefined; });

async function setup() {
  const driver = new FakeClaudeDriver();
  const runtime: ClaudeRuntime = { patch: () => Promise.resolve({ added: [], updated: [], removed: [], refused: [] }) };
  const server = createClaudeImpl({ settings: claudeEnv.parse(), driver, runtime: () => Promise.resolve(runtime) });
  kit = await testHub(claude, server.impl, { config: { folders: [{ path: ROOT, label: 'Code' }], maxLive: 2 } });
  return { kit, driver };
}

/** The payloads of one event the hub stored. */
const payloads = (served: TestSystem<'claude', typeof claude.defs>, name: string): unknown[] => served.hub.emitted(`claude/${name}`).map((emit) => emit.payload);

describe('claude events', () => {
  it('declares every event with a valid sample, and keeps no record events for sessions', () => {
    for (const [name, def] of Object.entries(claudeEvents)) { expect(eventDecl(name, def).name).toBe(name); }
    expect(claude.defs.types.Session.records?.events).toBe(false);
  });

  it('tells a session going live, its turn, its status and mode, its tasks, and its closing', async () => {
    const { kit: served, driver } = await setup();
    const { result } = await served.call('start_session', { folder: FOLDER, prompt: 'Fix the failing checkout test.' });
    const [record] = served.records('Session');
    const about = { session: record?.id, sessionId: result.session, instance: 'main', title: 'Fix the failing checkout test.' };
    await vi.waitFor(() => { expect(payloads(served, 'session.started')).toEqual([expect.objectContaining({ ...about, folder: FOLDER, owner: TEST_USER.id, permissionMode: 'default', resumed: false })]); });
    expect(payloads(served, 'session.status_changed')).toEqual([{ ...about, from: 'starting', to: 'working' }]);

    const live = driver.live(result.session);
    live.emit({ type: 'task', change: { id: 't1', kind: 'agent', name: 'code-reviewer', description: 'Review it', status: 'running' } });
    live.emit({ type: 'task', change: { id: 't1', progress: 'half way' } });
    live.emit({ type: 'task', change: { id: 't1', status: 'done' } });
    live.emit({ type: 'result', ok: true, text: 'Fixed: the total was rounded twice.', costUsd: 0.12, turns: 3 });
    await vi.waitFor(() => { expect(payloads(served, 'session.turn_finished')).toEqual([{ ...about, ok: true, text: 'Fixed: the total was rounded twice.', costUsd: 0.12, turns: 3 }]); });
    expect(payloads(served, 'subtask.started')).toEqual([{ ...about, task: 't1', kind: 'agent', name: 'code-reviewer', description: 'Review it', status: 'running' }]);
    expect(payloads(served, 'subtask.finished')).toEqual([{ ...about, task: 't1', kind: 'agent', name: 'code-reviewer', description: 'Review it', status: 'done' }]);
    expect(payloads(served, 'session.status_changed')).toContainEqual({ ...about, from: 'working', to: 'idle' });

    await served.call('control', { instance: 'main', session: result.session, action: 'mode', mode: 'plan' });
    await vi.waitFor(() => { expect(payloads(served, 'session.mode_changed')).toEqual([{ ...about, from: 'default', to: 'plan' }]); });
    await served.call('control', { instance: 'main', session: result.session, action: 'stop' });
    await vi.waitFor(() => { expect(payloads(served, 'session.closed')).toEqual([{ ...about, costUsd: 0.12, turns: 3 }]); });
    expect(payloads(served, 'session.status_changed')).toContainEqual({ ...about, from: 'idle', to: 'closed' });

    // resumed by a message: it goes live again
    await served.call('send', { instance: 'main', session: result.session, text: 'One more thing.' });
    await vi.waitFor(() => { expect(payloads(served, 'session.started')).toHaveLength(2); });
    expect(payloads(served, 'session.started')[1]).toMatchObject({ resumed: true, sessionId: result.session });
    // nothing claude/Session.* is the system's to emit: the hub's record events are off for the type
    expect(served.hub.emits.filter((emit) => !emit.stored)).toEqual([]);
  });

  it('tells a session failing', async () => {
    const { kit: served, driver } = await setup();
    const { result } = await served.call('start_session', { folder: FOLDER, prompt: 'Hello.' });
    driver.live(result.session).emit({ type: 'ended', problem: 'Claude Code exited: not signed in.' });
    await vi.waitFor(() => { expect(payloads(served, 'session.failed')).toEqual([expect.objectContaining({ sessionId: result.session, problem: 'Claude Code exited: not signed in.', costUsd: 0, turns: 0 })]); });
    expect(payloads(served, 'session.closed')).toEqual([]);
  });

  it('tells a tool use asked for, the session waiting on its person, and who allowed it', async () => {
    const { kit: served, driver } = await setup();
    const { result } = await served.call('start_session', { folder: FOLDER, prompt: 'Clean the build.' });
    const decided = driver.live(result.session).permit({ tool: 'Bash', input: { command: 'rm -rf dist' }, reason: 'To start clean.', canAlways: true });
    await vi.waitFor(() => { expect(served.hub.proposals).toHaveLength(1); });
    const proposal = served.hub.proposals[0];
    const request = z.object({ request: z.string() }).parse(proposal?.args).request;
    expect(payloads(served, 'permission.requested')).toEqual([expect.objectContaining({ sessionId: result.session, request, tool: 'Bash', input: '{"command":"rm -rf dist"}', reason: 'To start clean.' })]);
    await vi.waitFor(() => { expect(payloads(served, 'session.waiting')).toEqual([expect.objectContaining({ owner: TEST_USER.id, kind: 'permit', summary: 'Bash: rm -rf dist', run: proposal?.run })]); });
    await served.approve(proposal?.key ?? '', true);
    await decided;
    expect(payloads(served, 'permission.decided')).toEqual([expect.objectContaining({ request, tool: 'Bash', decision: 'always', by: TEST_USER.id })]);
  });

  it('tells a question asked and declined, and a request the session ending withdrew', async () => {
    const { kit: served, driver } = await setup();
    const { result } = await served.call('start_session', { folder: FOLDER, prompt: 'Add a database.' });
    const live = driver.live(result.session);
    const replied = live.question({ from: 'question', title: 'Claude asks: Which database?', text: 'Which database?' });
    await vi.waitFor(() => { expect(served.hub.proposals).toHaveLength(1); });
    expect(payloads(served, 'question.asked')).toEqual([expect.objectContaining({ from: 'question', question: 'Claude asks: Which database?: Which database?' })]);
    await served.hub.declineProposal(served.hub.proposals[0]?.run ?? mintId('run'), 'later');
    await replied;
    expect(payloads(served, 'question.answered')).toEqual([expect.objectContaining({ outcome: 'declined' })]);

    const pending = live.permit({ tool: 'Write', input: { file_path: 'a.txt', content: 'x' }, canAlways: false });
    await vi.waitFor(() => { expect(served.hub.proposals).toHaveLength(2); });
    await served.call('control', { instance: 'main', session: result.session, action: 'stop' });
    await pending;
    expect(payloads(served, 'permission.decided')).toEqual([expect.objectContaining({ tool: 'Write', decision: 'withdrawn', reason: 'The session ended.' })]);
  });

  it('tells an import, and stores nothing for an event an admin turned off', async () => {
    const { kit: served, driver } = await setup();
    driver.found = [{ kind: 'agent', name: 'code-reviewer', description: 'Reviews a change.', scope: 'user' }];
    const items = [{ kind: 'agent', name: 'code-reviewer', folder: FOLDER }] as const;
    const card = await served.hub.preview({ run: mintId('run'), fn: 'import', args: jsonOf({ items }), user: TEST_USER });
    if (!('preview' in card)) throw new Error('no preview');
    await served.call('import', { items: [...items] }, { approved: { by: TEST_USER.id, preview: card.preview } });
    expect(payloads(served, 'imported')).toEqual([{ instance: 'main', kinds: ['agent'], names: ['code-reviewer'], as: ['claude/agent_code_reviewer'], refused: 0, by: TEST_USER.id }]);

    await served.hub.setEventsOn({ 'session.started': false, 'session.status_changed': false });
    await served.call('start_session', { folder: FOLDER, prompt: 'Quiet.' });
    expect(payloads(served, 'session.started')).toEqual([]);
    expect(payloads(served, 'session.status_changed')).toEqual([]);
  });
});
