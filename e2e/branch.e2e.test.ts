/**
 * "Branch from here" on the real stack, with no model: two `!fs/list` turns in a chat, then a branch through the first
 * (its message and run card copied, the run and its tree readable from the branch), a branch before the second (an
 * empty retry's starting point) in which a turn runs on its own, and undoing a copied turn in a branch leaving the chat
 * it came from as it was. Nothing here calls a model.
 */
import { QualifiedName, type ChatMessage, type SessionId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SignedIn } from '../scripts/hub-client.ts';
import { admin, invoke, settle } from './kit.ts';

const LIST = QualifiedName.parse('fs/list');

let me: SignedIn;
let session: SessionId;

/** A chat's messages, oldest first. */
async function messagesOf(id: SessionId): Promise<ChatMessage[]> {
  return [...(await me.hub.call('messages', { session: id, limit: 100 })).items].reverse();
}

beforeAll(async () => {
  me = await admin();
  await settle(me);
  session = (await me.hub.call('createSession', { title: 'e2e branch' })).id;
});

afterAll(() => { me.close(); });

describe('branching a chat', () => {
  it('copies the chat through a turn into a chat of its own, with the turn\'s run card still readable', async () => {
    const first = await invoke(me, session, LIST, { path: '.' });
    const second = await invoke(me, session, LIST, { path: 'docs' });
    const before = await messagesOf(session);
    const firstMessage = before.find((m) => m.turn === first.turn);
    if (firstMessage === undefined) { throw new Error('the first turn has no message'); }

    const branch = await me.hub.call('branchSession', { session, message: firstMessage.id });
    expect(branch).toMatchObject({ title: 'e2e branch (branch)', branchOf: session, branchAt: firstMessage.id, status: 'idle' });
    // listed beside the chat it came from
    const listed = await me.hub.call('sessions', {});
    expect(listed.items.map((s) => s.id)).toEqual(expect.arrayContaining([session, branch.id]));

    const copied = await messagesOf(branch.id);
    expect(copied.length).toBeGreaterThan(0);
    expect(copied.every((m) => m.session === branch.id && m.turn !== first.turn && m.turn !== second.turn)).toBe(true);
    // the copied card's run is the chat's own, and the copied turn's tree is the original's
    expect(copied.flatMap((m) => m.runs)).toContain(first.id);
    expect((await me.hub.call('run', { run: first.id })).id).toBe(first.id);
    const tree = await me.hub.call('tree', { turn: copied[0]?.turn ?? first.turn });
    expect(tree.run.id).toBe(first.id);
    // the chat it came from is untouched
    expect((await messagesOf(session)).map((m) => m.id)).toEqual(before.map((m) => m.id));
  });

  it('branches before a turn, and the branch runs turns of its own', async () => {
    const all = await messagesOf(session);
    const last = all.at(-1);
    if (last === undefined) { throw new Error('the chat has no messages'); }
    const lastTurn = all.filter((m) => m.turn === last.turn);
    const branch = await me.hub.call('branchSession', { session, message: lastTurn[0]?.id ?? last.id, keep: 'before' });
    const copied = await messagesOf(branch.id);
    expect(copied.length).toBe(all.length - lastTurn.length);
    const own = await invoke(me, branch.id, LIST, { path: 'packages' });
    expect(own.session).toBe(branch.id);
    expect((await messagesOf(branch.id)).length).toBeGreaterThan(copied.length);
    expect((await messagesOf(session)).length).toBe(all.length);
  });

  it('undoes a copied turn in the branch alone', async () => {
    const all = await messagesOf(session);
    const newest = all.at(-1);
    if (newest === undefined) { throw new Error('the chat has no messages'); }
    const branch = await me.hub.call('branchSession', { session, message: newest.id });
    const copiedTurn = (await messagesOf(branch.id)).at(-1)?.turn;
    if (copiedTurn === undefined) { throw new Error('the branch has no turn'); }
    const report = await me.hub.call('undoTurn', { turn: copiedTurn });
    expect(report.undone).toEqual([]);
    expect((await messagesOf(session)).map((m) => m.id)).toEqual(all.map((m) => m.id));
  });
});
