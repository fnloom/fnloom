/**
 * A chat model call that streams nothing (Phil's chat sat on "Working…" for minutes while a free model sent nothing):
 * the stream guard stops it after the model wait, its record closes as failed (timed out), and the agent tries the
 * step again, saying so ("The model didn't answer in …: trying again in …"); once the setting's tries are spent the
 * run fails saying the model didn't answer and what to do. Meanwhile the run says what it waits on, so the chat never
 * shows only "Working…": the model's first words, or a free model call slot.
 */
import { agent, g } from '@fnloom/sdk';
import type { RunId, Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_KIND, type AgentKind, type RunInput } from './index.ts';
import { QUEUED_NOTE } from './agent.ts';
import { AGENT, ALICE, executionRig, hangs, says, SESSION, testSettings, type ExecutionRig, type ScriptedReply } from './testing.ts';

const helper = agent({ description: 'Helps.', args: g.obj({}), returns: g.text(), instructions: 'Be helpful.', tools: [], maxIterations: 1 });

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

async function started(execution: Parameters<typeof testSettings>[1] = {}, queue: Parameters<typeof testSettings>[0] = {}): Promise<ExecutionRig> {
  rig = await executionRig({
    settings: testSettings(queue, {
      FNLOOM_LLM_RETRY_WAIT: 5, FNLOOM_LLM_STEP_RETRIES: 3, FNLOOM_MODEL_FIRST_TOKEN_WAIT: 100, FNLOOM_MODEL_STREAM_GAP: 100, FNLOOM_MODEL_STALL_RETRIES: 1, FNLOOM_MODEL_WAIT_NOTE: 0, ...execution,
    }),
  });
  rig.catalog.add('tools', 'helper', helper);
  await rig.module.start();
  return rig;
}

function agentInput(turn: Turn, key = 'answer'): RunInput & { kind: AgentKind } {
  return {
    kind: AGENT_KIND, fn: 'tools/helper', args: {}, turn: turn.id, key, actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [],
    session: SESSION,
  };
}

/** Every progress message a run was told, in order. */
function notes(r: ExecutionRig, run: RunId): string[] {
  return r.bus.of('run.update').filter((event) => event.run === run && event.update.type === 'progress').map((event) => {
    const { update } = event;
    return update.type === 'progress' && 'fraction' in update.progress ? update.progress.message ?? '' : '';
  });
}

/** A reply held back until `release` is called (a slow model call that keeps its slot). */
function heldBack(): { reply: ScriptedReply; release: () => void } {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { reply: async () => { await gate; return says('Done at last.'); }, release };
}

describe('a model call that streams nothing', () => {
  it('is stopped after the wait and its step tried again, the chat told so; the next try answers', async () => {
    const r = await started();
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'Keep going' });
    r.provider.script(hangs(), says('Here you go.'));
    const { run } = await r.module.agents.start(agentInput(turn));
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Here you go.' });

    // the rig's clock stands still, so the tries are told apart by how they ended
    const records = (await r.store.table('modelCalls').find({ where: { run }, limit: 10 })).items.sort((a, b) => a.status.localeCompare(b.status));
    expect(records.map((call) => [call.status, call.iteration, call.failure?.kind])).toEqual([['done', 0, undefined], ['failed', 0, 'timeout']]);
    expect(records[1]?.error).toMatch(/^The model didn't answer in /);
    // the person was told, in the agent's status line, that it is being tried again
    expect(notes(r, run).some((note) => /^The model didn't answer in .+: trying again in \d+s$/.test(note))).toBe(true);
  });

  it('fails the run once its tries are spent, saying the model didn’t answer and what to do', async () => {
    const r = await started();
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'Keep going' });
    r.provider.script(hangs(), hangs([{ content: 'Let me' }]), says('never asked'));
    const { run } = await r.module.agents.start(agentInput(turn));
    const settled = await r.module.runs.wait(run);
    expect(settled.status).toBe('failed');
    expect(settled.status === 'failed' ? settled.error.message : '').toMatch(/The model (didn't answer|stopped sending) .+Try again, or pick another model for this chat\./);
    // one try and one retry (FNLOOM_MODEL_STALL_RETRIES), not the step's three
    const records = (await r.store.table('modelCalls').find({ where: { run }, limit: 10 })).items;
    expect(records.map((call) => [call.status, call.failure?.kind])).toEqual([['failed', 'timeout'], ['failed', 'timeout']]);
    expect(r.provider.replies).toHaveLength(1);
  });

  it('follows the admin’s setting over the env vars: 0 waits as long as the provider keeps the call open', async () => {
    const r = await started({ FNLOOM_MODEL_FIRST_TOKEN_WAIT: 60_000 });
    await r.store.table('hubOptions').put({ key: 'modelWait', value: { firstToken: 0, gap: 0, retries: 0 }, setBy: ALICE, updatedAt: 1 });
    // the setting is read again every few seconds; the module reads it once as it starts, so restart to read it now
    await r.restart();
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'Keep going' });
    const slow = heldBack();
    r.provider.script(slow.reply);
    const { run } = await r.module.agents.start(agentInput(turn));
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    slow.release();
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Done at last.' });
  });
});

describe('what a turn waits on, said instead of only "Working…"', () => {
  it('says the model has not answered yet, and that a call waits for a free slot', async () => {
    const r = await started({ FNLOOM_MODEL_FIRST_TOKEN_WAIT: 0, FNLOOM_MODEL_STREAM_GAP: 0, FNLOOM_MODEL_WAIT_NOTE: 60 }, { FNLOOM_LLM_CONCURRENCY: 1 });
    await r.session();
    const first = await r.turn({ session: SESSION, text: 'One' });
    const slow = heldBack();
    r.provider.script(slow.reply, says('Two done.'));
    const { run: one } = await r.module.agents.start(agentInput(first, 'one'));
    const second = await r.turn({ session: SESSION, text: 'Two' });
    const { run: two } = await r.module.agents.start(agentInput(second, 'two'));
    await new Promise((resolve) => { setTimeout(resolve, 250); });
    // the first call holds the only slot and its model says nothing yet; the second call waits for the slot
    // (whichever call took the slot got the slow reply)
    const [holder, waiter] = notes(r, one).length > 0 && notes(r, one).every((note) => !note.startsWith(QUEUED_NOTE)) ? [one, two] : [two, one];
    expect(notes(r, holder).some((note) => note.startsWith('Waiting for the model to answer ('))).toBe(true);
    expect(notes(r, waiter).some((note) => note.startsWith(`${QUEUED_NOTE} (1 of 1 in use`))).toBe(true);
    slow.release();
    expect((await r.module.runs.wait(one)).status).toBe('done');
    expect((await r.module.runs.wait(two)).status).toBe('done');
    // once the model answered, what it waited on was cleared
    expect(notes(r, holder).at(-1)).toBe('');
  });
});
