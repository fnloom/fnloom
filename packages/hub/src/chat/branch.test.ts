import { compactionMessage, IDS, type Compaction, type LlmMessage, type MessageId, type TurnId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { branchTitle } from './branch.ts';
import { CLIENT, chatWorld, makeRun } from './testing.ts';

type World = Awaited<ReturnType<typeof chatWorld>>;

const say = (role: 'user' | 'assistant', content: string): LlmMessage => ({ role, content });

/** One exchange: the person's message, the agent's answer, the transcript growing by both; the turn settled. */
async function exchange(w: World, text: string, answer: string): Promise<{ turn: TurnId; asked: MessageId; answered: MessageId }> {
  const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text }] });
  w.advance(10);
  const opened = await w.chat.turns.begin({ turn: sent.turn, author: w.session.participants[1]?.actor ?? w.admin.id });
  const done = await w.chat.turns.finish(opened.id, [{ type: 'text', text: answer }], 'done');
  const row = await w.store.table('sessions').get(w.session.id);
  await w.store.table('sessions').update(w.session.id, { transcript: [...(row?.transcript ?? []), say('user', text), say('assistant', answer)] });
  const root = (await w.store.table('turns').get(sent.turn))?.root;
  if (root !== undefined) { await w.store.table('runs').update(root, { status: 'done' }); }
  await w.chat.turns.settle(sent.turn, 'done');
  w.advance(10);
  return { turn: sent.turn, asked: sent.message.id, answered: done.id };
}

/** The texts of a chat's messages, oldest first. */
async function texts(w: World, session = w.session.id): Promise<string[]> {
  const page = await w.store.table('messages').find({ where: { session }, order: [['createdAt', 'asc']], limit: 100 });
  return page.items.map((m) => m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join(''));
}

describe('branching a chat ("Branch from here")', () => {
  it('copies the chat through a turn into a new chat of its own, leaving the chat as it was', async () => {
    const w = await chatWorld();
    await w.store.table('sessions').update(w.session.id, { title: 'Trip plans', tools: ['hub/chat_search'] });
    const first = await exchange(w, 'Where to?', 'Lisbon.');
    await w.store.table('sessions').update(w.session.id, { tools: ['hub/chat_search', 'hub/chat_read'] });
    await exchange(w, 'When?', 'May.');
    const before = await w.store.table('sessions').get(w.session.id);

    const branch = await w.chat.sessions.branch({ session: w.session.id, message: first.answered, by: w.admin.id });

    expect(branch).toMatchObject({ title: 'Trip plans (branch)', owner: w.admin.id, branchOf: w.session.id, branchAt: first.answered, status: 'idle', archived: false, agent: before?.agent });
    expect(branch.id).not.toBe(w.session.id);
    // the conversation and what was loaded as the second turn found them
    expect(branch.transcript).toEqual([say('user', 'Where to?'), say('assistant', 'Lisbon.')]);
    expect(branch.tools).toEqual(['hub/chat_search', 'hub/chat_read']);
    expect(await texts(w, branch.id)).toEqual(['Where to?', 'Lisbon.']);
    const copied = await w.store.table('turns').find({ where: { session: branch.id }, limit: 10 });
    expect(copied.items).toHaveLength(1);
    expect(copied.items[0]).toMatchObject({ copyOf: first.turn, cost: 0, status: 'done' });
    // copied messages point at the copied turn, never the original's
    const messages = await w.store.table('messages').find({ where: { session: branch.id }, limit: 10 });
    expect(new Set(messages.items.map((m) => m.turn))).toEqual(new Set([copied.items[0]?.id]));
    // the chat is untouched, and both are listed
    expect(await w.store.table('sessions').get(w.session.id)).toEqual(before);
    expect(await texts(w)).toEqual(['Where to?', 'Lisbon.', 'When?', 'May.']);
    const listed = await w.chat.sessions.list(w.admin.id, {});
    expect(listed.items.map((s) => s.id)).toEqual(expect.arrayContaining([w.session.id, branch.id]));
    expect(w.bus.of('session.changed').some((e) => e.session.id === branch.id)).toBe(true);
  });

  it('stops before a turn for editing or retrying in a new branch, and takes the chat as it is after its last turn', async () => {
    const w = await chatWorld();
    await exchange(w, 'One', 'Uno');
    const second = await exchange(w, 'Two', 'Dos');
    const before = await w.chat.sessions.branch({ session: w.session.id, message: second.asked, keep: 'before', by: w.admin.id });
    expect(await texts(w, before.id)).toEqual(['One', 'Uno']);
    expect(before.transcript).toEqual([say('user', 'One'), say('assistant', 'Uno')]);
    const through = await w.chat.sessions.branch({ session: w.session.id, message: second.asked, by: w.admin.id });
    expect(await texts(w, through.id)).toEqual(['One', 'Uno', 'Two', 'Dos']);
    expect(through.transcript).toHaveLength(4);
    // a branch of a branch carries the mark once
    const again = await w.chat.sessions.branch({ session: through.id, message: (await w.store.table('messages').find({ where: { session: through.id }, order: [['createdAt', 'asc']], limit: 1 })).items[0]?.id ?? second.asked, by: w.admin.id });
    expect(again.title).toBe(through.title);
    expect(again.branchOf).toBe(through.id);
  });

  it('leaves undone turns and their notes out', async () => {
    const w = await chatWorld();
    await exchange(w, 'Keep me', 'Kept');
    const dropped = await exchange(w, 'Drop me', 'Dropped');
    await w.chat.undo.undoTurn(dropped.turn, w.admin.id);
    w.advance(10);
    const last = await exchange(w, 'After', 'Yes');
    const branch = await w.chat.sessions.branch({ session: w.session.id, message: last.answered, by: w.admin.id });
    expect(await texts(w, branch.id)).toEqual(['Keep me', 'Kept', 'After', 'Yes']);
    await expect(w.chat.sessions.branch({ session: w.session.id, message: dropped.asked, by: w.admin.id })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('copies the compaction in force, with its line on the copied message', async () => {
    const w = await chatWorld();
    const one = await exchange(w, 'Long', 'Talk');
    const compaction: Compaction = {
      id: IDS.compaction.parse('cmp_one'), session: w.session.id, status: 'done', trigger: 'manual', by: w.admin.id, upTo: 2, summary: 'they talked', target: 2_000, maxOutput: 2_500,
      model: 'test-model', why: 'chat-model', whyText: '', tokensBefore: 9_000, tokensAfter: 500, window: 100_000, cost: 0.01, cutShort: false, undone: false, createdAt: Date.now() + 10_000_000,
      before: one.asked,
    };
    // made after the first turn, before the second
    const turnAt = (await w.store.table('turns').get(one.turn))?.createdAt ?? 0;
    compaction.createdAt = turnAt + 15;
    await w.store.table('compactions').insert(compaction);
    await w.store.table('sessions').update(w.session.id, { compacted: { compaction: compaction.id, upTo: 2, text: compactionMessage('they talked') } });
    const two = await exchange(w, 'More', 'Sure');
    const branch = await w.chat.sessions.branch({ session: w.session.id, message: two.answered, by: w.admin.id });
    const copies = await w.store.table('compactions').find({ where: { session: branch.id }, limit: 10 });
    expect(copies.items).toHaveLength(1);
    const copy = copies.items[0];
    expect(copy?.id).not.toBe(compaction.id);
    expect(branch.compacted).toEqual({ compaction: copy?.id, upTo: 2, text: compactionMessage('they talked') });
    const line = copy?.before === undefined ? undefined : await w.store.table('messages').get(copy.before);
    expect(line).toMatchObject({ session: branch.id, role: 'user' });
    expect(line?.parts.some((part) => part.type === 'text' && part.text === 'Long')).toBe(true);
    // the second turn's copy remembers the compaction by its copy, so undoing it in the branch puts that back
    const turns = await w.store.table('turns').find({ where: { session: branch.id }, order: [['createdAt', 'asc']], limit: 10 });
    expect(turns.items[1]?.start?.compacted?.compaction).toBe(copy?.id);
  });

  it('makes the branch its brancher\'s own: a member may, a viewer may not, someone outside sees nothing', async () => {
    const w = await chatWorld();
    const one = await exchange(w, 'Hi', 'Hello');
    const bo = await w.user('Bo');
    const cy = await w.user('Cy');
    const di = await w.user('Di');
    await w.chat.sessions.share(w.session.id, bo.id, 'send', w.admin.id);
    await w.chat.sessions.share(w.session.id, cy.id, 'view', w.admin.id);
    await w.store.table('sessions').update(w.session.id, { folder: 'Work' });
    const mine = await w.chat.sessions.branch({ session: w.session.id, message: one.answered, by: bo.id });
    expect(mine.owner).toBe(bo.id);
    expect(mine.participants.filter((p) => p.role !== 'agent').map((p) => [p.actor, p.role])).toEqual([[bo.id, 'owner']]);
    expect(mine.participants.some((p) => p.role === 'agent')).toBe(true);
    expect(mine.folder).toBeUndefined();
    await expect(w.chat.sessions.branch({ session: w.session.id, message: one.answered, by: cy.id })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(w.chat.sessions.branch({ session: w.session.id, message: one.answered, by: di.id })).rejects.toMatchObject({ code: 'not-found' });
    // the owner's own branch keeps the folder
    expect((await w.chat.sessions.branch({ session: w.session.id, message: one.answered, by: w.admin.id })).folder).toBe('Work');
  });

  it('refuses a turn still going, a message of another chat, and a fork', async () => {
    const w = await chatWorld();
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'Busy' }] });
    await expect(w.chat.sessions.branch({ session: w.session.id, message: sent.message.id, by: w.admin.id })).rejects.toMatchObject({ code: 'conflict' });
    // before it is fine: an empty branch to retry it in
    const empty = await w.chat.sessions.branch({ session: w.session.id, message: sent.message.id, keep: 'before', by: w.admin.id });
    expect(await texts(w, empty.id)).toEqual([]);
    expect(empty.transcript).toEqual([]);
    const other = await w.chat.sessions.create({ owner: w.admin.id });
    await expect(w.chat.sessions.branch({ session: other.id, message: sent.message.id, by: w.admin.id })).rejects.toMatchObject({ code: 'not-found' });
    await w.store.table('sessions').update(other.id, { forkOf: w.session.id });
    await expect(w.chat.sessions.branch({ session: other.id, message: sent.message.id, by: w.admin.id })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('lets the brancher see the chat\'s turns the branch copied, also once the chat is no longer shared with them, and no others', async () => {
    const w = await chatWorld();
    const one = await exchange(w, 'Hi', 'Hello');
    const two = await exchange(w, 'And then?', 'Then this');
    const bo = await w.user('Bo');
    await w.chat.sessions.share(w.session.id, bo.id, 'send', w.admin.id);
    const branch = await w.chat.sessions.branch({ session: w.session.id, message: one.answered, by: bo.id });
    const three = await exchange(w, 'Later', 'Later still');
    await w.chat.sessions.share(w.session.id, bo.id, 'none', w.admin.id);
    expect(await w.chat.sessions.get(w.session.id, bo.id)).toBeUndefined();
    expect(await w.chat.sessions.throughBranches(w.session.id, bo.id, one.turn)).toBe(true);
    // never a turn after the cut, though it was there when the branch was made
    expect(await w.chat.sessions.throughBranches(w.session.id, bo.id, two.turn)).toBe(false);
    // nor what the chat did after the branch was made
    expect(await w.chat.sessions.throughBranches(w.session.id, bo.id, three.turn)).toBe(false);
    // and never for someone outside the branch
    const cy = await w.user('Cy');
    expect(await w.chat.sessions.throughBranches(w.session.id, cy.id, one.turn)).toBe(false);
    // a branch of the branch reaches back through it (its copy names the first turn)
    const first = (await w.store.table('messages').find({ where: { session: branch.id }, order: [['createdAt', 'asc']], limit: 1 })).items[0];
    const deeper = await w.chat.sessions.branch({ session: branch.id, message: first?.id ?? one.asked, by: bo.id });
    await w.store.table('sessions').update(branch.id, { participants: branch.participants.filter((p) => p.role === 'agent') });
    expect(deeper.branchOf).toBe(branch.id);
    expect(await w.chat.sessions.throughBranches(w.session.id, bo.id, one.turn)).toBe(true);
    expect(await w.chat.sessions.throughBranches(w.session.id, bo.id, two.turn)).toBe(false);
  });

  it('undoes a copied turn in the branch alone: the original\'s runs are left as they are', async () => {
    const w = await chatWorld();
    w.catalog.addFn('fs', { name: 'write' });
    const one = await exchange(w, 'Write it', 'Written');
    await w.store.table('runs').insert(makeRun({ id: IDS.run.parse('run_write'), fn: 'fs/write', turn: one.turn, actor: w.admin.id, session: w.session.id, undo: { path: 'a.md' }, createdAt: 5 }));
    const branch = await w.chat.sessions.branch({ session: w.session.id, message: one.answered, by: w.admin.id });
    const copy = (await w.store.table('turns').find({ where: { session: branch.id }, limit: 1 })).items[0];
    if (copy === undefined) { throw new Error('no copied turn'); }
    const report = await w.chat.undo.undoTurn(copy.id, w.admin.id);
    expect(report.undone).toEqual([]);
    expect(w.runs.controlled.filter((c) => c.action === 'undo')).toEqual([]);
    expect((await w.store.table('sessions').get(branch.id))?.transcript).toEqual([]);
    expect((await w.store.table('turns').get(one.turn))?.status).toBe('done');
  });

  it('copies a compared message as the answer chosen, without its variants', async () => {
    const w = await chatWorld();
    const one = await exchange(w, 'Which?', 'This one');
    await w.store.table('messages').update(one.asked, { compared: true });
    const branch = await w.chat.sessions.branch({ session: w.session.id, message: one.answered, by: w.admin.id });
    const copied = await w.store.table('messages').find({ where: { session: branch.id }, limit: 10 });
    expect(copied.items.some((m) => m.compared === true)).toBe(false);
    expect(copied.items).toHaveLength(2);
  });

  it('marks a branch\'s title once, and keeps it short', () => {
    expect(branchTitle('Plans')).toBe('Plans (branch)');
    expect(branchTitle('Plans (branch)')).toBe('Plans (branch)');
    expect(branchTitle('x'.repeat(400)).length).toBeLessThanOrEqual(200);
  });
});
