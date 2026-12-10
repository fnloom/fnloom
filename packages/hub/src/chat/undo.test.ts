import { compactionMessage, IDS, QualifiedName, type Compaction, type LlmMessage, type Run, type TurnId, type UndoReport } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { fieldType } from './state.ts';
import { CLIENT, chatWorld, gin, makeRun, settle } from './testing.ts';
import { undoNote, undoNoteParts } from './undo.ts';

const text = gin({ name: 'text' });

async function world() {
  const w = await chatWorld();
  w.catalog.addFn('fs', { name: 'write' });
  w.catalog.addFn('fs', { name: 'read', tags: ['read'] });
  w.catalog.addFn('fs', { name: 'notify' });
  w.catalog.addFn('fs', { name: 'cd', state: gin({ name: 'obj', props: { cwd: { type: text } } }) });
  const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'Tidy up' }] });
  const root = (await w.store.table('turns').get(sent.turn))?.root;
  if (root !== undefined) { await w.store.table('runs').update(root, { status: 'done' }); }
  await w.chat.turns.settle(sent.turn, 'done');
  let at = 100;
  const run = async (id: string, input: Partial<Run> & Pick<Run, 'fn'>): Promise<Run> => w.store.table('runs').insert(makeRun({ id: IDS.run.parse(id), turn: sent.turn, actor: w.admin.id, session: w.session.id, createdAt: at++, ...input }));
  return { ...w, turn: sent.turn, run };
}

describe('undoing a turn', () => {
  it('undoes each run with an undo payload, newest first, puts state back, and posts a note', async () => {
    const w = await world();
    await w.run('run_1', { fn: 'fs/write', undo: { path: 'a.md' } });
    const cd = await w.run('run_2', { fn: 'fs/cd' });
    await w.chat.state.set({ run: cd.id }, { patch: { cwd: '/repo' }, clear: [] });
    await w.run('run_3', { fn: 'fs/write', undo: { path: 'b.md' } });
    w.runs.undoOutcomes.set(IDS.run.parse('run_3'), { status: 'undone', summary: 'Removed b.md.' });
    w.runs.undoOutcomes.set(IDS.run.parse('run_1'), { status: 'gone' });
    const report = await w.chat.undo.undoTurn(w.turn, w.admin.id);
    expect(w.runs.controlled.filter((c) => c.action === 'undo').map((c) => c.run)).toEqual(['run_3', 'run_1']);
    expect(report).toEqual({
      turn: w.turn,
      undone: [
        { run: 'run_3', fn: 'fs/write', summary: 'Removed b.md.' },
        { run: 'run_2', fn: 'fs/cd', summary: 'Put back one state field.' },
        { run: 'run_1', fn: 'fs/write', summary: 'Nothing was left to undo.' },
      ],
      failed: [],
      notUndoable: [],
      session: { messages: 0, unloaded: [], reloaded: [] },
    });
    expect((await w.chat.state.get({ run: cd.id })).values).toEqual({});
    expect((await w.store.table('turns').get(w.turn))?.status).toBe('undone');
    const note = (await w.chat.sessions.messages(w.session.id, w.admin.id, { limit: 1 })).items[0];
    expect(note).toMatchObject({ role: 'note', author: w.deps.hubActor, turn: w.turn, parts: [{ type: 'text', text: undoNote(report) }] });
    await settle();
    expect(w.bus.of('session.controls').at(-1)?.controls.undoLastTurn).toBe(false);
    expect(await fieldType(text)).toHaveLength(64);
  });

  it('reports what failed and what changed something without an undo, leaving reads and agents out', async () => {
    const w = await world();
    await w.run('run_1', { fn: 'fs/read' });
    await w.run('run_2', { fn: 'fs/notify' });
    await w.run('run_3', { fn: 'fs/write', undo: {} });
    await w.run('run_4', { fn: 'fs/write', undo: {} });
    await w.run('run_5', { fn: 'fs/write', undo: {}, status: 'undone' });
    await w.run('run_6', { fn: 'fs/notify', status: 'failed' });
    w.runs.undoOutcomes.set(IDS.run.parse('run_3'), { status: 'failed', error: { class: 'caller', message: 'file changed since' } });
    w.runs.undoOutcomes.set(IDS.run.parse('run_4'), new Error('system offline'));
    const report = await w.chat.undo.undoTurn(w.turn, w.admin.id);
    expect(report.undone).toEqual([]);
    expect(report.failed).toEqual([
      { run: 'run_4', fn: 'fs/write', error: { class: 'fatal', code: 'undo-failed', message: 'system offline' } },
      { run: 'run_3', fn: 'fs/write', error: { class: 'caller', message: 'file changed since' } },
    ]);
    expect(report.notUndoable).toEqual([{ run: 'run_2', fn: 'fs/notify' }]);
  });

  it('is refused while the turn runs, twice, or by someone outside the session', async () => {
    const w = await world();
    const bo = await w.user('Bo');
    await expect(w.chat.undo.undoTurn(w.turn, bo.id)).rejects.toMatchObject({ code: 'not-found' });
    await expect(w.chat.undo.undoTurn(IDS.turn.parse('trn_none'), w.admin.id)).rejects.toMatchObject({ code: 'not-found' });
    await w.chat.undo.undoTurn(w.turn, w.admin.id);
    await expect(w.chat.undo.undoTurn(w.turn, w.admin.id)).rejects.toMatchObject({ code: 'conflict' });
    const busy = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'again' }] });
    await expect(w.chat.undo.undoTurn(busy.turn, w.admin.id)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('waits until every run of the turn has ended, even one in the background', async () => {
    const w = await world();
    await w.run('run_bg', { fn: 'fs/write', undo: {}, status: 'running', background: true });
    await expect(w.chat.undo.undoTurn(w.turn, w.admin.id)).rejects.toMatchObject({ code: 'conflict' });
    expect(w.runs.controlled.filter((c) => c.action === 'undo')).toEqual([]);
    await w.store.table('runs').update(IDS.run.parse('run_bg'), { status: 'done' });
    expect((await w.chat.undo.undoTurn(w.turn, w.admin.id)).undone).toHaveLength(1);
  });

  it('works on a turn outside any session for the person who started it', async () => {
    const w = await world();
    const turn = IDS.turn.parse('trn_solo');
    await w.store.table('turns').insert({
      id: turn, actor: w.admin.id, user: { id: w.admin.id, name: 'Ada', email: 'ada@example.com', role: 'admin', groups: [], timeZone: 'UTC', locale: 'en' },
      time: { now: 0, timeZone: 'UTC', local: '' }, status: 'done', limits: { priority: 'background', priorityFrom: { default: 'hub' }, turn: { cost: 1, time: 1 }, budgets: [] }, cost: 0,
      errors: 'feed-back', createdAt: 0,
    });
    const bo = await w.user('Bo');
    await expect(w.chat.undo.undoTurn(turn, bo.id)).rejects.toMatchObject({ code: 'not-found' });
    expect((await w.chat.undo.undoTurn(turn, w.admin.id)).undone).toEqual([]);
  });
});

describe('undoing a turn as a true redo', () => {
  /** A session that already had an exchange and loaded things, then a turn that ran long, loaded more and dropped one. */
  async function grown() {
    const w = await chatWorld();
    const before: LlmMessage[] = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'earlier answer' }];
    const selection = { turn: IDS.turn.parse('trn_old'), items: [], at: 1 };
    await w.store.table('sessions').update(w.session.id, { transcript: before, tools: ['fs/read', 'fs/old'], context: ['fs/guide'], selection });
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'Create a place to track tasks' }] });
    // what 24 failed iterations left: a long transcript, fns and context the agent loaded, and one it dropped
    const tries: LlmMessage[] = Array.from({ length: 24 }, (_, i) => ({ role: 'assistant', content: `try ${i}` }));
    await w.store.table('sessions').update(w.session.id, {
      transcript: [...before, { role: 'user', content: 'Create a place to track tasks' }, ...tries], tools: ['fs/read', 'database/create_table', 'database/insert'],
      context: ['fs/guide', 'database/schema'], selection: { turn: sent.turn, items: [], at: 2 },
    });
    await endTurn(w, sent.turn, 'failed');
    return { ...w, turn: sent.turn, before, selection };
  }

  it('cuts the transcript back to before the turn and puts the loaded fns, context and selection back', async () => {
    const w = await grown();
    expect((await w.store.table('turns').get(w.turn))?.start).toEqual({ transcript: 2, tools: ['fs/read', 'fs/old'], context: ['fs/guide'], selection: w.selection });
    const report = await w.chat.undo.undoTurn(w.turn, w.admin.id);
    expect(report.session).toEqual({ messages: 25, unloaded: ['database/create_table', 'database/insert', 'database/schema'], reloaded: ['fs/old'] });
    expect(await w.store.table('sessions').get(w.session.id)).toMatchObject({ transcript: w.before, tools: ['fs/read', 'fs/old'], context: ['fs/guide'], selection: w.selection });
    const note = (await w.chat.sessions.messages(w.session.id, w.admin.id, { limit: 1 })).items[0];
    // truthful: the turn changed the conversation and what was loaded, so the note never says it changed nothing
    expect(note?.parts).toEqual([{ type: 'text', text: [
      'Took the turn\'s 25 messages out of the conversation, so the agent starts again from before it.',
      'Unloaded what the turn loaded: database/create_table, database/insert, database/schema.',
      'Loaded again what the turn dropped: fs/old.',
    ].join('\n') }]);
    await settle();
    expect(w.bus.of('session.changed').at(-1)?.session.id).toBe(w.session.id);
  });

  it('puts back what the chat had been suggested, so a retry of the undone message is suggested the same again', async () => {
    const w = await chatWorld();
    await w.store.table('sessions').update(w.session.id, { suggested: ['fs/old'] });
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'hi' }] });
    expect((await w.store.table('turns').get(sent.turn))?.start?.suggested).toEqual(['fs/old']);
    await w.store.table('sessions').update(w.session.id, { suggested: ['fs/old', 'fs/read', 'fs/guide'] });
    await endTurn(w, sent.turn, 'done');
    await w.chat.undo.undoTurn(sent.turn, w.admin.id);
    expect((await w.store.table('sessions').get(w.session.id))?.suggested).toEqual(['fs/old']);
  });

  it('clears a graph selection the session had none of before the turn', async () => {
    const w = await chatWorld();
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'hi' }] });
    await w.store.table('sessions').update(w.session.id, { selection: { turn: sent.turn, items: [], at: 2 }, transcript: [{ role: 'user', content: 'hi' }] });
    await endTurn(w, sent.turn, 'done');
    expect((await w.chat.undo.undoTurn(sent.turn, w.admin.id)).session).toEqual({ messages: 1, unloaded: [], reloaded: [] });
    expect((await w.store.table('sessions').get(w.session.id))?.selection).toBeUndefined();
  });

  it('keeps a message sent while the agent works in its turn, so undoing that turn takes both back', async () => {
    const w = await chatWorld();
    const first = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'first' }] });
    const second = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'second' }] });
    // it joined the turn going on: nothing interrupted, no new turn
    expect(second.turn).toBe(first.turn);
    expect(second.message.joined).toBe(true);
    expect(w.agents.interrupted).toEqual([]);
    expect((await w.store.table('turns').find({ where: { session: w.session.id }, limit: 5 })).items).toHaveLength(1);
    expect((await w.store.table('turns').get(first.turn))?.start?.transcript).toBe(0);
  });

  it('refuses a turn a later standing turn was built on, and takes it once the later one is undone', async () => {
    const w = await grown();
    const later = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'and then?' }] });
    await endTurn(w, later.turn, 'done');
    const laterStands: unknown = expect.stringContaining('later turn');
    await expect(w.chat.undo.undoTurn(w.turn, w.admin.id)).rejects.toMatchObject({ code: 'conflict', message: laterStands });
    await w.chat.undo.undoTurn(later.turn, w.admin.id);
    expect((await w.chat.undo.undoTurn(w.turn, w.admin.id)).session?.messages).toBe(25);
    expect((await w.store.table('sessions').get(w.session.id))?.transcript).toEqual(w.before);
  });
});

describe('undoing a turn of a compacted chat', () => {
  /** A compaction record of the world's chat, made at `createdAt`. */
  function compaction(w: Awaited<ReturnType<typeof chatWorld>>, id: string, createdAt: number, upTo: number, previous?: string): Compaction {
    return {
      id: IDS.compaction.parse(id), session: w.session.id, status: 'done', trigger: 'threshold', by: w.admin.id, upTo, summary: `summary ${id}`, target: 2_000, maxOutput: 2_500,
      model: 'test-model', why: 'chat-model', whyText: '', tokensBefore: 90_000, tokensAfter: 5_000, window: 100_000, cost: 0.01, cutShort: false, undone: false, createdAt,
      ...(previous === undefined ? {} : { previous: IDS.compaction.parse(previous) }),
    };
  }

  it('keeps a compaction made before the turn, and the turn after it undoes as usual', async () => {
    const w = await chatWorld();
    const before = compaction(w, 'cmp_before', 1, 2);
    await w.store.table('compactions').insert(before);
    const compacted = { compaction: before.id, upTo: 2, text: compactionMessage(before.summary) };
    await w.store.table('sessions').update(w.session.id, { transcript: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }], compacted });
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'c' }] });
    expect((await w.store.table('turns').get(sent.turn))?.start?.compacted).toEqual(compacted);
    await w.store.table('sessions').update(w.session.id, { transcript: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }, { role: 'assistant', content: 'd' }] });
    await endTurn(w, sent.turn, 'done');
    const report = await w.chat.undo.undoTurn(sent.turn, w.admin.id);
    expect(report.session).toEqual({ messages: 2, unloaded: [], reloaded: [] });
    expect((await w.store.table('sessions').get(w.session.id))?.compacted).toEqual(compacted);
    expect((await w.store.table('compactions').get(before.id))?.undone).toBe(false);
  });

  it('undoes the compactions that covered it (made since it started) with it, putting back the one in force then', async () => {
    const w = await chatWorld();
    const before = compaction(w, 'cmp_before', 1, 2);
    await w.store.table('compactions').insert(before);
    const compacted = { compaction: before.id, upTo: 2, text: compactionMessage(before.summary) };
    await w.store.table('sessions').update(w.session.id, { transcript: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }], compacted });
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'c' }] });
    // a compaction between the turn's steps, then a manual one after it: both covered the turn
    const startedAt = (await w.store.table('turns').get(sent.turn))?.createdAt ?? 0;
    const during = compaction(w, 'cmp_during', startedAt + 1, 3, 'cmp_before');
    const after = compaction(w, 'cmp_after', startedAt + 2, 4, 'cmp_during');
    await w.store.table('compactions').insert(during);
    await w.store.table('compactions').insert(after);
    await w.store.table('sessions').update(w.session.id, {
      transcript: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }, { role: 'assistant', content: 'd' }],
      compacted: { compaction: after.id, upTo: 4, text: compactionMessage(after.summary) }, tools: ['hub/chat_search', 'hub/chat_read'],
    });
    await endTurn(w, sent.turn, 'done');
    const report = await w.chat.undo.undoTurn(sent.turn, w.admin.id);
    expect(report.session).toMatchObject({ messages: 2, compactions: 2 });
    expect(undoNote(report)).toContain('Undid 2 compactions made since the turn started');
    expect((await w.store.table('sessions').get(w.session.id))?.compacted).toEqual(compacted);
    expect((await w.store.table('compactions').get(during.id))).toMatchObject({ undone: true, undoneBy: w.admin.id });
    expect((await w.store.table('compactions').get(after.id))?.undone).toBe(true);
    expect((await w.store.table('compactions').get(before.id))?.undone).toBe(false);
    await settle();
    expect(w.bus.of('compaction').map((e) => e.compaction.id)).toEqual([during.id, after.id]);
  });
});

/** End a sent turn the way its agent run would: the run settles, then the turn. */
async function endTurn(w: Awaited<ReturnType<typeof chatWorld>>, turn: TurnId, status: 'done' | 'failed'): Promise<void> {
  const root = (await w.store.table('turns').get(turn))?.root;
  if (root !== undefined) { await w.store.table('runs').update(root, { status }); }
  await w.chat.turns.settle(turn, status);
}

describe('the undo note', () => {
  it('says what was undone, what failed and what was left', () => {
    const run = IDS.run.parse('run_1');
    expect(undoNote({ turn: IDS.turn.parse('trn_1'), undone: [], failed: [], notUndoable: [] })).toBe('Undid the turn. It had changed nothing.');
    expect(undoNote({
      turn: IDS.turn.parse('trn_1'),
      undone: [{ run, fn: 'fs/write', summary: 'Removed a.md.' }, { run, fn: 'fs/cd', summary: 'Put back one state field.' }],
      failed: [{ run, fn: 'fs/rm', error: { class: 'fatal', message: 'gone' } }],
      notUndoable: [{ run, fn: 'fs/mail' }],
    })).toBe('Undid 2 changes:\n- fs/write: Removed a.md.\n- fs/cd: Put back one state field.\nCould not undo:\n- fs/rm: gone\nThese have no undo and were left as they are:\n- fs/mail');
    // a turn that only rewound the session says so, and nothing about changing nothing
    const rewound = (messages: number) => undoNote({ turn: IDS.turn.parse('trn_1'), undone: [], failed: [], notUndoable: [], session: { messages, unloaded: [], reloaded: [] } });
    expect(rewound(1)).toBe('Took the turn\'s one message out of the conversation, so the agent starts again from before it.');
    expect(rewound(0)).toBe('Undid the turn. It had changed nothing.');
  });

  it('says what A/B variants did that stays, by variant, and carries it as a kept-effects part', () => {
    const turn = IDS.turn.parse('trn_1');
    const kept = [
      { variant: 0, label: 'Fast', effects: [{ run: IDS.run.parse('run_1'), fn: QualifiedName.parse('fs/write') }, { run: IDS.run.parse('run_2'), fn: QualifiedName.parse('fs/rm') }] },
      { variant: 2, label: 'Variant C', effects: [{ run: IDS.run.parse('run_3'), fn: QualifiedName.parse('mail/send') }] },
    ] satisfies UndoReport['kept'];
    const report: UndoReport = { turn, undone: [], failed: [], notUndoable: [], kept };
    expect(undoNote(report)).toBe('What the variants did stays as it is: 2 changes by Fast, one change by Variant C.');
    expect(undoNoteParts(report)).toEqual([{ type: 'text', text: undoNote(report) }, { type: 'kept-effects', variants: kept }]);
    expect(undoNoteParts({ turn, undone: [], failed: [], notUndoable: [], kept: [] })).toEqual([{ type: 'text', text: 'Undid the turn. It had changed nothing.' }]);
  });
});
