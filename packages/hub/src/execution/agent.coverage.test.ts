/**
 * The agent loop's less travelled paths, over the execution rig: the runs a hub waits on (and what an update may hand
 * over or adopt), agents having no undo of their own, a media service that fails, an answer that isn't text or an object,
 * reasoning streamed by an agent outside a chat, and a session's chat that is gone mid-turn.
 */
import { agent, fn, g, system } from '@fnloom/sdk';
import { ActorId, MessageId, RunId, TurnId, type Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_KIND, type AgentKind, type RunInput } from './index.ts';
import { AGENT, ALICE, calls, executionRig, says, SESSION, until, type ExecutionRig } from './testing.ts';

const readDef = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });
const files = system('fs', { description: 'Files.' }).with({ fns: { read: readDef } });
const helper = agent({ description: 'Helps.', args: g.obj({}), returns: g.text(), instructions: 'Be helpful.', tools: [files.fns.read], maxIterations: 4 });
const counter = agent({ description: 'Counts.', args: g.obj({}), returns: g.num(), instructions: 'Count.' });

let rig: ExecutionRig | undefined;
afterEach(async () => { await rig?.module.stop(); rig = undefined; });

async function started(options: Parameters<typeof executionRig>[0] = {}): Promise<ExecutionRig> {
  const r = await executionRig(options);
  rig = r;
  r.catalog.add('fs', 'read', readDef);
  r.catalog.add('tools', 'helper', helper);
  r.catalog.add('tools', 'counter', counter);
  await r.module.start();
  return r;
}

function agentInput(turn: Turn, fnName: RunInput['fn'] = 'tools/helper'): RunInput & { kind: AgentKind } {
  return {
    kind: AGENT_KIND, fn: fnName, args: {}, turn: turn.id, key: 'answer', actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [],
    ...(turn.session === undefined ? {} : { session: turn.session }),
  };
}

describe('the agent runs a hub waits on', () => {
  it('lists a run waiting for its tools; with one hub nothing is handed over, and a run waited on here is not adopted again', async () => {
    const r = await started();
    const fs = r.connect('fs');
    let finish: (() => void) | undefined;
    fs.behaviour.run = () => new Promise((resolve) => { finish = () => { resolve({ status: 'done', result: 'hello' }); }; });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'Read a.txt' });
    r.provider.script(calls([['fs__read', { path: 'a.txt' }]]), says('It says hello.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await until(() => r.module.agents.awaitingHere().includes(run), 'the agent waiting for its tool');

    // no other hub: nothing to hand over to
    expect(await r.module.agents.handOver(run, 'boot_other')).toBe(false);
    // waited on here already
    expect(await r.module.agents.adopt(run)).toBe(false);
    // not a waiting agent run
    expect(await r.module.agents.adopt(RunId.parse('run_nothing'))).toBe(false);
    await r.module.agents.adoptOwn();
    expect(r.module.agents.awaitingHere()).toEqual([run]);

    await until(() => finish !== undefined, 'the tool run started');
    finish?.();
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'It says hello.' });
    expect(r.module.agents.awaitingHere()).toEqual([]);
  });
});

describe('an agent\'s undo', () => {
  it('is gone: its tool runs are undone one by one', async () => {
    const r = await started();
    expect(await r.module.agents.undo()).toEqual({ status: 'gone' });
  });
});

describe('a media service that fails', () => {
  it('leaves the conversation as kept, says so, and the agent answers', async () => {
    const r = await started({ media: { expand: () => Promise.reject(new Error('media is down')) } });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'Hello?' });
    r.provider.script(says('Hi.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Hi.' });
    expect(r.records.find((record) => record.msg === 'agent.media-failed')).toMatchObject({ level: 'warn', model: 'test-model' });
    expect(r.provider.requests[0]?.messages.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('Hello?'))).toBe(true);
  });
});

describe('an agent whose answer is a number', () => {
  it('asks for it wrapped and reads it back unwrapped', async () => {
    const r = await started();
    const turn = await r.turn();
    r.provider.script(says('{"result": 42}'));
    const { run } = await r.module.agents.start(agentInput(turn, 'tools/counter'));
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 42 });
    expect(r.provider.requests[0]?.responseFormat).toBeDefined();
  });
});

describe('a message that took over from unanswered ones in a shared chat', () => {
  it('tells the model who wrote each one it covers, and who wrote the new one, and asks it to answer them all', async () => {
    const r = await started();
    const BOB = ActorId.parse('act_bob');
    await r.store.table('actors').insert({ id: ALICE, kind: 'user', name: 'Alice', about: '', email: 'alice@example.com', role: 'admin', createdAt: 0, disabled: false });
    await r.store.table('actors').insert({ id: BOB, kind: 'user', name: 'Bob "B"', about: '', email: 'bob@example.com', role: 'member', createdAt: 0, disabled: false });
    await r.session({
      participants: [
        { actor: ALICE, role: 'owner', notify: 'all', joinedAt: 0 }, { actor: BOB, role: 'member', notify: 'all', joinedAt: 0 }, { actor: AGENT, role: 'agent', notify: 'none', joinedAt: 0 },
      ],
    });
    const earlier = MessageId.parse('msg_bob_1');
    await r.store.table('messages').insert({
      id: earlier, session: SESSION, turn: TurnId.parse('trn_bob'), author: BOB, role: 'user', parts: [{ type: 'text', text: 'Where is the <map>?' }], runs: [], status: 'done', replyAll: false, answerers: [AGENT], createdAt: 0,
    });
    const turn = await r.turn({ session: SESSION, text: 'And the key?' });
    await r.store.table('messages').update(present(turn.message), { covers: [earlier, MessageId.parse('msg_gone')] });
    r.provider.script(says('Both are in the drawer.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Both are in the drawer.' });
    const sent = JSON.stringify(r.provider.requests[0]?.messages);
    expect(sent).toContain('<unanswered note=');
    expect(sent).toContain('from=\\"Bob &quot;B&quot;\\" email=\\"bob@example.com\\"');
    expect(sent).toContain('Where is the &lt;map&gt;?');
    expect(sent).toContain('<from name=\\"Alice\\" email=\\"alice@example.com\\" />');
  });
});

/** A value a test has just made. */
function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('nothing there');
  return value;
}

describe('an agent outside a chat that reasons', () => {
  it('streams its reasoning on its run, each part once', async () => {
    const r = await started();
    const turn = await r.turn();
    r.provider.script([
      { reasoning: { content: 'Let me' } }, { reasoning: { content: ' think.' } }, { content: 'Done.' },
      { finishReason: 'stop', usage: { text: { input: 10, output: 5 }, cost: 0.001 } },
    ]);
    const { run } = await r.module.agents.start(agentInput(turn));
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Done.' });
    const reasoning = r.bus.of('run.update').filter((event) => event.run === run && event.update.type === 'stream').flatMap((event) => ('reasoning' in event.update && event.update.reasoning !== undefined ? [event.update.reasoning] : []));
    expect(reasoning.join('')).toBe('Let me think.');
  });
});

describe('a chat deleted while its agent answers', () => {
  it('fails the run rather than writing to a chat that is gone', async () => {
    const r = await started();
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'Hello?' });
    r.provider.script(async () => { await r.store.table('sessions').remove(SESSION); return says('Hi.'); });
    const { run } = await r.module.agents.start(agentInput(turn));
    const settled = await r.module.runs.wait(run);
    expect(settled.status).toBe('failed');
    expect(JSON.stringify(settled)).toContain(`no session ${SESSION}`);
  });
});
