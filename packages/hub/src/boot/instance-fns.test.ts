/**
 * A fleet's instances in a chat, on a hub with every real module (an in-memory database) and a scripted model: the
 * agent's system prompt lists each instance with its description and roots and tells it to ask when the chat hasn't
 * chosen; `hub/chat_instances` always asks the person on a card (Full access too) listing each instance, and what they
 * tick becomes the chat's choice; the chat's settings patch sets and clears the choice; the composer's capabilities
 * list the instances under the system with whether the chat uses each.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, ChatInstancesResult, InstanceName, mintId, QualifiedName, SystemName, type Approval, type Run, type SessionId, type TurnId, UserView } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { capabilities } from '../api/web/chat.ts';
import { instanceRow, systemRow } from '../catalog/fixtures.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, calls, says } from '../execution/testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-instances-'));
let running: RunningHub;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };
const FS = SystemName.parse('fs');
const MAIN = InstanceName.parse('main');
const SANDBOX = InstanceName.parse('sandbox');
const FN = QualifiedName.parse('hub/chat_instances');

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => TEST_KEYS.jwtSecret, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DB_FILE: ':memory:', FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL] }) }),
  });
  const { store } = running.services;
  await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  // fs on two machines: the main one over a read-only checkout, a sandbox an admin described
  await store.table('systems').put(systemRow('fs', 'connected', { description: 'Files.', instances: 'many' }));
  await store.table('instances').put(instanceRow('fs', 'connected', { machine: 'desk-pc', roots: [{ name: 'harness', path: '/home/ada/harness', writable: false }] }));
  await store.table('instances').put(instanceRow('fs', 'connected', { instance: SANDBOX, description: 'A throwaway folder for trying things.', roots: [{ name: 'test', path: '/srv/sandbox/test', writable: true }] }));
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function until(what: string, done: () => Promise<boolean>, tries = 1_000): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Whether any model request so far holds the text (JSON-escaped, as it sits in a request). */
function asked(text: string): boolean {
  const escaped = JSON.stringify(text).slice(1, -1);
  return provider.requests.some((request) => JSON.stringify(request.messages).includes(escaped));
}

/** The chat_instances run of a turn. */
async function runOf(turn: TurnId): Promise<Run | undefined> {
  return (await running.services.store.table('runs').find({ where: { turn, fn: FN }, limit: 1 })).items[0];
}

/** A new chat in Full access, whose agent proposes the sandbox; resolves once the card waits on the person. */
async function askedToChoose(): Promise<{ session: SessionId; turn: TurnId; approval: Approval }> {
  const { chat, store } = running.services;
  const session = (await chat.sessions.create({ owner: ADA, title: 'Try a system' })).id;
  // the agent has loaded the fn (a search finds it by its description), in Full access
  await store.table('sessions').update(session, { fnMode: 'full', tools: [FN] });
  provider.script(calls([['hub__chat_instances', { system: 'fs', instances: ['sandbox'], why: 'You asked to try it somewhere safe.' }]]), says('Using the sandbox.'));
  const sent = await chat.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Ask me which machines (instances) of fs this chat should use, then make a test file somewhere safe.' }], client: CLIENT });
  let approval: Approval | undefined;
  await until('the card', async () => {
    const run = await runOf(sent.turn);
    approval = run === undefined ? undefined : (await store.table('approvals').find({ where: { run: run.id, status: 'pending' }, limit: 1 })).items[0];
    return approval !== undefined;
  });
  if (approval === undefined) throw new Error('no card');
  return { session, turn: sent.turn, approval };
}

describe('a fleet\'s instances in a chat', () => {
  it('shows the agent each instance\'s description and roots, and tells it to ask the person when the chat has not chosen', async () => {
    const { turn, approval } = await askedToChoose();
    // the person declines: the chat keeps no choice, and the agent's next step reads why
    await running.services.execution.policies.answer(approval.id, { by: ADA, approve: false, remember: 'once' });
    await until('the turn to settle', async () => (await running.services.store.table('turns').get(turn))?.status !== 'running');
    expect(asked('<instance name="main" chat="on">')).toBe(true);
    expect(asked('Runs on desk-pc.')).toBe(true);
    expect(asked('A throwaway folder for trying things.')).toBe(true);
    expect(asked('<root name="test" path="/srv/sandbox/test" writable="yes" />')).toBe(true);
    expect(asked('<root name="harness" path="/home/ada/harness" writable="no" />')).toBe(true);
    expect(asked("This chat hasn't chosen which of these machines to use. Never pick one yourself")).toBe(true);
  });

  it('always asks the person on a card, even in Full access, and what they tick becomes the chat\'s choice', async () => {
    const { store, execution } = running.services;
    const { session, turn, approval } = await askedToChoose();
    expect(approval.preview?.title).toBe('Use fs on sandbox in this chat?');
    const text = (approval.preview?.parts ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    expect(text).toContain('**sandbox** (proposed): A throwaway folder for trying things.');
    expect(text).toContain('"test" /srv/sandbox/test (writable)');
    expect(text).toContain('**main**: On desk-pc, roots: "harness" /home/ada/harness (read-only).');
    expect(approval.ask).toMatchObject({ into: 'instances' });
    await execution.policies.answer(approval.id, { by: ADA, approve: true, remember: 'once', answer: [SANDBOX] });
    await until('the turn to settle', async () => (await store.table('turns').get(turn))?.status !== 'running');
    const run = await runOf(turn);
    expect(run?.outcome?.status === 'done' ? ChatInstancesResult.parse(run.outcome.result) : run?.outcome).toEqual({ system: 'fs', instances: ['sandbox'] });
    expect((await store.table('sessions').get(session))?.instances).toEqual({ fs: ['sandbox'] });
    // its calls go there now, and main is refused
    expect(await running.services.link.instances.route({ system: FS, args: {}, session })).toEqual({ instance: { system: FS, instance: 'sandbox' } });
    expect(await running.services.link.instances.route({ system: FS, args: {}, session, on: MAIN })).toMatchObject({ invalid: { source: 'validation' } });
  });

  it('sets and clears the choice from the chat\'s settings, and lists the instances with it in the composer\'s capabilities', async () => {
    const { chat, store } = running.services;
    const session = (await chat.sessions.create({ owner: ADA, title: 'Settings' })).id;
    const user = UserView.parse({ id: ADA, kind: 'user', name: 'Ada', email: 'ada@example.com', role: 'admin' });
    const listed = async () => (await capabilities(running.services, user, session)).systems.find((s) => s.name === 'fs')?.instances?.map((i) => [i.name, i.on, i.description]);
    expect(await listed()).toEqual([
      ['main', true, 'On desk-pc, roots: "harness" /home/ada/harness (read-only).'],
      ['sandbox', true, 'A throwaway folder for trying things.'],
    ]);
    await chat.sessions.update(session, { instances: { [FS]: [MAIN] } }, ADA);
    expect((await store.table('sessions').get(session))?.instances).toEqual({ fs: ['main'] });
    expect((await listed())?.map(([name, on]) => [name, on])).toEqual([['main', true], ['sandbox', false]]);
    await chat.sessions.update(session, { instances: { [FS]: null } }, ADA);
    expect((await store.table('sessions').get(session))?.instances).toBeUndefined();
  });
});
