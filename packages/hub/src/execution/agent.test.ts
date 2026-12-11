import { agent, fn, g, system } from '@fnloom/sdk';
import { CHAT_SETTINGS_POLICY_OPTION, MAIN_INSTANCE, MessageId, RunId, TurnId, type LlmMessage, SystemName, type ProposedRun, type Run, type RunSettled, type TableReading, type Turn } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backgroundReply, backgroundResult, INTERRUPTED, RunConversation, settledReply, stateOf } from './agent.ts';
import { AGENT_KIND, type AgentKind, type RunInput } from './index.ts';
import { agentActorId } from '../chat/support.ts';
import { CITATION_RULE, CITATIONS_CHANGED_TAG, CITATIONS_ON, citeIdLine } from '../chat/cite-rule.ts';
import { AGENT, ALICE, calls, executionRig, OPEN_LIMITS, says, SESSION, testSettings, until, type ExecutionRig } from './testing.ts';

/** The helper agent's own actor: the caller of its tools and the author of its follow-ups. */
const HELPER = agentActorId('tools/helper');

/** A run a person watches, reading five rows of a table. */
const SHOWN: TableReading = { rows: 5, watched: true };

const files = system('fs', { description: 'Files.' }).with({
  fns: {
    read: fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] }),
    write: fn({ description: 'Write a file.', args: g.obj({ path: g.text(), text: g.text() }), returns: g.bool() }),
  },
});
const helper = agent({ description: 'Helps.', args: g.obj({}), returns: g.text(), instructions: 'Be helpful.', tools: [files.fns.read, files.fns.write], maxIterations: 4 });
/** A system's agent whose answer its system checks (`validate.output`); the fake system answers the hook. */
const checked = agent({
  description: 'Names a title.', args: g.obj({}), returns: g.obj({ title: g.text() }), instructions: 'Name a title.',
  validate: { output: () => ({ ok: true }) },
});
const summarizer = agent({
  description: 'Summarizes a topic.', args: g.obj({ topic: g.text() }), returns: g.obj({ title: g.text(), points: g.list(g.text()) }),
  instructions: 'Summarize {{args.topic}}.',
});

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

async function started(options: Parameters<typeof executionRig>[0] = {}): Promise<ExecutionRig> {
  rig = await executionRig(options);
  rig.catalog.add('fs', 'read', readDef);
  rig.catalog.add('fs', 'write', writeDef);
  rig.catalog.add('tools', 'helper', helper);
  rig.catalog.add('tools', 'summarize', summarizer);
  rig.catalog.add('tools', 'checked', checked);
  await rig.module.start();
  return rig;
}
const readDef = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });
const writeDef = fn({ description: 'Write a file.', args: g.obj({ path: g.text(), text: g.text() }), returns: g.bool() });

/** A transcript message's text (its parts' JSON when it has parts). */
function textOf(content: LlmMessage['content'] | undefined): string {
  return typeof content === 'string' ? content : JSON.stringify(content);
}

function agentInput(turn: Turn, fnName: RunInput['fn'] = 'tools/helper', args: RunInput['args'] = {}): RunInput & { kind: AgentKind } {
  return {
    kind: AGENT_KIND, fn: fnName, args, turn: turn.id, key: 'answer', actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [],
    ...(turn.session === undefined ? {} : { session: turn.session }),
  };
}

async function runTo(r: ExecutionRig, run: RunId): Promise<{ settled: RunSettled; row: Run }> {
  const settled = await r.module.runs.wait(run);
  const row = await r.module.runs.get(run);
  if (row === undefined) throw new Error('no run');
  return { settled, row };
}

describe('a session agent', () => {
  it('answers through a tool call: the call becomes a run, and the next iteration continues from the transcript', async () => {
    const r = await started();
    const fs = r.connect('fs');
    fs.behaviour.run = () => Promise.resolve({ status: 'done', result: 'hello from a.txt' });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'What is in a.txt?' });
    r.provider.script(calls([['fs__read', { path: 'a.txt' }]]), says('It says hello.'));

    const { run } = await r.module.agents.start(agentInput(turn));
    const { settled, row } = await runTo(r, run);

    expect(settled).toEqual({ status: 'done', result: 'It says hello.' });
    expect(fs.requests).toHaveLength(1);
    expect(fs.requests[0]).toMatchObject({ fn: 'read', args: { path: 'a.txt' }, run: { parent: run, caller: HELPER } });
    const session = await r.store.table('sessions').get(SESSION);
    expect(session?.transcript.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(session?.transcript[0]?.content).toBe('What is in a.txt?');
    expect(session?.transcript[2]).toMatchObject({ role: 'tool', content: 'hello from a.txt', toolCallId: 'call_1' });
    expect(r.provider.requests[1]?.messages.find((m) => m.role === 'tool')).toMatchObject({ content: 'hello from a.txt' });
    expect(r.provider.requests[0]?.messages[0]).toMatchObject({ role: 'system' });
    expect(r.provider.requests[0]?.tools?.map((t) => t.name).sort()).toEqual(['fs__read', 'fs__write']);
    // the session keys the prompt cache on every call of the conversation (OpenAI's `prompt_cache_key`, aeye's cache-aware estimate)
    expect(r.provider.requests.map((request) => request.cacheKey)).toEqual([SESSION, SESSION]);

    const child = (await r.store.table('runs').find({ where: { parent: run }, limit: 10 })).items[0];
    expect(child).toMatchObject({ fn: 'fs/read', key: '0:call_1', toolCallId: 'call_1', status: 'done' });
    expect(child?.llmCall).toBeDefined();

    expect(r.chat.begun).toHaveLength(1);
    expect(r.chat.streamed.map((s) => s.text).join('')).toBe('It says hello.');
    expect(r.chat.finished).toEqual([{ message: r.chat.begun[0]?.id, parts: [{ type: 'text', text: 'It says hello.' }], status: 'done' }]);
    expect(r.chat.settled).toEqual([{ turn: turn.id, status: 'done' }]);

    const interactions = (await r.store.table('llmInteractions').find({ where: { run }, order: [['iteration', 'asc']], limit: 10 })).items;
    expect(interactions.map((i) => [i.iteration, i.status, i.model])).toEqual([[0, 'done', 'test-model'], [1, 'done', 'test-model']]);
    // each call keeps what its prompt held: build 1's prompt (plain), within the model's window
    expect(interactions.map((i) => [i.selection?.contextor, i.selection?.mode])).toEqual([['plain', 'tools'], ['plain', 'tools']]);
    expect(interactions[0]?.response?.toolCalls?.[0]).toMatchObject({ name: 'fs__read' });
    expect(interactions[1]?.response?.content).toBe('It says hello.');
    expect(row.cost).toBeCloseTo(0.003);
    expect((await r.store.table('turns').get(turn.id))?.cost).toBeCloseTo(0.003);
    expect((await r.store.table('ledger').find({ where: { run }, limit: 10 })).items).toHaveLength(2);
    expect(stateOf(row)).toMatchObject({ iteration: 1, pending: [], seeded: true });
  });

  it('sends the chat’s own instructions on the person’s message in a <chat_instructions> block, never in the system prompt, and records it on the message', async () => {
    const r = await started();
    await r.session();
    await r.store.table('sessions').update(SESSION, { instructions: 'Answer like a pirate.' });
    const turn = await r.turn({ session: SESSION, text: 'Hi' });
    r.provider.script(says('Arr.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await runTo(r, run);
    const system = JSON.stringify(r.provider.requests[0]?.messages[0]);
    expect(system).toContain('Be helpful.');
    expect(system).not.toContain('pirate');
    const session = await r.store.table('sessions').get(SESSION);
    const first = textOf(session?.transcript[0]?.content);
    expect(first).toMatch(/^<chat_instructions note="[^"]+">\nAnswer like a pirate\.\n<\/chat_instructions>\n\nHi$/);
    expect(session?.instructionsTold).toEqual({ text: 'Answer like a pirate.' });
    // the message says what went into it: the chat can list it under "+1 hidden"
    const message = turn.message === undefined ? undefined : await r.store.table('messages').get(turn.message);
    expect(message?.parts.filter((part) => part.type === 'told')).toEqual([{ type: 'told', kind: 'instructions', title: 'Chat instructions', text: first.slice(0, first.indexOf('\n\nHi')) }]);
  });

  it('tells the instructions once, again when they change, and that they are gone when removed', async () => {
    const r = await started();
    await r.session();
    await r.store.table('sessions').update(SESSION, { instructions: 'Be brief.' });
    const say = async (text: string): Promise<string> => {
      const turn = await r.turn({ session: SESSION, text });
      r.provider.script(says('ok'));
      const { run } = await r.module.agents.start(agentInput(turn));
      await runTo(r, run);
      const transcript = (await r.store.table('sessions').get(SESSION))?.transcript ?? [];
      return textOf(transcript.filter((m) => m.role === 'user').at(-1)?.content);
    };
    expect(await say('one')).toContain('Be brief.');
    expect(await say('two')).toBe('two');
    await r.store.table('sessions').update(SESSION, { instructions: 'Be thorough.' });
    const changed = await say('three');
    expect(changed).toContain('<chat_instructions changed="true"');
    expect(changed).toContain('Be thorough.');
    const { instructions: _gone, ...rest } = (await r.store.table('sessions').get(SESSION)) ?? await r.session();
    await r.store.table('sessions').put(rest);
    expect(await say('four')).toContain('removed this chat\'s own instructions');
    expect(await say('five')).toBe('five');
  });

  it('tells the model the settings the person changed since their last message, from the chat’s change lines', async () => {
    const r = await started();
    await r.session();
    const at = r.time.now;
    await r.store.table('messages').insert({
      id: MessageId.parse('msg_note_1'), session: SESSION, turn: TurnId.parse('trn_note_1'), author: ALICE, role: 'note', runs: [], status: 'done', replyAll: false, answerers: [], createdAt: at - 1,
      parts: [{ type: 'settings-change', by: ALICE, changes: [{ setting: 'model', label: 'Model', from: 'old-model', to: 'new-model' }, { setting: 'instructions', label: 'Instructions', to: 'Be brief.' }] }],
    });
    const turn = await r.turn({ session: SESSION, text: 'Hi' });
    r.provider.script(says('ok'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await runTo(r, run);
    const first = textOf((await r.store.table('sessions').get(SESSION))?.transcript[0]?.content);
    expect(first).toContain('<settings_changed');
    expect(first).toContain('- Model: old-model → new-model.');
    // the instructions have their own block (none here: the chat has none), never a settings line
    expect(first).not.toContain('Instructions:');
    const message = turn.message === undefined ? undefined : await r.store.table('messages').get(turn.message);
    expect(message?.parts.flatMap((part) => (part.type === 'told' ? [part.kind] : []))).toEqual(['settings']);
  });

  it('asks the model for the chat’s reasoning effort, and keeps an admin’s locked instructions whatever the chat holds', async () => {
    const r = await started();
    await r.session();
    await r.store.table('sessions').update(SESSION, { instructions: 'Answer like a pirate.', reasoning: { effort: 'high', keep: 'drop' } });
    await r.store.table('hubOptions').put({ key: CHAT_SETTINGS_POLICY_OPTION, value: { everyone: { instructions: { default: 'Be brief.', lock: true } }, actors: [] }, setBy: ALICE, updatedAt: 1 });
    const turn = await r.turn({ session: SESSION, text: 'Hi' });
    r.provider.script(says('ok'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await runTo(r, run);
    expect(r.provider.requests[0]?.reason).toEqual({ effort: 'high', context: 'current_turn' });
    const first = textOf((await r.store.table('sessions').get(SESSION))?.transcript[0]?.content);
    expect(first).toContain('Be brief.');
    expect(first).not.toContain('pirate');
  });

  it('previews the request its next step would send, calling no model and keeping nothing', async () => {
    const r = await started();
    await r.session();
    const before = await r.store.table('sessions').get(SESSION);
    const preview = await r.module.agents.preview({ session: before ?? await r.session(), user: ALICE, message: 'Hi there', count: ['one two three'] });
    expect(preview.agent).toBe('tools/helper');
    expect(preview.system).toContain('Be helpful.');
    expect(preview.parts.instructions).toContain('Be helpful.');
    expect(preview.tools.map((tool) => tool.name)).toEqual(['fs__read', 'fs__write']);
    expect(preview.tools[0]?.parameters).toMatchObject({ type: 'object' });
    expect(preview.messages.at(-1)).toMatchObject({ role: 'user', content: 'Hi there' });
    expect(preview.counts).toHaveLength(1);
    expect(preview.estimate).toBeGreaterThan(0);
    // no model was called, and the session is as it was
    expect(r.provider.requests).toHaveLength(0);
    expect(await r.store.table('sessions').get(SESSION)).toEqual(before);
  });

  it('with citations on from the start: the rule is in the system prompt, and each tool result starts with its id', async () => {
    const r = await started();
    const fs = r.connect('fs');
    fs.behaviour.run = () => Promise.resolve({ status: 'done', result: 'hello from a.txt' });
    await r.session();
    await r.store.table('sessions').update(SESSION, { citations: true });
    const turn = await r.turn({ session: SESSION, text: 'What is in a.txt?' });
    r.provider.script(calls([['fs__read', { path: 'a.txt' }]]), says('It says hello <cite tool="x" path="">it</cite>.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await runTo(r, run);
    expect(JSON.stringify(r.provider.requests[0]?.messages[0])).toContain(JSON.stringify(CITATION_RULE).slice(1, -1));
    const child = (await r.store.table('runs').find({ where: { parent: run }, limit: 10 })).items[0];
    const session = await r.store.table('sessions').get(SESSION);
    expect(session?.transcript[2]).toMatchObject({ role: 'tool', content: `${citeIdLine(child?.id ?? RunId.parse('run_none'))}\nhello from a.txt` });
    // the first turn records what the prompt says; its message needs no notice
    expect(session?.citationsTold).toEqual({ prompt: true, on: true });
    expect(session?.transcript[0]?.content).toBe('What is in a.txt?');
  });

  it('turned on mid-chat: the next message starts with the rule, once, and the system prompt stays as it was', async () => {
    const r = await started();
    await r.session();
    await r.store.table('sessions').update(SESSION, { citationsTold: { prompt: false, on: false }, citations: true });
    const turn = await r.turn({ session: SESSION, text: 'Hi' });
    r.provider.script(says('Hello.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await runTo(r, run);
    const session = await r.store.table('sessions').get(SESSION);
    expect(session?.transcript[0]?.content).toBe(`<${CITATIONS_CHANGED_TAG}>\n${CITATIONS_ON}\n</${CITATIONS_CHANGED_TAG}>\n\nHi`);
    expect(session?.citationsTold).toEqual({ prompt: false, on: true });
    expect(JSON.stringify(r.provider.requests[0]?.messages[0])).not.toContain('<citations>');
  });

  it('answers a tool call it could not start with the reason, and the model can recover', async () => {
    const r = await started();
    r.connect('fs');
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'go' });
    r.provider.script(calls([['fs__read', { path: 3 }]]), calls([['fs__read', { path: 'b' }]]), says('done'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'done' });
    const transcript = (await r.store.table('sessions').get(SESSION))?.transcript ?? [];
    expect(transcript.filter((m) => m.role === 'tool')).toHaveLength(2);
  });

  it('lets core answer args that don\'t fit and ask again in the same job, and records the refusal as an invalid-input run', async () => {
    const r = await started();
    const fs = r.connect('fs');
    fs.behaviour.run = () => Promise.resolve({ status: 'done', result: 'hello' });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'go' });
    r.provider.script(calls([['fs__read', { path: 3 }]]), calls([['fs__read', { path: 'a.txt' }]]), says('It says hello.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'It says hello.' });
    // core told the model in @aeye/schema's words, in the same job: the second call is still the first iteration's
    expect(JSON.stringify(r.provider.requests[1]?.messages)).toContain('Error parsing tool arguments');
    const kids = (await r.store.table('runs').find({ where: { parent: run }, limit: 10 })).items;
    expect(kids.map((kid) => [kid.key, kid.status]).sort()).toEqual([['0:call_1', 'done'], ['0:call_1:refused:0', 'invalid-input']]);
    expect(fs.requests).toHaveLength(1);
  });

  it('records on the run what core repaired in a call (a field sent as a string of its JSON)', async () => {
    const find = fn({ description: 'Find files.', args: g.obj({ filter: g.obj({ ext: g.text() }) }), returns: g.text(), tags: ['read'] });
    const finding = system('fs', { description: 'Files.' }).with({ fns: { find } });
    rig = await executionRig();
    rig.catalog.add('fs', 'find', find);
    rig.catalog.add('tools', 'finder', agent({ description: 'Finds.', args: g.obj({}), returns: g.text(), instructions: 'Find.', tools: [finding.fns.find], maxIterations: 4 }));
    await rig.module.start();
    const r = rig;
    const fs = r.connect('fs');
    fs.behaviour.run = () => Promise.resolve({ status: 'done', result: 'a.md' });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'go' });
    r.provider.script(calls([['fs__find', { filter: '{"ext":"md"}' }]]), says('Found a.md.'));
    const { run } = await r.module.agents.start(agentInput(turn, 'tools/finder'));
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'Found a.md.' });
    const kid = (await r.store.table('runs').find({ where: { parent: run }, limit: 5 })).items[0];
    expect(kid).toMatchObject({ fn: 'fs/find', args: { filter: { ext: 'md' } }, repairs: [{ path: 'filter', repair: 'json-string' }] });
  });

  it('stops a tool call whose arguments run blank (the stream guard) and the model recovers on the next iteration', async () => {
    const r = await started();
    const fs = r.connect('fs');
    fs.behaviour.run = () => Promise.resolve({ status: 'done', result: 'hello' });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'go' });
    const stuck = { id: 'call_1', name: 'fs__read', arguments: '{"path": "a.txt"' };
    const blanks = Array.from({ length: 400 }, () => ({ toolCallArguments: { ...stuck, arguments: (stuck.arguments += ' '.repeat(10)) } }));
    r.provider.script([{ toolCallNamed: { ...stuck } }, ...blanks, { toolCall: { ...stuck } }, { finishReason: 'tool_calls' }], calls([['fs__read', { path: 'a.txt' }]]), says('It says hello.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'It says hello.' });
    // the stuck call never ran; the model read why and called again
    expect(fs.requests).toHaveLength(1);
    expect(JSON.stringify(r.provider.requests[1]?.messages)).toContain('Stopped by the hub: these arguments ran into 2000 blank characters');
  });

  it('asks before a tool that writes, and continues once the person approves', async () => {
    const r = await started();
    r.connect('fs');
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'write it' });
    r.provider.script(calls([['fs__write', { path: 'a', text: 'b' }]]), says('written'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await until(() => r.bus.of('approval').length > 0, 'the approval');
    const approval = r.bus.of('approval')[0]?.approval;
    if (approval === undefined) throw new Error('no approval');
    await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once' });
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'written' });
  });

  it('asks before a write when the person ran the agent directly (!): its tool calls are the agent’s, never the person’s', async () => {
    const r = await started();
    const fs = r.connect('fs');
    await r.session();
    const turn = await r.turn({ session: SESSION, text: '!helper write it' });
    r.provider.script(calls([['fs__write', { path: 'a', text: 'b' }]]), says('written'));
    const { run } = await r.module.agents.start({ ...agentInput(turn), caller: ALICE });
    await until(() => r.bus.of('approval').length > 0, 'the approval');
    expect(fs.requests).toHaveLength(0);
    expect(await r.store.table('actors').get(HELPER)).toMatchObject({ kind: 'agent', fn: 'tools/helper' });
    const approval = r.bus.of('approval')[0]?.approval;
    if (approval === undefined) throw new Error('no approval');
    await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once' });
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'written' });
    expect(fs.requests[0]).toMatchObject({ fn: 'write', run: { caller: HELPER } });
  });

  it('stops waiting on slow tools after the timeout while the person is there, and says they still run', async () => {
    const r = await started({ settings: testSettings({ FNLOOM_TOOL_TIMEOUT: 30 }), active: true });
    r.connect('fs').behaviour.run = () => new Promise(() => undefined);
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'read slowly' });
    r.provider.script(calls([['fs__read', { path: 'big' }]]), says('still going'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'still going' });
    const child = (await r.store.table('runs').find({ where: { parent: run }, limit: 1 })).items[0];
    expect(child?.background).toBe(true);
    expect(r.provider.requests[1]?.messages.find((m) => m.role === 'tool')?.content).toBe(backgroundReply(child?.id ?? RunId.parse('run_x')));
  });

  it('keeps waiting on a slow tool past the timeout while the person is away', async () => {
    const r = await started({ settings: testSettings({ FNLOOM_TOOL_TIMEOUT: 20 }), active: false });
    let release: (o: { status: 'done'; result: string }) => void = () => undefined;
    r.connect('fs').behaviour.run = () => new Promise((resolve) => { release = resolve; });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'read slowly' });
    r.provider.script(calls([['fs__read', { path: 'big' }]]), says('read it all'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await until(async () => (await r.module.runs.get(run))?.status === 'waiting', 'the agent to wait for its tool');
    await new Promise((resolve) => setTimeout(resolve, 80));
    const child = (await r.store.table('runs').find({ where: { parent: run }, limit: 1 })).items[0];
    expect(child?.background).toBe(false);
    expect((await r.module.runs.get(run))?.status).toBe('waiting');
    release({ status: 'done', result: 'all of it' });
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'read it all' });
    expect(r.provider.requests[1]?.messages.find((m) => m.role === 'tool')?.content).toBe('all of it');
  });

  it('puts a background tool run’s result in the transcript when it finishes and wakes the agent to follow up, posting nothing itself', async () => {
    const r = await started();
    const tool: { release?: (o: { status: 'done'; result: string }) => void } = {};
    r.connect('fs').behaviour.run = () => new Promise((resolve) => { tool.release = resolve; });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'first' });
    r.provider.script(calls([['fs__read', { path: 'big' }]]));
    const { run } = await r.module.agents.start(agentInput(turn));
    await until(async () => (await r.module.runs.get(run))?.status === 'waiting', 'the agent to wait for its tool');
    await r.module.agents.interrupt(run);
    await runTo(r, run);
    const child = (await r.store.table('runs').find({ where: { parent: run }, limit: 1 })).items[0];
    if (child === undefined) throw new Error('no tool run');
    expect(child.background).toBe(true);
    const [finished, tracked] = [r.chat.finished.length, r.chat.tracked.length];
    await until(() => tool.release !== undefined, 'the tool run to reach its system');
    tool.release?.({ status: 'done', result: 'the big file' });
    await until(() => r.chat.followUps.length > 0, 'the agent to be woken');
    expect(r.chat.followUps).toEqual([{ turn: turn.id, agent: HELPER }]);
    const transcript = (await r.store.table('sessions').get(SESSION))?.transcript ?? [];
    const note = transcript.at(-1);
    expect(note).toEqual({ role: 'user', content: backgroundResult(child, { status: 'done', result: 'the big file' }, SHOWN) });
    expect(note?.content).toContain('<background-result fn="fs/read" status="done">\nthe big file\n</background-result>');
    expect(note?.content).not.toContain(child.id);
    expect([r.chat.finished.length, r.chat.tracked.length]).toEqual([finished, tracked]);
  });

  it.each([
    { approve: true, outcome: 'approved', says: '1' },
    { approve: false, outcome: 'declined', says: 'Declined by the approver: not that table' },
  ])('tells the agent how a write its tool proposed ended ($outcome) once the person answers, after its call returned', async ({ approve, outcome, says: reply }) => {
    const r = await started();
    const fs = r.connect('fs');
    const seen: { proposed?: ProposedRun } = {};
    fs.behaviour.run = async (request) => {
      if (request.fn === 'write') return { status: 'done', result: 1 };
      seen.proposed = await r.module.runs.propose({
        fn: 'write', args: { path: 'b', text: 'x' }, key: 'p1', parent: request.run.id, approver: 'person',
        preview: { title: 'Write b', parts: [], irreversible: false }, system: SystemName.parse('fs'), instance: MAIN_INSTANCE,
      });
      return { status: 'done', result: 'waiting for approval' };
    };
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'write b' });
    r.provider.script(calls([['fs__read', { path: 'b' }]]), says('It waits for your approval.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'It waits for your approval.' });
    expect(r.chat.followUps).toEqual([]);
    const proposed = seen.proposed;
    if (proposed === undefined) throw new Error('nothing was proposed');
    await r.module.policies.answer(proposed.approval, { by: ALICE, approve, remember: 'once', ...(approve ? {} : { reason: 'not that table' }) });
    await until(() => r.chat.followUps.length > 0, 'the agent to be woken');
    expect(r.chat.followUps).toEqual([{ turn: turn.id, agent: HELPER }]);
    const note = (await r.store.table('sessions').get(SESSION))?.transcript.at(-1);
    expect(note?.role).toBe('user');
    expect(note?.content).toContain(`<approval-result fn="fs/write" outcome="${outcome}">\n${reply}\n</approval-result>`);
  });

  it('hands over to a new message: tool calls go to the background and the run ends', async () => {
    const r = await started();
    r.connect('fs').behaviour.run = () => new Promise(() => undefined);
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'first' });
    r.provider.script(calls([['fs__read', { path: 'big' }]]));
    const { run } = await r.module.agents.start(agentInput(turn));
    await until(async () => (await r.module.runs.get(run))?.status === 'waiting', 'the agent to wait for its tool');
    await r.module.agents.interrupt(run);
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: INTERRUPTED });
    const transcript = (await r.store.table('sessions').get(SESSION))?.transcript ?? [];
    expect(transcript.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(transcript[2]?.content).toMatch(/^Running in the background as run /);
    // the chat says nothing about it: its answer keeps what it had, marked as taken over, with no note
    expect(r.chat.finished.at(-1)).toMatchObject({ parts: [], status: 'done', takenOver: true });
    expect(JSON.stringify(r.chat.finished)).not.toContain('carrying on');
  });

  it('cancels its tool runs and its answer when cancelled', async () => {
    const r = await started();
    const fs = r.connect('fs');
    let release: (o: { status: 'cancelled' }) => void = () => undefined;
    fs.behaviour.run = () => new Promise((resolve) => { release = resolve; });
    fs.behaviour.control = () => { release({ status: 'cancelled' }); return { accepted: true }; };
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'go' });
    r.provider.script(calls([['fs__read', { path: 'big' }]]));
    const { run } = await r.module.agents.start(agentInput(turn));
    await until(async () => (await r.module.runs.get(run))?.status === 'waiting' && fs.requests.length === 1, 'the agent to wait on its tool');
    expect(await r.module.runs.cancel(run, ALICE)).toEqual({ accepted: true });
    expect((await runTo(r, run)).settled).toEqual({ status: 'cancelled' });
    const child = (await r.store.table('runs').find({ where: { parent: run }, limit: 1 })).items[0];
    await until(async () => (await r.module.runs.get(child?.id ?? RunId.parse('run_x')))?.status === 'cancelled', 'the tool run to cancel');
    expect(r.chat.finished[0]?.status).toBe('failed');
    expect(r.chat.settled).toEqual([{ turn: turn.id, status: 'cancelled' }]);
  });

  it('pauses between iterations and picks up where it was on resume', async () => {
    const r = await started();
    const fs = r.connect('fs');
    let release: (o: { status: 'done'; result: string }) => void = () => undefined;
    fs.behaviour.run = () => new Promise((resolve) => { release = resolve; });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'go' });
    r.provider.script(calls([['fs__read', { path: 'a' }]]), says('resumed fine'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await until(async () => (await r.module.runs.get(run))?.status === 'waiting' && fs.requests.length === 1, 'the agent to wait on its tool');
    r.catalog.set('tools/helper', { decl: { ...helperDecl(r), operations: { cancel: true, pause: true, undo: false, background: false } } });
    await r.store.table('runs').update(run, { allowed: { cancel: true, pause: true, background: false } });
    expect(await r.module.runs.pause(run, ALICE)).toEqual({ accepted: true });
    expect((await r.module.runs.get(run))?.status).toBe('paused');
    release({ status: 'done', result: 'the text' });
    await r.module.runs.resume(run, ALICE);
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'resumed fine' });
    expect(r.provider.requests[1]?.messages.find((m) => m.role === 'tool')).toMatchObject({ content: 'the text' });
  });

  it('fails when a budget would go over, telling the person', async () => {
    const r = await started();
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'go', limits: { priority: 'interactive', priorityFrom: { default: 'hub' }, turn: { cost: 0, time: 600_000 }, budgets: [] } });
    r.provider.script(says('never sent'));
    const { run } = await r.module.agents.start(agentInput(turn));
    const { settled } = await runTo(r, run);
    if (settled.status !== 'failed') throw new Error('expected a failure');
    expect(settled.error.message).toContain("this message's budget");
    expect(r.provider.requests).toHaveLength(0);
    expect(r.chat.finished[0]).toMatchObject({ status: 'failed' });
    expect(r.chat.settled).toEqual([{ turn: turn.id, status: 'failed' }]);
  });

  it('stops after its iteration limit', async () => {
    const r = await started();
    r.connect('fs');
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'loop' });
    r.provider.script(...[1, 2, 3, 4].map((i) => calls([['fs__read', { path: `f${i}` }]])));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect((await runTo(r, run)).settled).toMatchObject({ status: 'failed', error: { code: 'max-iterations' } });
  });

  it('continues the same run after its iteration limit: a fresh budget, the transcript kept, the answer in a new message', async () => {
    const r = await started();
    r.connect('fs');
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'loop' });
    r.provider.script(...[1, 2, 3, 4].map((i) => calls([['fs__read', { path: `f${i}` }]])), says('found it'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect((await runTo(r, run)).settled).toMatchObject({ status: 'failed', error: { code: 'max-iterations' } });
    await r.module.agents.continue(run, ALICE);
    const { settled, row } = await runTo(r, run);
    expect(settled).toEqual({ status: 'done', result: 'found it' });
    // the last iteration's call was answered before it stopped, and the model reads the whole conversation so far
    expect(r.provider.requests).toHaveLength(5);
    expect(r.provider.requests[4]?.messages.filter((m) => m.role === 'tool')).toHaveLength(4);
    expect(stateOf(row)).toMatchObject({ iteration: 4, from: 4, failures: 0 });
    const transcript = (await r.store.table('sessions').get(SESSION))?.transcript ?? [];
    expect(transcript.filter((m) => m.role === 'user')).toHaveLength(1);
    expect(transcript.at(-1)).toMatchObject({ role: 'assistant', content: 'found it' });
    // the stopped message keeps saying why; the answer goes in a new one
    expect(r.chat.finished.map((f) => f.status)).toEqual(['failed', 'done']);
    expect(new Set(r.chat.finished.map((f) => f.message)).size).toBe(2);
    expect(r.chat.settled).toEqual([{ turn: turn.id, status: 'failed' }, { turn: turn.id, status: 'done' }]);
  });

  it('continues a cancelled run, telling the model its cancelled call was cancelled', async () => {
    const r = await started();
    const fs = r.connect('fs');
    let release: (o: { status: 'cancelled' }) => void = () => undefined;
    fs.behaviour.run = () => new Promise((resolve) => { release = resolve; });
    fs.behaviour.control = () => { release({ status: 'cancelled' }); return { accepted: true }; };
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'go' });
    r.provider.script(calls([['fs__read', { path: 'big' }]]), says('carried on'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await until(async () => (await r.module.runs.get(run))?.status === 'waiting' && fs.requests.length === 1, 'the agent to wait on its tool');
    await r.module.runs.cancel(run, ALICE);
    expect((await runTo(r, run)).settled).toEqual({ status: 'cancelled' });
    const child = (await r.store.table('runs').find({ where: { parent: run }, limit: 1 })).items[0];
    await until(async () => (await r.module.runs.get(child?.id ?? RunId.parse('run_x')))?.status === 'cancelled', 'the tool run to cancel');
    await r.module.agents.continue(run, ALICE);
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'carried on' });
    expect(r.provider.requests[1]?.messages.find((m) => m.role === 'tool')?.content).toBe('The run was cancelled before it finished.');
  });

  it('refuses to continue a run that finished, failed another way, or is still going', async () => {
    const r = await started();
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'hi' });
    r.provider.script(says('hello'));
    const { run } = await r.module.agents.start(agentInput(turn));
    await runTo(r, run);
    await expect(r.module.agents.continue(run, ALICE)).rejects.toThrow(/step limit or was cancelled/);
    await r.store.table('runs').update(run, { status: 'failed', outcome: { status: 'failed', error: { class: 'fatal', message: 'boom', code: 'agent' } } });
    await expect(r.module.agents.continue(run, ALICE)).rejects.toThrow(/step limit or was cancelled/);
    await expect(r.module.agents.continue(RunId.parse('run_none'), ALICE)).rejects.toThrow(/step limit or was cancelled/);
  });
});

describe('an agent that runs out of time', () => {
  it('is stopped by the hub when its turn runs out of time while it waits for a tool: the tool is cancelled and the answer says so', async () => {
    const r = await started();
    const system = r.connect('fs');
    const controls: string[] = [];
    system.behaviour.run = () => new Promise(() => undefined);
    system.behaviour.control = (c) => { controls.push(c.action); return { accepted: true }; };
    await r.session();
    // time enough for the agent to reach its tool call on any store (a database over the network too), then it runs out
    const turn = await r.turn({ session: SESSION, text: 'read it', limits: { ...OPEN_LIMITS, turn: { cost: 1, time: 1_500 } } });
    r.provider.script(calls([['fs__read', { path: 'big' }]]));
    const { run } = await r.module.agents.start(agentInput(turn));
    const { settled, row } = await runTo(r, run);
    expect(settled).toMatchObject({ status: 'failed', error: { class: 'fatal', code: 'timeout' } });
    expect(row.status).toBe('failed');
    const child = async () => (await r.store.table('runs').find({ where: { parent: run }, limit: 1 })).items[0];
    // the tool ignores the cancel, so its own deadline (the same turn's) stops it too
    await until(async () => (await child())?.status === 'failed', 'the tool run to be stopped');
    expect((await child())?.outcome).toMatchObject({ error: { code: 'timeout' } });
    expect(controls).toContain('cancel');
    const answer = r.chat.finished.at(-1);
    expect(answer?.status).toBe('failed');
    expect(answer?.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')).toContain('ran out of its time limit');
  });
});

describe('an agent and fns that change under it', () => {
  it('answers a call to a fn switched off after its tools were offered with the refusal, and carries on', async () => {
    const r = await started();
    const fs = r.connect('fs');
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'read a' });
    r.provider.script(() => { r.catalog.set('fs/read', { disabled: true }); return calls([['fs__read', { path: 'a' }]]); }, says('It is switched off.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'It is switched off.' });
    expect(fs.requests).toEqual([]);
    const tool = (await r.store.table('sessions').get(SESSION))?.transcript.find((m) => m.role === 'tool');
    // the reply names the fn as the model calls it
    expect(tool?.content).toBe('Error: fs__read is turned off.');
    expect(r.provider.requests[1]?.tools?.map((t) => t.name)).toEqual(['fs__write']);
  });

  it('cancels an agent whose iteration still waits for an LLM slot, without ever asking the model', async () => {
    const r = await started({ settings: testSettings({ FNLOOM_LLM_CONCURRENCY: 1 }) });
    let release: () => void = () => undefined;
    const busy = new Promise<void>((resolve) => { release = resolve; });
    r.provider.script(async () => { await busy; return says('{"title":"A","points":[]}'); });
    const first = await r.module.agents.start(agentInput(await r.turn(), 'tools/summarize', { topic: 'a' }));
    await until(() => r.provider.requests.length === 1, 'the first agent to ask the model');
    const second = await r.module.agents.start({ ...agentInput(await r.turn(), 'tools/summarize', { topic: 'b' }), key: 'second' });
    await until(async () => (await r.module.runs.get(second.run))?.status === 'running', 'the second agent to queue its iteration');
    expect(await r.module.runs.cancel(second.run, ALICE)).toEqual({ accepted: true });
    expect((await runTo(r, second.run)).settled).toEqual({ status: 'cancelled' });
    release();
    expect((await runTo(r, first.run)).settled).toEqual({ status: 'done', result: { title: 'A', points: [] } });
    expect(JSON.stringify(r.provider.requests)).not.toContain('Summarize b.');
  });
});

describe('an agent whose tools keep failing', () => {
  it('stops after that many failed rounds in a row', async () => {
    const r = await started({ settings: testSettings({}, { FNLOOM_AGENT_TOOL_FAILURES: 2 }) });
    r.connect('fs').behaviour.run = () => Promise.resolve({ status: 'failed', error: { class: 'caller', message: 'no such file' } });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'read' });
    r.provider.script(calls([['fs__read', { path: 'a' }]]), calls([['fs__read', { path: 'b' }]]), says('never'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect((await runTo(r, run)).settled).toMatchObject({ status: 'failed', error: { code: 'tool-failures' } });
    expect(r.provider.requests).toHaveLength(2);
  });
});

describe('an agent called as a tool', () => {
  it('keeps its own conversation and answers with a structured value', async () => {
    const r = await started();
    const turn = await r.turn();
    r.provider.script([{ content: '{"title":"Cats","points":["soft"]}' }, { finishReason: 'stop', usage: { text: { input: 5, output: 5 }, cost: 0.001 } }]);
    const { run } = await r.module.agents.start(agentInput(turn, 'tools/summarize', { topic: 'cats' }));
    const { settled, row } = await runTo(r, run);
    expect(settled).toEqual({ status: 'done', result: { title: 'Cats', points: ['soft'] } });
    expect(r.provider.requests[0]?.messages[0]?.content).toContain('Summarize cats.');
    expect(stateOf(row).messages?.map((m) => m.role)).toEqual(['assistant']);
    expect(r.chat.begun).toHaveLength(0);
  });
});

describe('a system agent with an output hook', () => {
  it('sends a refused answer back to the model with why, and keeps the one its system accepts', async () => {
    const r = await started();
    const tools = r.connect('tools');
    tools.behaviour.validate = (request) => (request.phase === 'output' && request.attempt === 1 ? { ok: false, action: 'retry', reason: 'Name a real title.' } : { ok: true });
    const turn = await r.turn();
    r.provider.script([{ content: '{"title":""}' }, { finishReason: 'stop', usage: { text: { input: 5, output: 5 }, cost: 0.001 } }], [{ content: '{"title":"Cats"}' }, { finishReason: 'stop', usage: { text: { input: 5, output: 5 }, cost: 0.001 } }]);
    const { run } = await r.module.agents.start(agentInput(turn, 'tools/checked'));
    const { settled, row } = await runTo(r, run);
    expect(settled).toEqual({ status: 'done', result: { title: 'Cats' } });
    expect(tools.validations).toMatchObject([{ phase: 'output', fn: 'checked', result: { title: '' }, attempt: 1 }, { phase: 'output', result: { title: 'Cats' }, attempt: 2 }]);
    expect(stateOf(row).messages?.map((m) => m.role)).toEqual(['assistant', 'user', 'assistant']);
    expect(stateOf(row).messages?.[1]?.content).toBe('Your answer was not accepted: Name a real title.');
  });

  it('fails the run when its system says stop', async () => {
    const r = await started();
    r.connect('tools').behaviour.validate = () => ({ ok: false, action: 'stop', reason: 'No titles today.' });
    const turn = await r.turn();
    r.provider.script([{ content: '{"title":"Cats"}' }, { finishReason: 'stop', usage: { text: { input: 5, output: 5 }, cost: 0.001 } }]);
    const { run } = await r.module.agents.start(agentInput(turn, 'tools/checked'));
    const { settled } = await runTo(r, run);
    expect(settled).toMatchObject({ status: 'failed', error: { message: 'No titles today.', code: 'output-refused' } });
  });
});

describe('agent loop pieces', () => {
  it('reads settled tool runs the way the model should', () => {
    expect(settledReply({ status: 'done', result: { a: 1 } }, SHOWN)).toBe('{"a":1}');
    expect(settledReply({ status: 'done', result: 'text' }, SHOWN)).toBe('text');
    expect(settledReply({ status: 'failed', error: { class: 'caller', message: 'nope' } }, SHOWN)).toBe('Error: nope');
    expect(settledReply({ status: 'cancelled' }, SHOWN)).toMatch(/cancelled/);
    // a table result is drawn for the person: the model reads its summary and the first rows
    const table = { columns: [{ name: 'n', kind: 'integer', nullable: false }], rows: [[1], [2], [3]], offset: 0, truncated: false, sort: [] };
    expect(JSON.parse(settledReply({ status: 'done', result: table }, { rows: 2, watched: true }))).toEqual({ summary: 'A table of 3 rows, shown to the person', columns: ['n'], rows: [[1], [2]], more: 1 });
    // nobody watching (a nested agent, a background or scheduled run): never "shown to the person", and more rows to answer from
    const headless: unknown = JSON.parse(settledReply({ status: 'done', result: table }, { rows: 2, watched: false }));
    expect(headless).toEqual({
      summary: 'A table of 3 rows. Nobody is watching this run, so no one sees them: answer from the first 2, and say the answer covers only those',
      columns: ['n'], rows: [[1], [2]], more: 1,
      partial: 'Partial: rows 1–2 of 3 are here; 1 row was left out. To get the rest, run it again narrower. Don\'t state what the left-out part says.',
    });
    expect(JSON.parse(settledReply({ status: 'done', result: table }, { rows: 50, watched: false }))).toMatchObject({ summary: 'A table of 3 rows. Nobody is watching this run, so no one sees them: answer from them', more: 0 });
  });

  it('answers tool calls right after their assistant message, before later user messages', async () => {
    const conversation = new RunConversation([{ role: 'user', content: 'a' }, { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 't', arguments: '{}' }] }]);
    await conversation.append([{ role: 'user', content: 'b' }]);
    await conversation.answer(1, [{ role: 'tool', toolCallId: '1', content: 'r' }]);
    expect((await conversation.messages()).map((m) => m.content)).toEqual(['a', '', 'r', 'b']);
  });
});

/** The tool replies in the session's transcript (call ids repeat across iterations: one entry per reply). */
async function toolReplies(r: ExecutionRig): Promise<Array<{ id: string | undefined; content: LlmMessage['content'] }>> {
  const transcript = (await r.store.table('sessions').get(SESSION))?.transcript ?? [];
  return transcript.filter((m) => m.role === 'tool').map((m) => ({ id: m.toolCallId, content: m.content }));
}

/** Every assistant message's calls answered right after it, before the next assistant or user message. */
async function noOpenCalls(r: ExecutionRig): Promise<boolean> {
  const transcript = (await r.store.table('sessions').get(SESSION))?.transcript ?? [];
  let open = new Set<string>();
  for (const message of transcript) {
    if (message.role === 'tool') {
      if (message.toolCallId === undefined || !open.delete(message.toolCallId)) return false;
      continue;
    }
    if (open.size > 0) return false;
    if (message.role === 'assistant') open = new Set((message.toolCalls ?? []).map((call) => call.id));
  }
  return open.size === 0;
}

describe('an agent run that stops while its calls wait (no call is left without a reply)', () => {
  it("at its iteration limit: the last calls' real results are written first, nothing stays pending, and Continue carries on", async () => {
    const r = await started();
    const fs = r.connect('fs');
    fs.behaviour.run = (request) => Promise.resolve({ status: 'done', result: `text of ${JSON.stringify(request.args)}` });
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'loop' });
    r.provider.script(...[1, 2, 3, 4].map((i) => calls([['fs__read', { path: `f${i}` }]])), says('found it'));
    const { run } = await r.module.agents.start(agentInput(turn));
    const { settled, row } = await runTo(r, run);
    expect(settled).toMatchObject({ status: 'failed', error: { code: 'max-iterations' } });
    expect(fs.requests).toHaveLength(4);
    expect((await toolReplies(r)).map((reply) => reply.content)).toEqual([1, 2, 3, 4].map((i) => `text of {"path":"f${i}"}`));
    expect(await noOpenCalls(r)).toBe(true);
    expect(stateOf(row)).toMatchObject({ iteration: 4, pending: [] });
    await r.module.agents.continue(run, ALICE);
    expect((await runTo(r, run)).settled).toEqual({ status: 'done', result: 'found it' });
    expect(r.provider.requests).toHaveLength(5);
    expect(r.provider.requests[4]?.messages.filter((m) => m.role === 'tool')).toHaveLength(4);
    expect(await toolReplies(r)).toHaveLength(4);
  });

  it('when the store fails while writing a reply: the turn fails, and the call is answered once, with its real result', async () => {
    const r = await started();
    r.connect('fs').behaviour.run = () => Promise.resolve({ status: 'done', result: 'hello' });
    // an earlier exchange: undo of the failed turn cuts the transcript back to here (`Turn.start`)
    const earlier: LlmMessage[] = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello there' }];
    await r.session({ transcript: earlier });
    const turn = await r.turn({ session: SESSION, text: 'read a' });
    r.provider.script(calls([['fs__read', { path: 'a' }]]), says('never asked'));
    // the first transcript write that holds a tool reply fails, as "database is locked" did
    let failed = false;
    const tx = r.store.tx.bind(r.store);
    const bound = (target: object, prop: string | symbol): unknown => {
      const value: unknown = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    };
    vi.spyOn(r.store, 'tx').mockImplementation((fn) => tx((inner) => fn(new Proxy(inner, {
      get(target, prop) {
        if (prop !== 'table') return bound(target, prop);
        return (name: Parameters<typeof target.table>[0]) => {
          if (name !== 'sessions') return target.table(name);
          return new Proxy(target.table('sessions'), {
            get(t, p) {
              if (p !== 'update') return bound(t, p);
              const update = t.update.bind(t);
              return (...args: Parameters<typeof update>) => {
                if (!failed && args[1].transcript?.some((m) => m.role === 'tool') === true) {
                  failed = true;
                  return Promise.reject(new Error('database is locked'));
                }
                return update(...args);
              };
            },
          });
        };
      },
    }))));
    const { run } = await r.module.agents.start(agentInput(turn));
    const { settled, row } = await runTo(r, run);
    expect(failed).toBe(true);
    const locked: unknown = expect.stringContaining('database is locked');
    expect(settled).toMatchObject({ status: 'failed', error: { message: locked } });
    expect(await toolReplies(r)).toEqual([{ id: 'call_1', content: 'hello' }]);
    expect(await noOpenCalls(r)).toBe(true);
    expect(stateOf(row).pending).toEqual([]);
    expect(r.provider.requests).toHaveLength(1);
    // the reply went in among the turn's own messages, so undo (back to the turn's start) takes it out with them
    const transcript = (await r.store.table('sessions').get(SESSION))?.transcript ?? [];
    expect(transcript.slice(0, earlier.length)).toEqual(earlier);
    expect(transcript.slice(earlier.length).map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
  });

  it('when cancelled: the cancelled call gets its reply', async () => {
    const r = await started();
    const fs = r.connect('fs');
    let release: (o: { status: 'cancelled' }) => void = () => undefined;
    fs.behaviour.run = () => new Promise((resolve) => { release = resolve; });
    fs.behaviour.control = () => { release({ status: 'cancelled' }); return { accepted: true }; };
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'go' });
    r.provider.script(calls([['fs__read', { path: 'big' }]]));
    const { run } = await r.module.agents.start(agentInput(turn));
    await until(async () => (await r.module.runs.get(run))?.status === 'waiting' && fs.requests.length === 1, 'the agent to wait on its tool');
    await r.module.runs.cancel(run, ALICE);
    const { row } = await runTo(r, run);
    const cancelled: unknown = expect.stringMatching(/cancelled/);
    expect(await toolReplies(r)).toEqual([{ id: 'call_1', content: cancelled }]);
    expect(await noOpenCalls(r)).toBe(true);
    expect(stateOf(row).pending).toEqual([]);
  });

  it('when its turn runs out of time: the call still running gets a reply saying it has no result', async () => {
    const r = await started();
    r.connect('fs').behaviour.run = () => new Promise(() => undefined);
    await r.session();
    // time enough for the agent to reach its tool call on any store (a database over the network too), then it runs out
    const turn = await r.turn({ session: SESSION, text: 'read it', limits: { ...OPEN_LIMITS, turn: { cost: 1, time: 1_500 } } });
    r.provider.script(calls([['fs__read', { path: 'big' }]]));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect((await runTo(r, run)).settled).toMatchObject({ status: 'failed', error: { code: 'timeout' } });
    await until(async () => (await toolReplies(r)).length > 0, 'the call to be answered');
    const noResult: unknown = expect.stringMatching(/no result/);
    expect(await toolReplies(r)).toEqual([{ id: 'call_1', content: noResult }]);
    expect(await noOpenCalls(r)).toBe(true);
  });
});

function helperDecl(r: ExecutionRig) {
  const record = r.catalog.records.get('tools/helper');
  if (record === undefined) throw new Error('no helper');
  return record.decl;
}
