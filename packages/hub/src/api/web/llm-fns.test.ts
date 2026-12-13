/**
 * Saved llm fns on the web: an agent run's transcript as the person may see it (the prompt, the conversation from the
 * chat or the run, each tool call with its result, error and approval, the model calls in order, and the answer), and
 * running `hub/llm_remove` in a turn of the person's: refused, waiting for an approval, done, failed or invalid.
 */
import { describe, expect, it } from 'vitest';
import {
  ActorId, ApprovalId, mintId, QualifiedName, RunId, SessionId, SystemName, TurnId, type LlmInteraction, type ResolvedLimits, type Run, type RunSettled, type UserView,
} from '@fnloom/core';
import { RunRefused } from '../../execution/errors.ts';
import { rig, type Fakes } from '../testing/rig.ts';
import { llmFnHandlers, runTranscript } from './llm-fns.ts';

const admin: UserView = { id: ActorId.parse('act_admin'), kind: 'user', name: 'Admin', email: 'admin@example.com', role: 'admin' };
const member: UserView = { ...admin, id: ActorId.parse('act_member'), name: 'Member', email: 'member@example.com', role: 'member' };
const sessionId = SessionId.parse('ses_1');

const run = (id: string, fields: Partial<Run> = {}): Run => ({
  id: RunId.parse(id), fn: QualifiedName.parse('hub/chat'), fnVersion: 'v1', kind: 'native', system: SystemName.parse('hub'), root: RunId.parse('run_root'),
  turn: TurnId.parse('trn_1'), key: id, actor: admin.id, caller: admin.id, args: {}, status: 'done', allowed: { cancel: true, pause: false, background: true },
  cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 1, ...fields,
});

const call = (iteration: number, queuedAt: number, fields: Partial<LlmInteraction> = {}): LlmInteraction => ({
  id: mintId('llmInteraction'), turn: TurnId.parse('trn_1'), run: RunId.parse('run_root'), iteration, provider: 'openrouter', model: `m${String(iteration)}`,
  request: { messages: [] }, cost: 0.01, status: 'done', priority: 'interactive', queuedAt, ...fields,
});

describe('runTranscript', () => {
  it('puts together the prompt, the chat’s conversation, each tool call and the model calls in order', async () => {
    const root = run('run_root', { session: sessionId, outcome: { status: 'done', result: { answer: 42 } }, totalCost: 0.5 });
    const r = await rig({ execution: { runs: { get: (id) => r.store.table('runs').get(id) } } });
    await r.store.table('runs').insert(root);
    await r.store.table('runs').insert(run('run_a', { parent: root.id, toolCallId: 'call_a', createdAt: 3, fn: QualifiedName.parse('fs/read'), outcome: { status: 'done', result: 'text' } }));
    await r.store.table('runs').insert(run('run_b', {
      parent: root.id, toolCallId: 'call_b', createdAt: 2, status: 'failed', outcome: { status: 'failed', error: { class: 'fatal', message: 'no such file' } },
    }));
    await r.store.table('runs').insert(run('run_c', {
      parent: root.id, toolCallId: 'call_c', createdAt: 4, status: 'invalid-input',
      outcome: { status: 'invalid-input', invalid: { source: 'schema', problems: [{ path: 'a', message: 'a is missing' }, { path: 'b', message: 'b is not a number' }] } },
    }));
    // a child that isn't a tool call (a hook's run) isn't one of the calls
    await r.store.table('runs').insert(run('run_hook', { parent: root.id, createdAt: 5 }));
    await r.store.table('approvals').insert({ id: ApprovalId.parse('apr_old'), run: RunId.parse('run_a'), fn: QualifiedName.parse('fs/read'), approver: { by: 'turn-user' }, status: 'denied', decisions: [], createdAt: 1 });
    await r.store.table('approvals').insert({ id: ApprovalId.parse('apr_new'), run: RunId.parse('run_a'), fn: QualifiedName.parse('fs/read'), approver: { by: 'turn-user' }, status: 'approved', decisions: [], createdAt: 2 });
    await r.store.table('llmInteractions').insert(call(1, 5, { routedTo: 'routed/model' }));
    await r.store.table('llmInteractions').insert(call(0, 9, {
      request: { messages: [{ role: 'system', content: 'Be brief.' }, { role: 'system', content: [{ type: 'text', content: 'Use tools.' }, { type: 'image', content: 'data:x' }] }, { role: 'user', content: 'hi' }] },
    }));
    await r.store.table('sessions').insert({
      id: sessionId, title: 'Chat', owner: admin.id, agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle',
      transcript: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }], createdAt: 1, updatedAt: 1, archived: false,
    });

    const transcript = await runTranscript(r.hub, root.id, admin);
    expect(transcript.prompt).toBe('Be brief.\n\nUse tools.\n[image]');
    expect(transcript.messages.map((message) => message.content)).toEqual(['hi', 'hello']);
    expect(transcript.calls).toEqual([
      expect.objectContaining({ toolCallId: 'call_b', run: 'run_b', error: 'no such file' }),
      expect.objectContaining({ toolCallId: 'call_a', run: 'run_a', result: 'text', approval: { id: 'apr_new', status: 'approved', approver: 'turn-user' } }),
      expect.objectContaining({ toolCallId: 'call_c', error: 'a is missing; b is not a number' }),
    ]);
    expect(transcript.llmCalls.map((one) => [one.iteration, one.model, one.routedTo])).toEqual([[0, 'm0', undefined], [1, 'm1', 'routed/model']]);
    expect(transcript.answer).toEqual({ answer: 42 });
    expect(transcript.cost).toBe(0.5);

    // a run another person can't see reads as missing
    await expect(runTranscript(r.hub, RunId.parse('run_none'), admin)).rejects.toMatchObject({ status: 404 });
  });

  it('reads an agent’s own conversation from its run when it has no chat, and says why it failed', async () => {
    const lone = run('run_lone', {
      kind: QualifiedName.parse('hub/llm'), actor: member.id, status: 'failed', outcome: { status: 'failed', error: { class: 'fatal', message: 'out of budget' } },
      resume: { messages: [{ role: 'user', content: 'go' }] },
    });
    const r = await rig({
      execution: { runs: { get: (id) => r.store.table('runs').get(id) } },
      chat: { sessions: { get: () => Promise.resolve(undefined) } },
    });
    await r.store.table('runs').insert(lone);
    const transcript = await runTranscript(r.hub, lone.id, member);
    expect(transcript.prompt).toBeUndefined();
    expect(transcript.calls).toEqual([]);
    expect(transcript.error).toBe('out of budget');
    expect(transcript.answer).toBeUndefined();
    // another member didn't start it
    await expect(runTranscript(r.hub, lone.id, { ...member, id: ActorId.parse('act_other') })).rejects.toMatchObject({ status: 404 });
  });
});

describe('removing a saved llm fn as the person', () => {
  const limits: ResolvedLimits = { priority: 'normal', priorityFrom: { default: 'hub' }, turn: { cost: 1, time: 1_000 }, budgets: [] };
  const fn = QualifiedName.parse('hub/sorter');

  /** Handlers over a rig whose `hub/llm_remove` run goes the way `outcome` says. */
  async function remover(how: { refuse?: Error; waiting?: boolean; outcome?: RunSettled; row?: Partial<Run> }) {
    const started: unknown[] = [];
    const id = RunId.parse('run_remove');
    const fakes: Fakes = {
      execution: {
        limits: { resolve: () => Promise.resolve(limits) },
        runs: {
          start: (input) => {
            started.push(input);
            if (how.refuse !== undefined) return Promise.reject(how.refuse);
            return Promise.resolve({ run: id, settled: Promise.resolve(how.outcome ?? { status: 'done', result: {} }) });
          },
          get: () => Promise.resolve(run('run_remove', { status: how.waiting === true ? 'awaiting-approval' : 'done', ...how.row })),
        },
      },
    };
    const r = await rig(fakes);
    return { r, started, handlers: llmFnHandlers(r.hub) };
  }

  /** The person's turns, by status. */
  const turns = async (r: Awaited<ReturnType<typeof rig>>) => (await r.store.table('turns').find({ limit: 50 })).items.map((turn) => turn.status);

  it('answers with the fn and version it removed, and ends the turn done', async () => {
    const { r, started, handlers } = await remover({ outcome: { status: 'done', result: { fn: 'hub/sorter', version: 3 } } });
    expect(await handlers.llmFnRemove({ fn }, admin)).toEqual({ fn, version: 3 });
    expect(started).toEqual([expect.objectContaining({ fn: 'hub/llm_remove', args: { fn }, key: `llm_remove:${fn}`, actor: admin.id, priority: 'normal', background: false })]);
    expect(await turns(r)).toEqual(['done']);
    // a result that says nothing: the fn asked about, version 1
    const plain = await remover({ outcome: { status: 'done', result: 'removed' } });
    expect(await plain.handlers.llmFnRemove({ fn }, admin)).toEqual({ fn, version: 1 });
  });

  it('says a refusal as a 400, and passes other errors on, ending the turn failed', async () => {
    const refused = await remover({ refuse: new Error('wrapped', { cause: new RunRefused({ class: 'caller', message: 'not yours to remove' }) }) });
    await expect(refused.handlers.llmFnRemove({ fn }, admin)).rejects.toMatchObject({ status: 400, code: 'LLM_FN_REFUSED', message: 'not yours to remove' });
    expect(await turns(refused.r)).toEqual(['failed']);
    const broken = await remover({ refuse: new Error('store down') });
    await expect(broken.handlers.llmFnRemove({ fn }, admin)).rejects.toThrow('store down');
  });

  it('refuses while removing waits for an approval', async () => {
    const { handlers } = await remover({ waiting: true });
    await expect(handlers.llmFnRemove({ fn }, admin)).rejects.toMatchObject({ status: 409, code: 'LLM_FN_WAITING' });
  });

  it('says why it failed, was cancelled, went to the background or had bad input', async () => {
    const failed = await remover({ outcome: { status: 'failed', error: { class: 'fatal', message: 'it broke' } } });
    await expect(failed.handlers.llmFnRemove({ fn }, admin)).rejects.toMatchObject({ status: 400, code: 'LLM_FN_FAILED', message: 'it broke' });
    expect(await turns(failed.r)).toEqual(['failed']);
    const cancelled = await remover({ outcome: { status: 'cancelled' } });
    await expect(cancelled.handlers.llmFnRemove({ fn }, admin)).rejects.toMatchObject({ message: 'it was cancelled' });
    const declined = await remover({ outcome: { status: 'cancelled', error: { class: 'caller', message: 'Declined by Ann' } } });
    await expect(declined.handlers.llmFnRemove({ fn }, admin)).rejects.toMatchObject({ message: 'Declined by Ann' });
    const paused = await remover({ outcome: { status: 'background', run: RunId.parse('run_remove') } });
    await expect(paused.handlers.llmFnRemove({ fn }, admin)).rejects.toMatchObject({ message: 'it went to the background' });
    const invalid = await remover({
      outcome: { status: 'failed', error: { class: 'caller', message: 'invalid input' } },
      row: { outcome: { status: 'invalid-input', invalid: { source: 'schema', problems: [{ path: 'fn', message: 'fn is not saved' }] } } },
    });
    await expect(invalid.handlers.llmFnRemove({ fn }, admin)).rejects.toMatchObject({ status: 400, code: 'LLM_FN_INVALID', message: 'fn is not saved' });
  });

  it('refuses to read or run a fn that is not a saved llm fn the person sees', async () => {
    const r = await rig({ catalog: { fn: () => Promise.resolve(undefined) } });
    const handlers = llmFnHandlers(r.hub);
    await expect(handlers.llmFnGet({ fn }, admin)).rejects.toMatchObject({ status: 404, code: 'LLM_FN_NOT_FOUND' });
    await expect(handlers.llmFnRun({ fn, args: {} }, admin)).rejects.toMatchObject({ status: 404, code: 'LLM_FN_NOT_FOUND' });
  });
});
