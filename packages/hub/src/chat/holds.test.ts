/** "Wait for these": a message held until the chat's background runs end, before any model is called for it. */
import { IDS, type RunId, type RunStatus } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatError } from './errors.ts';
import { agentActorId } from './support.ts';
import { CLIENT, LIMITS, chatWorld, makeRun, settle } from './testing.ts';

const chatAgent = agentActorId('hub/chat');
type World = Awaited<ReturnType<typeof chatWorld>>;

const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) { stop(); } });

/** A background run of the chat (or of another session), as an earlier turn's call left it. */
async function backgroundRun(w: World, id: string, status: RunStatus = 'running', session = w.session.id): Promise<RunId> {
  const run = IDS.run.parse(id);
  const earlier = IDS.turn.parse('trn_earlier');
  if (await w.store.table('turns').get(earlier) === undefined) {
    await w.store.table('turns').insert({
      id: earlier, session: w.session.id, actor: w.admin.id, user: { id: w.admin.id, name: 'Ada', email: 'ada@example.com', role: 'admin', groups: [], timeZone: 'America/New_York', locale: 'en-US' },
      time: { now: 0, local: '2026-11-07T09:00:00-05:00', timeZone: 'America/New_York' }, status: 'done', limits: LIMITS, cost: 0, errors: { max: 3 }, createdAt: 0, endedAt: 0,
    });
  }
  await w.store.table('runs').insert(makeRun({ id: run, fn: 'fs/read', turn: IDS.turn.parse('trn_earlier'), actor: w.admin.id, session, status, background: true }));
  return run;
}

/** End a run as the run service would, telling the bus. */
async function end(w: World, run: RunId, status: 'done' | 'failed' | 'cancelled' = 'done'): Promise<void> {
  await w.store.table('runs').update(run, { status });
  w.bus.publish('run.update', { run, fn: 'fs/read', session: w.session.id, update: { type: 'status', status } });
}

function send(w: World, text: string, waitFor?: RunId[]) {
  return w.chat.turns.send({ session: w.session.id, author: w.admin.id, parts: [{ type: 'text', text }], client: CLIENT, ...(waitFor === undefined ? {} : { waitFor }) });
}

async function until(condition: () => boolean | Promise<boolean>, what: string, timeout = 4_000): Promise<void> {
  const start = Date.now();
  while (!(await condition())) {
    if (Date.now() - start > timeout) { throw new Error(`timed out waiting for ${what}`); }
    await settle(10);
  }
}

describe('a message held for background runs', () => {
  it('keeps the turn and calls no model until every run it waits on has ended, then wakes the agent', async () => {
    const w = await chatWorld();
    const a = await backgroundRun(w, 'run_a');
    const b = await backgroundRun(w, 'run_b');
    const sent = await send(w, 'Now compare the two', [a, b]);
    expect(sent.message.hold).toEqual({ runs: [a, b], state: 'waiting' });
    expect(await w.store.table('turns').get(sent.turn)).toMatchObject({ status: 'running', waitingFor: [a, b] });
    expect((await w.store.table('turns').get(sent.turn))?.root).toBeUndefined();
    expect(w.agents.started).toEqual([]);
    // the first run reports back: still one to go, so no turn of its own and nothing starts
    await end(w, a);
    expect(await w.chat.turns.followUp({ turn: IDS.turn.parse('trn_earlier'), agent: chatAgent })).toBeUndefined();
    expect(w.agents.started).toEqual([]);
    expect(await w.store.table('turns').get(sent.turn)).toMatchObject({ owed: true });
    // the last one reports back: the held turn starts, its time counted from now
    w.advance(90_000);
    await end(w, b);
    expect(await w.chat.turns.followUp({ turn: IDS.turn.parse('trn_earlier'), agent: chatAgent })).toBe(sent.turn);
    expect(w.agents.started).toEqual([expect.objectContaining({ fn: 'hub/chat', turn: sent.turn, caller: chatAgent })]);
    const turn = await w.store.table('turns').get(sent.turn);
    expect(turn?.status).toBe('running');
    expect(turn?.continuedAt ?? 0).toBeGreaterThan((turn?.createdAt ?? 0) + 89_000);
    expect(turn?.waitingFor).toBeUndefined();
    expect(turn?.owed).toBeUndefined();
    expect((await w.store.table('messages').get(sent.message.id))?.hold).toMatchObject({ runs: [a, b], state: 'sent' });
    expect(w.bus.of('message').at(-1)?.message).toMatchObject({ id: sent.message.id, hold: { state: 'sent' } });
    expect((await w.store.table('sessions').get(w.session.id))?.status).toBe('running');
  });

  it('starts once a run that reports nothing back ends, failed runs too (watching the runs)', async () => {
    const w = await chatWorld();
    stops.push(w.chat.start());
    const a = await backgroundRun(w, 'run_a');
    const sent = await send(w, 'Go on when it is done', [a]);
    expect(w.agents.started).toEqual([]);
    await end(w, a, 'failed');
    await until(() => w.agents.started.length === 1, 'the held turn to start');
    expect((await w.store.table('messages').get(sent.message.id))?.hold?.state).toBe('sent');
  });

  it('starts held messages whose runs ended while the hub was down', async () => {
    const w = await chatWorld();
    const a = await backgroundRun(w, 'run_a');
    const sent = await send(w, 'After it', [a]);
    await w.store.table('runs').update(a, { status: 'done' });
    stops.push(w.chat.start());
    await until(() => w.agents.started.length === 1, 'the held turn to start');
    expect(w.agents.started[0]).toMatchObject({ turn: sent.turn });
  });

  it('leaves out runs of other chats and runs that ended: none left, it goes at once', async () => {
    const w = await chatWorld();
    const other = await w.chat.sessions.create({ owner: w.admin.id });
    const elsewhere = await backgroundRun(w, 'run_elsewhere', 'running', other.id);
    const ended = await backgroundRun(w, 'run_ended', 'done');
    const sent = await send(w, 'hi', [elsewhere, ended, IDS.run.parse('run_unknown')]);
    expect(sent.message.hold).toBeUndefined();
    expect(w.agents.started).toHaveLength(1);
  });

  it('sends now when the person says so, without waiting any longer', async () => {
    const w = await chatWorld();
    const a = await backgroundRun(w, 'run_a');
    const sent = await send(w, 'Answer now', [a]);
    expect(await w.chat.turns.hold({ session: w.session.id, turn: sent.turn, action: 'now', by: w.admin.id })).toBe(true);
    expect(w.agents.started).toEqual([expect.objectContaining({ turn: sent.turn })]);
    // once only: it is no longer held
    expect(await w.chat.turns.hold({ session: w.session.id, turn: sent.turn, action: 'now', by: w.admin.id })).toBe(false);
    await end(w, a);
    expect(w.agents.started).toHaveLength(1);
  });

  it('is called off: the turn is cancelled, the AI never reads it, and what reported back meanwhile is followed up', async () => {
    const w = await chatWorld();
    const a = await backgroundRun(w, 'run_a');
    const b = await backgroundRun(w, 'run_b');
    const sent = await send(w, 'Then summarise', [a, b]);
    await end(w, a);
    expect(await w.chat.turns.followUp({ turn: IDS.turn.parse('trn_earlier'), agent: chatAgent })).toBeUndefined();
    expect(await w.chat.turns.hold({ session: w.session.id, turn: sent.turn, action: 'cancel', by: w.admin.id })).toBe(true);
    expect(await w.store.table('turns').get(sent.turn)).toMatchObject({ status: 'cancelled' });
    expect((await w.store.table('messages').get(sent.message.id))?.hold?.state).toBe('cancelled');
    // the run that reported back while it was held gets its follow-up, in a turn of its own with no message
    expect(w.agents.started).toHaveLength(1);
    const followUp = await w.store.table('turns').get(w.agents.started[0]?.turn ?? IDS.turn.parse('trn_none'));
    expect(followUp?.message).toBeUndefined();
    expect(followUp?.id).not.toBe(sent.turn);
    // a later message doesn't answer the called-off one
    await w.store.table('runs').update(w.agents.started[0]?.turn === undefined ? IDS.run.parse('run_none') : (await w.store.table('turns').get(w.agents.started[0].turn))?.root ?? IDS.run.parse('run_none'), { status: 'done' });
    const next = await send(w, 'Something else');
    expect(next.message.covers ?? []).not.toContain(sent.message.id);
  });

  it('is sent at once by a message sent without waiting, which joins its turn', async () => {
    const w = await chatWorld();
    const a = await backgroundRun(w, 'run_a');
    const held = await send(w, 'First, after the run', [a]);
    const next = await send(w, 'Actually, go now');
    expect(w.agents.started).toEqual([expect.objectContaining({ turn: held.turn })]);
    expect(next.message).toMatchObject({ turn: held.turn, joined: true });
    expect((await w.store.table('messages').get(held.message.id))?.hold?.state).toBe('sent');
  });

  it('joins a second held message to the held turn, waiting for both sets of runs', async () => {
    const w = await chatWorld();
    const a = await backgroundRun(w, 'run_a');
    const b = await backgroundRun(w, 'run_b');
    const first = await send(w, 'One', [a]);
    const second = await send(w, 'Two', [b]);
    expect(second.message).toMatchObject({ turn: first.turn, joined: true, hold: { runs: [a, b], state: 'waiting' } });
    expect((await w.store.table('turns').get(first.turn))?.waitingFor).toEqual([a, b]);
    await end(w, a);
    await w.chat.turns.followUp({ turn: IDS.turn.parse('trn_earlier'), agent: chatAgent });
    expect(w.agents.started).toEqual([]);
    await end(w, b);
    await w.chat.turns.followUp({ turn: IDS.turn.parse('trn_earlier'), agent: chatAgent });
    expect(w.agents.started).toHaveLength(1);
    expect((await w.store.table('messages').get(second.message.id))?.hold?.state).toBe('sent');
  });

  it('can be sent now or called off only by the person who sent it', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    const row = await w.store.table('sessions').get(w.session.id);
    await w.store.table('sessions').update(w.session.id, { participants: [...(row?.participants ?? []), { actor: bo.id, role: 'member', notify: 'all', joinedAt: 0 }] });
    const a = await backgroundRun(w, 'run_a');
    const sent = await send(w, 'Wait for it', [a]);
    await expect(w.chat.turns.hold({ session: w.session.id, turn: sent.turn, action: 'cancel', by: bo.id })).rejects.toBeInstanceOf(ChatError);
    const stranger = await w.user('Cy');
    await expect(w.chat.turns.hold({ session: w.session.id, turn: sent.turn, action: 'now', by: stranger.id })).rejects.toBeInstanceOf(ChatError);
    expect((await w.store.table('turns').get(sent.turn))?.waitingFor).toEqual([a]);
  });
});
