import { IDS, QualifiedName, SessionPatch, SystemName, type Run } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { ChatError } from './errors.ts';
import { DEFAULT_AGENT, UNTITLED, sessionPriorityRule } from './sessions.ts';
import { agentActorId } from './support.ts';
import { ReadCountingStore } from '../testing.ts';
import { createChat } from './chat.ts';
import { CLIENT, chatWorld, makeRun, settle } from './testing.ts';
import { HubQuery } from '../query/service.ts';
import { listSources } from '../query/sources.ts';
import { queryEnv } from '../query/env.ts';
import { NO_FN_SEARCH } from '../index/testing.ts';

describe('sessions', () => {
  it('start with the owner and the default agent, whose actor is made on first use', async () => {
    const w = await chatWorld();
    expect(w.session).toMatchObject({ title: UNTITLED, owner: w.admin.id, agent: DEFAULT_AGENT, systems: 'all', status: 'idle', archived: false });
    expect(w.session.participants.map((p) => [p.actor, p.role])).toEqual([[w.admin.id, 'owner'], [agentActorId('hub/chat'), 'agent']]);
    expect(await w.store.table('actors').get(agentActorId('hub/chat'))).toMatchObject({ kind: 'agent', fn: 'hub/chat', name: 'Chat', about: 'The chat agent.' });
    await settle();
    const changed = w.bus.of('session.changed').at(-1);
    expect(changed?.session.id).toBe(w.session.id);
    expect(changed?.participants).toEqual([w.admin.id]);
  });

  it('take a title, systems and agent, but only an agent fn can answer', async () => {
    const w = await chatWorld();
    w.catalog.addFn('crm', { name: 'coach', kind: 'hub/llm' });
    w.catalog.addFn('crm', { name: 'find' });
    const made = await w.chat.sessions.create({ owner: w.admin.id, title: '  Deals  ', systems: [SystemName.parse('crm')], agent: 'crm/coach' });
    expect(made).toMatchObject({ title: 'Deals', systems: ['crm'], agent: 'crm/coach' });
    await expect(w.chat.sessions.create({ owner: w.admin.id, agent: 'crm/find' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(w.chat.sessions.create({ owner: w.admin.id, agent: 'crm/nope' })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('are made only by enabled users', async () => {
    const w = await chatWorld();
    const off = await w.user('Off', { disabled: true });
    await expect(w.chat.sessions.create({ owner: off.id })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(w.chat.sessions.create({ owner: agentActorId('hub/chat') })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('are seen only by their participants', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    expect(await w.chat.sessions.get(w.session.id, w.admin.id)).toEqual(w.session);
    expect(await w.chat.sessions.get(w.session.id, bo.id)).toBeUndefined();
    expect(await w.chat.sessions.get(IDS.session.parse('ses_missing'), w.admin.id)).toBeUndefined();
    await expect(w.chat.sessions.messages(w.session.id, bo.id, {})).rejects.toBeInstanceOf(ChatError);
  });

  it('list newest first, leaving out archived ones, with an exact cursor', async () => {
    const w = await chatWorld();
    for (const title of ['Plan the trip', 'Fix the build', 'Trip photos', 'Old notes']) {
      w.advance(1_000);
      const s = await w.chat.sessions.create({ owner: w.admin.id, title });
      if (title === 'Old notes') { await w.chat.sessions.update(s.id, { archived: true }, w.admin.id); }
    }
    const all = await w.chat.sessions.list(w.admin.id, {});
    expect(all.items.map((s) => s.title)).toEqual(['Trip photos', 'Fix the build', 'Plan the trip', UNTITLED]);
    const first = await w.chat.sessions.list(w.admin.id, { limit: 1 });
    expect(first.items.map((s) => s.title)).toEqual(['Trip photos']);
    const more = await w.chat.sessions.list(w.admin.id, { limit: 1, ...(first.cursor === undefined ? {} : { cursor: first.cursor }) });
    expect(more.items.map((s) => s.title)).toEqual(['Fix the build']);
    expect(Object.keys(all.items[0] ?? {})).not.toContain('transcript');
  });

  it('change only by their owner, except each person\'s notify choice', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    const session = await w.store.table('sessions').update(w.session.id, { participants: [...w.session.participants, { actor: bo.id, role: 'member', notify: 'all', joinedAt: 0 }] });
    await expect(w.chat.sessions.update(session.id, { title: 'Mine now' }, bo.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(w.chat.sessions.update(session.id, { priority: 'urgent' }, bo.id)).rejects.toMatchObject({ code: 'forbidden' });
    const quiet = await w.chat.sessions.update(session.id, { notify: 'none' }, bo.id);
    expect(quiet.participants.find((p) => p.actor === bo.id)?.notify).toBe('none');
    expect(quiet.participants.find((p) => p.actor === w.admin.id)?.notify).toBe('all');
  });

  it("keep a model of their own until set back to the agent's choice", async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    expect((await w.chat.sessions.update(w.session.id, { model: { model: 'openai/gpt-oss-20b:free' } }, w.admin.id)).model).toEqual({ model: 'openai/gpt-oss-20b:free' });
    await expect(w.chat.sessions.update(w.session.id, { model: { category: 'fast' } }, bo.id)).rejects.toMatchObject({ code: 'not-found' });
    const cleared = await w.chat.sessions.update(w.session.id, { model: null }, w.admin.id);
    expect('model' in cleared).toBe(false);
    expect((await w.store.table('sessions').get(w.session.id))?.model).toBeUndefined();
  });

  it('keep a chat mode and contextor of their own until set back to the agent fn’s', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    const set = await w.chat.sessions.update(w.session.id, { mode: { type: 'static', protocol: 'native', placement: 'tail', loadDetail: 'full' }, contextor: { type: 'plain' } }, w.admin.id);
    expect(set).toMatchObject({ mode: { type: 'static', placement: 'tail' }, contextor: { type: 'plain' } });
    expect((await w.store.table('sessions').get(w.session.id))?.mode?.type).toBe('static');
    await expect(w.chat.sessions.update(w.session.id, { mode: null }, bo.id)).rejects.toMatchObject({ code: 'not-found' });
    const cleared = await w.chat.sessions.update(w.session.id, { mode: null }, w.admin.id);
    expect('mode' in cleared).toBe(false);
    expect(cleared.contextor).toEqual({ type: 'plain' });
    expect('contextor' in await w.chat.sessions.update(w.session.id, { contextor: null }, w.admin.id)).toBe(false);
  });

  it('keep the fn mode the chat mode picker chose, until set back (build 6 feedback)', async () => {
    const w = await chatWorld();
    const set = await w.chat.sessions.update(w.session.id, { fnMode: 'read' }, w.admin.id);
    expect(set.fnMode).toBe('read');
    expect((await w.store.table('sessions').get(w.session.id))?.fnMode).toBe('read');
    const cleared = await w.chat.sessions.update(w.session.id, { fnMode: null }, w.admin.id);
    expect('fnMode' in cleared).toBe(false);
  });

  it('switch agents by swapping the agent participant', async () => {
    const w = await chatWorld();
    w.catalog.addFn('crm', { name: 'coach', kind: 'hub/llm' });
    const switched = await w.chat.sessions.update(w.session.id, { agent: 'crm/coach', title: '  ', systems: [SystemName.parse('crm')] }, w.admin.id);
    expect(switched.agent).toBe('crm/coach');
    expect(switched.title).toBe(UNTITLED);
    expect(switched.systems).toEqual(['crm']);
    expect(switched.participants.filter((p) => p.role === 'agent').map((p) => p.actor)).toEqual([agentActorId('crm/coach')]);
  });

  it('keep one priority rule each, keeping its ceiling', async () => {
    const w = await chatWorld();
    await w.store.table('priorityRules').put({ id: sessionPriorityRule(w.session.id), target: { scope: 'session', session: w.session.id }, max: 'interactive', setBy: w.admin.id });
    await w.chat.sessions.update(w.session.id, { priority: 'background' }, w.admin.id);
    expect(await w.store.table('priorityRules').get(sessionPriorityRule(w.session.id))).toEqual({
      id: sessionPriorityRule(w.session.id), target: { scope: 'session', session: w.session.id }, default: 'background', max: 'interactive', setBy: w.admin.id,
    });
  });

  it('page their messages newest first', async () => {
    const w = await chatWorld();
    for (let i = 0; i < 3; i++) {
      w.advance(10);
      await w.store.table('messages').insert({
        id: IDS.message.parse(`msg_${i}`), session: w.session.id, turn: IDS.turn.parse('trn_1'), author: w.admin.id, role: 'user', parts: [{ type: 'text', text: `m${i}` }], runs: [],
        status: 'done', replyAll: false, answerers: [], createdAt: i,
      });
    }
    const first = await w.chat.sessions.messages(w.session.id, w.admin.id, { limit: 2 });
    expect(first.items.map((m) => m.id)).toEqual(['msg_2', 'msg_1']);
    const rest = await w.chat.sessions.messages(w.session.id, w.admin.id, { limit: 2, ...(first.cursor === undefined ? {} : { cursor: first.cursor }) });
    expect(rest.items.map((m) => m.id)).toEqual(['msg_0']);
  });
});

describe('session controls', () => {
  async function busy() {
    const w = await chatWorld();
    const turn = IDS.turn.parse('trn_busy');
    const run = (id: string, status: 'running' | 'paused' | 'done', allowed: { cancel: boolean; pause: boolean }) => makeRun({
      id: IDS.run.parse(id), fn: 'fs/write', turn, actor: w.admin.id, session: w.session.id, status, allowed: { ...allowed, background: true },
    });
    await w.store.table('runs').insert(run('run_a', 'running', { cancel: true, pause: true }));
    await w.store.table('runs').insert(run('run_b', 'running', { cancel: false, pause: false }));
    await w.store.table('runs').insert(run('run_c', 'paused', { cancel: true, pause: true }));
    await w.store.table('runs').insert(run('run_d', 'done', { cancel: true, pause: true }));
    return w;
  }

  it('offer pause and cancel only as far as the running runs allow', async () => {
    const w = await busy();
    const controls = await w.chat.sessions.controls(w.session.id);
    expect(controls).toMatchObject({ pause: true, cancel: true, uncancellable: ['run_b'], undoLastTurn: false });
    expect(controls.runs?.toSorted((a, b) => a.run.localeCompare(b.run))).toEqual([
      { run: 'run_a', fn: 'fs/write', status: 'running', pause: true, resume: false, cancel: true },
      { run: 'run_b', fn: 'fs/write', status: 'running', pause: false, resume: false, cancel: false },
      { run: 'run_c', fn: 'fs/write', status: 'paused', pause: false, resume: true, cancel: true },
    ]);
  });

  it('control only the runs named, when some are', async () => {
    const w = await busy();
    await w.chat.sessions.control(w.session.id, 'cancel', w.admin.id, [IDS.run.parse('run_c'), IDS.run.parse('run_d'), IDS.run.parse('run_x')]);
    expect(w.runs.controlled).toEqual([{ action: 'cancel', run: 'run_c' }]);
    w.runs.controlled.length = 0;
    await w.chat.sessions.control(w.session.id, 'pause', w.admin.id, [IDS.run.parse('run_c')]);
    expect(w.runs.controlled).toEqual([]);
  });

  it('send the controls again when a run of the session changes status, once per tick', async () => {
    const w = await busy();
    const stop = w.chat.sessions.follow();
    const update = { run: IDS.run.parse('run_a'), fn: QualifiedName.parse('fs/write'), session: w.session.id, update: { type: 'status', status: 'running' } } as const;
    w.bus.publish('run.update', update);
    w.bus.publish('run.update', update);
    w.bus.publish('run.update', { run: update.run, fn: update.fn, update: update.update });
    await vi.waitFor(() => { expect(w.bus.of('session.controls')).toHaveLength(1); });
    expect(w.bus.of('session.controls')[0]?.controls.runs?.length).toBe(3);
    stop();
  });

  it('leave the session running when one of several runs that can pause is paused', async () => {
    const w = await busy();
    await w.store.table('runs').insert(makeRun({
      id: IDS.run.parse('run_e'), fn: 'fs/read', turn: IDS.turn.parse('trn_busy'), actor: w.admin.id, session: w.session.id, status: 'running',
      allowed: { cancel: true, pause: true, background: true },
    }));
    await w.chat.sessions.control(w.session.id, 'pause', w.admin.id, [IDS.run.parse('run_a')]);
    expect(w.runs.controlled).toEqual([{ action: 'pause', run: 'run_a' }]);
    expect((await w.store.table('sessions').get(w.session.id))?.status).toBe('running');
  });

  it('pause what can pause, resume what is paused, cancel what can cancel', async () => {
    const w = await busy();
    await w.chat.sessions.control(w.session.id, 'pause', w.admin.id);
    expect(w.runs.controlled).toEqual([{ action: 'pause', run: 'run_a' }]);
    expect((await w.store.table('sessions').get(w.session.id))?.status).toBe('paused');
    w.runs.controlled.length = 0;
    await w.chat.sessions.control(w.session.id, 'resume', w.admin.id);
    expect(w.runs.controlled).toEqual([{ action: 'resume', run: 'run_c' }]);
    expect((await w.store.table('sessions').get(w.session.id))?.status).toBe('running');
    w.runs.controlled.length = 0;
    const controls = await w.chat.sessions.control(w.session.id, 'cancel', w.admin.id);
    expect(w.runs.controlled.map((c) => c.run).sort()).toEqual(['run_a', 'run_c']);
    await settle();
    expect(w.bus.of('session.controls').at(-1)).toEqual({ session: w.session.id, controls });
  });

  it('are deleted by their owner only, cancelling what runs and taking their messages and state along', async () => {
    const w = await busy();
    const bo = await w.user('Bo');
    await w.store.table('messages').insert({
      id: IDS.message.parse('msg_1'), session: w.session.id, turn: IDS.turn.parse('trn_busy'), author: w.admin.id, role: 'user', parts: [{ type: 'text', text: 'hi' }], runs: [],
      status: 'done', replyAll: false, answerers: [], createdAt: 1,
    });
    await w.chat.sessions.update(w.session.id, { priority: 'interactive' }, w.admin.id);
    // a model call of the settled run and one of a run still running; a line of its spend
    const call = (id: string, run: string) => ({
      id: IDS.llmInteraction.parse(id), turn: IDS.turn.parse('trn_busy'), run: IDS.run.parse(run), session: w.session.id, iteration: 0, provider: 'p', model: 'm',
      request: { messages: [{ role: 'user' as const, content: 'my secret plans' }] }, cost: 0.01, status: 'done' as const, priority: 'interactive' as const, queuedAt: 1,
    });
    await w.store.table('llmInteractions').putAll([call('llm_d', 'run_d'), call('llm_a', 'run_a')]);
    await w.store.table('ledger').insert({ id: IDS.ledger.parse('led_1'), at: 1, cost: 0.01, tokens: 10, actor: w.admin.id, fn: 'fs/write', run: IDS.run.parse('run_d'), session: w.session.id });
    await expect(w.chat.sessions.delete(w.session.id, bo.id)).rejects.toMatchObject({ code: 'not-found' });
    expect(await w.chat.sessions.delete(w.session.id, w.admin.id)).toBe(true);
    expect(w.runs.controlled.map((c) => [c.action, c.run]).sort()).toEqual([['cancel', 'run_a'], ['cancel', 'run_c']]);
    // its queued work left the queue on every hub, by its tag
    expect(w.runs.sessionWorkCancelled).toEqual([w.session.id]);
    expect(await w.store.table('sessions').get(w.session.id)).toBeUndefined();
    expect(await w.store.table('messages').get('msg_1')).toBeUndefined();
    expect(await w.store.table('priorityRules').get(sessionPriorityRule(w.session.id))).toBeUndefined();
    // a settled run goes with its model calls (their args, results and prompts are the chat's text); the ones still
    // settling stay for the retention sweep, and the spend stays in the ledger
    expect(await w.store.table('runs').get('run_d')).toBeUndefined();
    expect(await w.store.table('llmInteractions').get(IDS.llmInteraction.parse('llm_d'))).toBeUndefined();
    expect(await w.store.table('runs').get('run_a')).toBeDefined();
    expect(await w.store.table('llmInteractions').get(IDS.llmInteraction.parse('llm_a'))).toBeDefined();
    expect(await w.store.table('ledger').get(IDS.ledger.parse('led_1'))).toBeDefined();
    expect(w.logs.find((l) => l.msg === 'chat.session.deleted')?.['removed']).toEqual({ llmInteractions: 1, runs: 1 });
    await settle();
    expect(w.bus.of('session.deleted')).toEqual([{ session: w.session.id, participants: [w.admin.id] }]);
    await expect(w.chat.sessions.delete(w.session.id, w.admin.id)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('are deleted without reading their messages, deliveries or state, a statement each', async () => {
    const w = await chatWorld();
    const turn = IDS.turn.parse('trn_long');
    await w.store.table('messages').putAll(Array.from({ length: 1_200 }, (_, i) => ({
      id: IDS.message.parse(`msg_long${String(i)}`), session: w.session.id, turn, author: w.admin.id, role: 'user' as const, parts: [{ type: 'text' as const, text: 'hi' }], runs: [],
      status: 'done' as const, replyAll: false, answerers: [], createdAt: i,
    })));
    await w.store.table('deliveries').putAll(Array.from({ length: 600 }, (_, i) => ({
      id: IDS.delivery.parse(`dlv_long${String(i)}`), system: SystemName.parse('fs'), kind: { action: 'open', input: {} }, session: w.session.id, actor: w.admin.id, status: 'delivered' as const, attempts: 1, createdAt: i,
    })));
    const store = new ReadCountingStore(w.store);
    const chat = createChat({ ...w.deps, store });
    expect(await chat.sessions.delete(w.session.id, w.admin.id)).toBe(true);
    expect(store.read('messages')).toBe(0);
    expect(store.read('deliveries')).toBe(0);
    expect(store.read('stateFields')).toBe(0);
    await expect(w.store.table('messages').count({ session: w.session.id })).resolves.toBe(0);
    await expect(w.store.table('deliveries').count({ session: w.session.id })).resolves.toBe(0);
    expect(w.logs.find((l) => l.msg === 'chat.session.deleted')?.['messages']).toBe(1_200);
  });

  it('offer undo of the last turn once it has ended and nothing runs', async () => {
    const w = await chatWorld();
    expect((await w.chat.sessions.controls(w.session.id)).undoLastTurn).toBe(false);
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, parts: [{ type: 'text', text: 'hi' }], client: { timeZone: 'UTC', locale: 'en', now: 0 } });
    const agentRun = w.agents.started.length > 0 ? (await w.store.table('turns').get(sent.turn))?.root : undefined;
    if (agentRun !== undefined) { await w.store.table('runs').update(agentRun, { status: 'done' }); }
    await w.chat.turns.settle(sent.turn, 'done');
    expect((await w.chat.sessions.controls(w.session.id)).undoLastTurn).toBe(true);
  });

  it('track presence for the tool-timeout rule', async () => {
    const w = await chatWorld();
    expect(await w.chat.sessions.active(w.session.id)).toBe(false);
    await w.chat.sessions.presence({ session: w.session.id, user: w.admin.id, focused: true, typing: false });
    expect(await w.chat.sessions.active(w.session.id)).toBe(true);
    w.advance(w.deps.settings.queue.FNLOOM_ACTIVE_WINDOW + 1);
    expect(await w.chat.sessions.active(w.session.id)).toBe(false);
    const bo = await w.user('Bo');
    await expect(w.chat.sessions.presence({ session: w.session.id, user: bo.id, focused: true, typing: true })).rejects.toMatchObject({ code: 'not-found' });
    await settle();
    expect(w.bus.of('presence')).toHaveLength(1);
  });
});

describe('sharing a session', () => {
  it('lets in a person who sends (member) or only reads (viewer), lists it for them, and takes them out again', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    const shared = await w.chat.sessions.share(w.session.id, bo.id, 'send', w.admin.id);
    expect(shared.participants.find((p) => p.actor === bo.id)?.role).toBe('member');
    expect(await w.chat.sessions.get(w.session.id, bo.id)).toBeDefined();
    expect((await w.chat.sessions.list(bo.id, {})).items.map((s) => s.id)).toEqual([w.session.id]);
    expect(await w.store.table('sessionShares').get({ session: w.session.id, user: bo.id })).toMatchObject({ access: 'send', by: w.admin.id });
    await settle();
    expect(w.bus.of('session.shared').at(-1)).toMatchObject({ user: bo.id, access: 'send', by: w.admin.id });
    expect(w.bus.of('permission.changed').at(-1)?.change).toMatchObject({ kind: 'chat', session: w.session.id, owner: w.admin.id, user: bo.id, access: 'send' });
    expect(w.bus.of('session.changed').at(-1)?.participants).toEqual([w.admin.id, bo.id]);

    const reading = await w.chat.sessions.share(w.session.id, bo.id, 'view', w.admin.id);
    expect(reading.participants.filter((p) => p.actor === bo.id).map((p) => p.role)).toEqual(['viewer']);

    const out = await w.chat.sessions.share(w.session.id, bo.id, 'none', w.admin.id);
    expect(out.participants.some((p) => p.actor === bo.id)).toBe(false);
    expect(await w.chat.sessions.get(w.session.id, bo.id)).toBeUndefined();
    expect((await w.chat.sessions.list(bo.id, {})).items).toEqual([]);
    expect(await w.store.table('sessionShares').get({ session: w.session.id, user: bo.id })).toBeUndefined();
    await settle();
    expect(w.bus.of('session.shared').at(-1)).toMatchObject({ user: bo.id, access: 'none' });
  });

  it('is for the owner alone, with people who can sign in', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    const cy = await w.user('Cy');
    const off = await w.user('Off', { disabled: true });
    await w.chat.sessions.share(w.session.id, bo.id, 'send', w.admin.id);
    await expect(w.chat.sessions.share(w.session.id, cy.id, 'send', bo.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(w.chat.sessions.share(w.session.id, cy.id, 'send', cy.id)).rejects.toMatchObject({ code: 'not-found' });
    await expect(w.chat.sessions.share(w.session.id, w.admin.id, 'view', w.admin.id)).rejects.toMatchObject({ code: 'invalid' });
    await expect(w.chat.sessions.share(w.session.id, off.id, 'view', w.admin.id)).rejects.toMatchObject({ code: 'invalid' });
    await expect(w.chat.sessions.share(w.session.id, agentActorId('hub/chat'), 'view', w.admin.id)).rejects.toMatchObject({ code: 'invalid' });
  });

  it('lets a member send and stop, and refuses a viewer', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    const cy = await w.user('Cy');
    await w.chat.sessions.share(w.session.id, bo.id, 'send', w.admin.id);
    await w.chat.sessions.share(w.session.id, cy.id, 'view', w.admin.id);
    const sent = await w.chat.turns.send({ session: w.session.id, author: bo.id, parts: [{ type: 'text', text: 'From Bo' }], client: CLIENT });
    expect(sent.message.author).toBe(bo.id);
    expect(sent.message.answerers).toEqual([agentActorId('hub/chat')]);
    await expect(w.chat.turns.send({ session: w.session.id, author: cy.id, parts: [{ type: 'text', text: 'From Cy' }], client: CLIENT })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(w.chat.sessions.control(w.session.id, 'cancel', cy.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(w.chat.sessions.control(w.session.id, 'cancel', bo.id)).resolves.toBeDefined();
    // a viewer still reads it, and picks their own notify choice
    expect((await w.chat.sessions.messages(w.session.id, cy.id, {})).items.map((m) => m.author)).toContain(bo.id);
    await expect(w.chat.sessions.update(w.session.id, { notify: 'none' }, cy.id)).resolves.toBeDefined();
  });

  it('keeps every share made at once, and an unshare made while the chat changes', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    const cy = await w.user('Cy');
    await Promise.all([w.chat.sessions.share(w.session.id, bo.id, 'send', w.admin.id), w.chat.sessions.share(w.session.id, cy.id, 'view', w.admin.id)]);
    const both = await w.store.table('sessions').get(w.session.id);
    expect(both?.participants.map((p) => p.actor)).toEqual(expect.arrayContaining([bo.id, cy.id]));
    // the owner's notify choice, and their agent switch, written while Bo is taken out, never put Bo back
    w.catalog.addFn('crm', { name: 'coach', kind: 'hub/llm' });
    await Promise.all([
      w.chat.sessions.update(w.session.id, { notify: 'none' }, w.admin.id),
      w.chat.sessions.share(w.session.id, bo.id, 'none', w.admin.id),
      w.chat.sessions.update(w.session.id, { agent: QualifiedName.parse('crm/coach'), model: null }, w.admin.id),
    ]);
    const after = await w.store.table('sessions').get(w.session.id);
    expect(after?.participants.some((p) => p.actor === bo.id)).toBe(false);
    expect(await w.store.table('sessionShares').get({ session: w.session.id, user: bo.id })).toBeUndefined();
    expect(after?.participants.find((p) => p.actor === w.admin.id)?.notify).toBe('none');
    expect(after?.participants.some((p) => p.actor === agentActorId('crm/coach'))).toBe(true);
  });

  it('stops what a person started in it once they may no longer send: their runs here and in its subagents\' and compares\' chats', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    await w.chat.sessions.share(w.session.id, bo.id, 'send', w.admin.id);
    const fork = { ...w.session, id: IDS.session.parse('ses_sub'), forkOf: w.session.id };
    await w.store.table('sessions').insert(fork);
    const turn = IDS.turn.parse('trn_bo');
    const run = (id: string, fields: Partial<Run>) => makeRun({ id: IDS.run.parse(id), fn: 'fs/write', turn, actor: bo.id, session: w.session.id, status: 'running', ...fields });
    await w.store.table('runs').putAll([
      run('run_bo', {}), run('run_waits', { status: 'awaiting-approval' }), run('run_sub', { session: fork.id }), run('run_done', { status: 'done' }),
      run('run_owner', { actor: w.admin.id }), run('run_fixed', { allowed: { cancel: false, pause: false, background: false } }),
    ]);
    await w.chat.sessions.share(w.session.id, bo.id, 'view', w.admin.id);
    expect(w.runs.controlled.map((c) => `${c.action} ${c.run}`).sort()).toEqual(['cancel run_bo', 'cancel run_sub', 'cancel run_waits']);
    w.runs.controlled.length = 0;
    // made a viewer, they have nothing going; taken out, nothing more to stop
    await w.chat.sessions.share(w.session.id, bo.id, 'none', w.admin.id);
    expect(w.runs.controlled.filter((c) => c.run === 'run_owner')).toEqual([]);
  });

  it('leaves with the session when it is deleted', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    await w.chat.sessions.share(w.session.id, bo.id, 'view', w.admin.id);
    await w.chat.sessions.delete(w.session.id, w.admin.id);
    expect(await w.store.table('sessionShares').get({ session: w.session.id, user: bo.id })).toBeUndefined();
    await settle();
    expect(w.bus.of('session.deleted').at(-1)?.participants).toEqual([w.admin.id, bo.id]);
  });
});

describe('folders of chats (plan 2026-12-08 Phase 4 item 3)', () => {
  it('file a chat under its owner\'s folder, list it with the summary, filter and name the folders, and take it out again', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    const other = await w.chat.sessions.create({ owner: w.admin.id, title: 'Trip photos' });
    await w.chat.sessions.share(w.session.id, bo.id, 'send', w.admin.id);
    await expect(w.chat.sessions.update(w.session.id, { folder: 'Mine' }, bo.id)).rejects.toMatchObject({ code: 'forbidden' });
    const filed = await w.chat.sessions.update(w.session.id, { folder: '  Work  ' }, w.admin.id);
    expect(filed.folder).toBe('Work');
    expect((await w.store.table('sessions').get(w.session.id))?.folder).toBe('Work');
    expect((await w.chat.sessions.list(bo.id, {})).items[0]?.folder).toBe('Work');
    // the chat list's query filters by folder and offers the folders as the field's values
    const lists = new HubQuery(listSources({ ...w, access: w.deps.access, fns: NO_FN_SEARCH }, queryEnv.parse()));
    const viewer = { id: w.admin.id, role: 'admin' as const };
    const inWork = await lists.page('sessions', { filters: [{ field: 'folder', op: 'is', value: 'Work' }] }, viewer);
    expect(inWork.items.map((s) => s.id)).toEqual([w.session.id]);
    const loose = await lists.page('sessions', { filters: [{ field: 'folder', op: 'empty' }] }, viewer);
    expect(loose.items.map((s) => s.id)).toContain(other.id);
    expect(loose.items.map((s) => s.id)).not.toContain(w.session.id);
    expect((await lists.values({ list: 'sessions', field: 'folder' }, viewer)).map((v) => v.value)).toEqual(['Work']);
    // a blank or many-line name is refused by the endpoint's schema
    expect(SessionPatch.safeParse({ folder: '   ' }).success).toBe(false);
    expect(SessionPatch.safeParse({ folder: 'a\nb' }).success).toBe(false);
    const out = await w.chat.sessions.update(w.session.id, { folder: null }, w.admin.id);
    expect('folder' in out).toBe(false);
    expect((await w.store.table('sessions').get(w.session.id))?.folder).toBeUndefined();
  });
});

describe('only answering when addressed', () => {
  it('is the owner\'s switch, off unless set, and kept in the list\'s summary', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    expect(w.session.addressedOnly).toBeUndefined();
    await w.chat.sessions.share(w.session.id, bo.id, 'send', w.admin.id);
    await expect(w.chat.sessions.update(w.session.id, { addressedOnly: true }, bo.id)).rejects.toMatchObject({ code: 'forbidden' });
    const on = await w.chat.sessions.update(w.session.id, { addressedOnly: true }, w.admin.id);
    expect(on.addressedOnly).toBe(true);
    expect((await w.chat.sessions.list(bo.id, {})).items[0]?.addressedOnly).toBe(true);
    const quiet = await w.chat.turns.send({ session: w.session.id, author: bo.id, parts: [{ type: 'text', text: 'Lunch?' }], client: CLIENT });
    expect(quiet.message.answerers).toEqual([]);
    const asked = await w.chat.turns.send({ session: w.session.id, author: bo.id, parts: [{ type: 'text', text: '@chat what is 2+2?' }], client: CLIENT });
    expect(asked.message.answerers).toEqual([agentActorId('hub/chat')]);
    expect((await w.chat.sessions.update(w.session.id, { addressedOnly: false }, w.admin.id)).addressedOnly).toBe(false);
  });
});

describe('change lines', () => {
  it('a person’s own change to what the model gets leaves one line with old → new; the agent’s, the hub’s and other changes leave none', async () => {
    const w = await chatWorld();
    const notes = async () => (await w.store.table('messages').find({ where: { session: w.session.id, role: 'note' }, order: [['createdAt', 'asc']], limit: 20 })).items;
    // not the person's own (the agent's hub/session_update, a new chat's defaults): nothing
    await w.chat.sessions.update(w.session.id, { instructions: 'Be brief.' }, w.admin.id);
    // the person's own, but nothing the model gets: nothing
    await w.chat.sessions.update(w.session.id, { title: 'Plans', notify: 'replies', folder: 'Work' }, w.admin.id, { explicit: true });
    expect(await notes()).toEqual([]);
    await w.chat.sessions.update(w.session.id, { instructions: 'Be thorough.', model: { model: 'big-model' } }, w.admin.id, { explicit: true });
    // the same values again change nothing, so they leave no line
    await w.chat.sessions.update(w.session.id, { model: { model: 'big-model' } }, w.admin.id, { explicit: true });
    const [line, ...rest] = await notes();
    expect(rest).toEqual([]);
    expect(line?.author).toBe(w.admin.id);
    expect(line?.parts).toEqual([{
      type: 'settings-change', by: w.admin.id,
      changes: [{ setting: 'model', label: 'Model', to: 'big-model' }, { setting: 'instructions', label: 'Instructions', from: 'Be brief.', to: 'Be thorough.' }],
    }]);
    await settle();
    expect(w.bus.of('message').some((event) => event.message.id === line?.id)).toBe(true);
    await w.chat.sessions.update(w.session.id, { citations: true, reasoning: { effort: 'high' } }, w.admin.id, { explicit: true });
    expect((await notes()).at(-1)?.parts).toEqual([{
      type: 'settings-change', by: w.admin.id,
      changes: [{ setting: 'reasoningEffort', label: 'Reasoning effort', to: 'High' }, { setting: 'citations', label: 'Use citations', from: 'Off', to: 'On' }],
    }]);
    expect((await w.store.table('sessions').get(w.session.id))?.reasoning).toEqual({ effort: 'high' });
    await w.chat.sessions.update(w.session.id, { reasoning: null }, w.admin.id, { explicit: true });
    expect((await w.store.table('sessions').get(w.session.id))?.reasoning).toBeUndefined();
  });
});
