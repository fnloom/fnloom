/**
 * The subagent service's refusals and lookups (`subagents.ts`), over the chat world: a chat that is not a stopped
 * subagent of the person's can't be carried on or told, one whose call is gone can't resume, and a `hub/subagent` run
 * finds the subagent it already started. The full flows are in `boot/limit-changes.test.ts` and `boot/subagent-messages.test.ts`.
 */
import { IDS, QualifiedName, SUBAGENT_FN, SUBAGENT_KEY } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { chatWorld, makeRun } from './testing.ts';
import { SubagentNotResumable } from './subagents.ts';

const SUB = IDS.session.parse('ses_sub');
const TURN = IDS.turn.parse('trn_sub');

/** A subagent's chat of the world's admin, under the world's chat. */
async function withSubagent() {
  const w = await chatWorld();
  const sub = await w.store.table('sessions').insert({
    ...w.session, id: SUB, title: 'Research', subagent: { run: IDS.run.parse('run_call'), turn: TURN, chat: w.session.id, level: 1, depthLeft: 0, limits: { maxSpend: 1, timeout: 60_000, depth: 1 } },
  });
  return { ...w, sub };
}

describe('a stopped subagent', () => {
  it('is only the person’s own subagent chat, and not while it works', async () => {
    const w = await withSubagent();
    const bo = await w.user('Bo');
    await expect(w.chat.subagents.stopped(w.session.id, w.admin.id)).rejects.toBeInstanceOf(SubagentNotResumable);
    await expect(w.chat.subagents.stopped(SUB, bo.id)).rejects.toThrow(/no subagent ses_sub of yours/);
    expect((await w.chat.subagents.stopped(SUB, w.admin.id)).id).toBe(SUB);
    await w.store.table('runs').insert(makeRun({ id: IDS.run.parse('run_agent'), fn: QualifiedName.parse('hub/chat'), turn: TURN, actor: w.admin.id, session: SUB, key: SUBAGENT_KEY, status: 'running' }));
    await expect(w.chat.subagents.stopped(SUB, w.admin.id)).rejects.toThrow(/still working/);
  });

  it('can’t carry on once its call is gone, and a chat that is no subagent’s can’t be told to', async () => {
    const w = await withSubagent();
    await expect(w.chat.subagents.carryOn({ session: w.sub, by: w.admin.id })).rejects.toThrow('The subagent\'s call is gone.');
    await expect(w.chat.subagents.tell(w.session, 'go on', w.admin.id)).rejects.toThrow(/is not a subagent's chat/);
  });
});

describe('the subagent a call started', () => {
  it('is found with its chat and turn, or is none', async () => {
    const w = await withSubagent();
    const call = IDS.run.parse('run_call');
    expect(await w.chat.subagents.existing(call)).toBeUndefined();
    await w.store.table('runs').insert(makeRun({ id: call, fn: SUBAGENT_FN, turn: TURN, actor: w.admin.id, session: w.session.id, status: 'running' }));
    const agent = await w.store.table('runs').insert(makeRun({ id: IDS.run.parse('run_agent'), fn: QualifiedName.parse('hub/chat'), turn: TURN, actor: w.admin.id, session: SUB, key: SUBAGENT_KEY, parent: call }));
    expect(await w.chat.subagents.existing(call)).toEqual({ run: agent, session: w.sub, turn: undefined });
  });
});
