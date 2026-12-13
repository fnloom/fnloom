import { IDS, SystemName, type Approval, type HandlerCall, type PairingRequest } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { StoreNotifications } from './notifications.ts';
import { MemoryPresence } from './presence.ts';
import { chatWorld, gin, makeRun, settle } from './testing.ts';

const approval = (status: Approval['status'] = 'pending'): Approval => ({
  id: IDS.approval.parse('apr_1'), run: IDS.run.parse('run_1'), fn: 'fs/write', approver: { by: 'turn-user' }, status, decisions: [], createdAt: 0,
});

describe('the inbox', () => {
  it('stores and publishes every notification, pushing it when the user is away', async () => {
    const w = await chatWorld();
    w.push.subscribed.add(w.admin.id);
    const away = await w.chat.notifications.notify({ user: w.admin.id, reason: 'replied', title: 'Reply', body: 'Hi', link: { session: w.session.id } });
    expect(away).toMatchObject({ read: false, pushed: true });
    await w.chat.sessions.presence({ session: w.session.id, user: w.admin.id, focused: true, typing: false });
    const here = await w.chat.notifications.notify({ user: w.admin.id, reason: 'replied', title: 'Reply', body: 'Again', link: { session: w.session.id } });
    expect(here.pushed).toBe(false);
    const elsewhere = await w.chat.notifications.notify({ user: w.admin.id, reason: 'spend-limit', title: 'Budget', body: 'Reached', link: { system: SystemName.parse('hub') } });
    expect(elsewhere.pushed).toBe(false);
    expect(w.push.sent.map((p) => p.notification.id)).toEqual([away.id]);
    await settle();
    expect(w.bus.of('notification').map((n) => n.notification.id)).toEqual([away.id, here.id, elsewhere.id]);
  });

  it('keeps a notification when the push fails, or no browser takes it', async () => {
    const w = await chatWorld();
    expect((await w.chat.notifications.notify({ user: w.admin.id, reason: 'replied', title: 't', body: 'b', link: { session: w.session.id } })).pushed).toBe(false);
    w.push.failWith = new Error('push service down');
    const kept = await w.chat.notifications.notify({ user: w.admin.id, reason: 'replied', title: 't', body: 'b', link: { session: w.session.id } });
    expect(await w.store.table('notifications').get(kept.id)).toMatchObject({ pushed: false });
    expect(w.logs.some((l) => l.msg === 'chat.notification.push.failed')).toBe(true);
  });

  it('lists newest first, unread only on request, and marks only the user\'s own read', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    const ids = [];
    for (const title of ['a', 'b', 'c']) {
      w.advance(10);
      ids.push((await w.chat.notifications.notify({ user: w.admin.id, reason: 'replied', title, body: '', link: { session: w.session.id } })).id);
    }
    const theirs = await w.chat.notifications.notify({ user: bo.id, reason: 'replied', title: 'bo', body: '', link: { session: w.session.id } });
    expect((await w.chat.notifications.list(w.admin.id, {})).items.map((n) => n.title)).toEqual(['c', 'b', 'a']);
    expect(await w.chat.notifications.read(w.admin.id, [ids[0] ?? '', theirs.id, 'ntf_missing'])).toBe(1);
    expect(await w.chat.notifications.read(w.admin.id, [ids[0] ?? ''])).toBe(0);
    expect((await w.chat.notifications.list(w.admin.id, { unread: true })).items.map((n) => n.title)).toEqual(['c', 'b']);
    const page = await w.chat.notifications.list(w.admin.id, { limit: 2 });
    expect(page.cursor).toBeDefined();
    expect((await w.store.table('notifications').get(theirs.id))?.read).toBe(false);
  });
});

describe('a notification with a key', () => {
  it('replaces the unread one of the same key in place, and only theirs, only while unread', async () => {
    const w = await chatWorld();
    const bo = await w.user('Bo');
    const link = { system: SystemName.parse('hub') };
    const notice = { reason: 'system-message' as const, link, key: 'sched:weekly' };
    const first = await w.chat.notifications.notify({ ...notice, user: w.admin.id, title: 'Weekly ran', body: '12 rows', tone: 'ok' });
    w.advance(10);
    const second = await w.chat.notifications.notify({
      ...notice, user: w.admin.id, title: 'Weekly failed', body: 'No database', tone: 'failed', also: { label: 'History', link },
    });
    // the same item, now saying the newest; another person's of the same key is their own
    expect(second.id).toBe(first.id);
    expect(second).toMatchObject({ title: 'Weekly failed', tone: 'failed', also: { label: 'History' }, read: false });
    expect(second.createdAt).toBeGreaterThan(first.createdAt);
    const theirs = await w.chat.notifications.notify({ ...notice, user: bo.id, title: 'Weekly ran', body: '' });
    expect(theirs.id).not.toBe(first.id);
    expect((await w.chat.notifications.list(w.admin.id, {})).items.map((n) => n.title)).toEqual(['Weekly failed']);
    // once read, a new one of the key is a new item; one without a key never replaces
    await w.chat.notifications.read(w.admin.id, [first.id]);
    const third = await w.chat.notifications.notify({ ...notice, user: w.admin.id, title: 'Weekly ran', body: '' });
    expect(third.id).not.toBe(first.id);
    const plain = await w.chat.notifications.notify({ user: w.admin.id, reason: 'system-message', title: 'Plain', body: '', link });
    expect(plain.id).not.toBe(third.id);
    expect((await w.chat.notifications.list(w.admin.id, {})).items.map((n) => n.title)).toEqual(['Plain', 'Weekly ran', 'Weekly failed']);
  });
});

describe('notifications from hub events', () => {
  it('ask each approver once while an approval is pending', async () => {
    const w = await chatWorld();
    const stop = w.chat.start();
    const bo = await w.user('Bo');
    w.bus.publish('approval', { session: w.session.id, approval: approval(), approvers: [w.admin.id, bo.id], turnUser: w.admin.id });
    w.bus.publish('approval', { session: w.session.id, approval: approval(), approvers: [w.admin.id, bo.id], turnUser: w.admin.id });
    w.bus.publish('approval', { approval: { ...approval('approved'), id: IDS.approval.parse('apr_2') }, approvers: [w.admin.id], turnUser: w.admin.id });
    await settle();
    const mine = await w.chat.notifications.list(w.admin.id, {});
    expect(mine.items).toEqual([expect.objectContaining({ reason: 'approval-needed', title: 'Approve fs/write?', link: { run: 'run_1' } })]);
    expect((await w.chat.notifications.list(bo.id, {})).items).toHaveLength(1);
    stop();
  });

  it('reminds a person once a call has waited two minutes, counting every call waiting on them, linked to its card (Phase 1 item 7b)', async () => {
    const w = await chatWorld();
    const stop = w.chat.start();
    const timers = vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const second = { ...approval(), id: IDS.approval.parse('apr_2'), run: IDS.run.parse('run_2') };
      w.bus.publish('approval', { session: w.session.id, approval: approval(), approvers: [w.admin.id], turnUser: w.admin.id });
      w.bus.publish('approval', { session: w.session.id, approval: second, approvers: [w.admin.id], turnUser: w.admin.id });
      await timers.advanceTimersByTimeAsync(10);
      // answered within the two minutes: no reminder for it
      w.bus.publish('approval', { session: w.session.id, approval: { ...second, status: 'approved' }, approvers: [w.admin.id], turnUser: w.admin.id });
      await timers.advanceTimersByTimeAsync(10);
      w.advance(120_000);
      await timers.advanceTimersByTimeAsync(120_000);
    } finally {
      vi.useRealTimers();
    }
    await settle();
    const nudges = (await w.chat.notifications.list(w.admin.id, {})).items.filter((n) => n.key === 'waiting-nudge');
    expect(nudges).toEqual([expect.objectContaining({ reason: 'approval-needed', title: '1 call is waiting on you', body: 'fs/write has waited 2m for you.', link: { run: 'run_1' } })]);
    stop();
  });

  it('offers a subagent\'s chat from the reminder, where its calls are approved together (review 4)', async () => {
    const w = await chatWorld();
    const stop = w.chat.start();
    const sub = IDS.session.parse('ses_sub');
    await w.store.table('sessions').insert({
      ...w.session, id: sub, title: 'Research the parser', subagentOf: IDS.run.parse('run_hs'),
      subagent: { run: IDS.run.parse('run_hs'), turn: IDS.turn.parse('trn_p'), chat: w.session.id, state: w.session.id, level: 1, depthLeft: 0, maxSteps: 64, limits: { maxSpend: 1, timeout: 600_000, maxSteps: 64, depth: 0 } },
    });
    await w.store.table('runs').insert(makeRun({ id: IDS.run.parse('run_1'), fn: 'fs/write', turn: IDS.turn.parse('trn_s'), actor: w.admin.id, session: sub, status: 'awaiting-approval' }));
    const timers = vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      w.bus.publish('approval', { session: w.session.id, approval: approval(), approvers: [w.admin.id], turnUser: w.admin.id });
      await timers.advanceTimersByTimeAsync(10);
      w.advance(120_000);
      await timers.advanceTimersByTimeAsync(120_000);
    } finally {
      vi.useRealTimers();
    }
    await settle();
    const nudge = (await w.chat.notifications.list(w.admin.id, {})).items.find((n) => n.key === 'waiting-nudge');
    expect(nudge).toMatchObject({ body: 'fs/write for the subagent “Research the parser” has waited 2m for you.', also: { label: 'Approve all of them', link: { session: w.session.id } } });
    stop();
  });

  it('ask a person for input a run needs from them', async () => {
    const w = await chatWorld();
    const stop = w.chat.start();
    const call: HandlerCall = {
      id: IDS.handlerCall.parse('hcl_1'), run: IDS.run.parse('run_1'), handler: 'confirm', args: { path: 'a.md' }, decl: { description: 'Overwrite a.md?', args: gin({ name: 'any' }), returns: gin({ name: 'bool' }) },
      answerer: { user: w.admin.id }, status: 'pending', createdAt: 0,
    };
    w.bus.publish('handler', { session: w.session.id, call });
    w.bus.publish('handler', { call: { ...call, id: IDS.handlerCall.parse('hcl_2'), answerer: { system: SystemName.parse('fs'), run: call.run } } });
    w.bus.publish('handler', { call: { ...call, id: IDS.handlerCall.parse('hcl_3'), status: 'answered' } });
    await settle();
    expect((await w.chat.notifications.list(w.admin.id, {})).items).toEqual([expect.objectContaining({ reason: 'input-needed', title: 'Overwrite a.md?', body: '`a.md`', link: { run: 'run_1' } })]);
    stop();
  });

  it('tell admins about pairings and systems that went away or need config', async () => {
    const w = await chatWorld();
    await w.user('Bo');
    await w.user('Root', { role: 'admin' });
    await w.user('Gone', { role: 'admin', disabled: true });
    const stop = w.chat.start();
    const pairing: PairingRequest = {
      id: IDS.pairing.parse('par_1'), name: SystemName.parse('crm'), keyFingerprint: 'f', publicKey: 'k', version: '1', address: '10.0.0.2', method: 'code', code: '1234', status: 'pending', createdAt: 0, expiresAt: 1,
    };
    w.bus.publish('pairing', { pairing });
    w.bus.publish('pairing', { pairing: { ...pairing, id: IDS.pairing.parse('par_2'), status: 'approved' } });
    w.bus.publish('system.status', { system: SystemName.parse('fs'), status: 'disconnected' });
    w.bus.publish('system.status', { system: SystemName.parse('git'), status: 'needs-config' });
    w.bus.publish('system.status', { system: SystemName.parse('fs'), status: 'connected' });
    await settle();
    const reasons = async (id: typeof w.admin.id) => (await w.chat.notifications.list(id, {})).items.map((n) => n.reason).sort();
    expect(await reasons(w.admin.id)).toEqual(['config-needed', 'pairing-requested', 'system-disconnected']);
    expect(await reasons(IDS.actor.parse('act_root'))).toEqual(['config-needed', 'pairing-requested', 'system-disconnected']);
    expect(await reasons(IDS.actor.parse('act_bo'))).toEqual([]);
    expect(await reasons(IDS.actor.parse('act_gone'))).toEqual([]);
    stop();
    w.bus.publish('system.status', { system: SystemName.parse('fs'), status: 'disconnected' });
    await settle();
    expect(await reasons(w.admin.id)).toHaveLength(3);
  });

  it('resolve action items once what they asked for has happened, keeping what became of them', async () => {
    const w = await chatWorld();
    const stop = w.chat.start();
    const pairing: PairingRequest = {
      id: IDS.pairing.parse('par_1'), name: SystemName.parse('crm'), keyFingerprint: 'f', publicKey: 'k', version: '1', address: '10.0.0.2', method: 'code', code: '1234', status: 'pending', createdAt: 0, expiresAt: 1,
    };
    const call: HandlerCall = {
      id: IDS.handlerCall.parse('hcl_1'), run: IDS.run.parse('run_2'), handler: 'confirm', args: {}, decl: { description: 'Run it?', args: gin({ name: 'any' }), returns: gin({ name: 'bool' }) },
      answerer: { user: w.admin.id }, status: 'pending', createdAt: 0,
    };
    w.bus.publish('approval', { approval: approval(), approvers: [w.admin.id], turnUser: w.admin.id });
    w.bus.publish('handler', { call });
    w.bus.publish('pairing', { pairing });
    w.bus.publish('system.status', { system: SystemName.parse('fs'), status: 'needs-config' });
    w.bus.publish('system.status', { system: SystemName.parse('git'), status: 'needs-config' });
    await settle();
    expect((await w.chat.notifications.list(w.admin.id, { unread: true })).items).toHaveLength(5);

    w.bus.publish('approval', { approval: approval('approved'), approvers: [w.admin.id], turnUser: w.admin.id });
    w.bus.publish('pairing', { pairing: { ...pairing, status: 'approved' } });
    w.bus.publish('system.status', { system: SystemName.parse('fs'), status: 'connected' });
    // the run asking the question ended (it timed out) before anyone answered
    w.bus.publish('run.update', { run: call.run, fn: 'fs/bash', update: { type: 'status', status: 'failed' } });
    await settle();
    const items = (await w.chat.notifications.list(w.admin.id, {})).items;
    const outcome = (reason: string): string | undefined => items.find((n) => n.reason === reason && !('system' in n.link && n.link.system === 'git'))?.resolved;
    expect([outcome('approval-needed'), outcome('input-needed'), outcome('pairing-requested'), outcome('config-needed')]).toEqual(['Approved', 'Run failed', 'Paired', 'Connected']);
    // only git still needs someone
    expect((await w.chat.notifications.list(w.admin.id, { unread: true })).items.map((n) => n.title)).toEqual(['git needs config']);
    expect(w.bus.of('notification').filter((e) => e.notification.resolved !== undefined)).toHaveLength(4);
    stop();
  });

  it('says an approval whose run ended is no longer needed, and one whose run ran out of time timed out', async () => {
    const w = await chatWorld();
    const stop = w.chat.start();
    const ended = (id: string, code?: string) => makeRun({
      id: IDS.run.parse(id), fn: 'fs/write', turn: IDS.turn.parse('trn_1'), actor: w.admin.id, status: 'failed',
      errors: code === undefined ? [] : [{ attempt: 1, error: { class: 'fatal', message: 'Out of time.', code }, cost: 0, at: 0 }],
    });
    await w.store.table('runs').putAll([ended('run_cancelled'), ended('run_late', 'timeout')]);
    const asked = (id: string, run: string, status: Approval['status']): Approval => ({ ...approval(status), id: IDS.approval.parse(id), run: IDS.run.parse(run) });
    w.bus.publish('approval', { approval: asked('apr_a', 'run_cancelled', 'pending'), approvers: [w.admin.id], turnUser: w.admin.id });
    w.bus.publish('approval', { approval: asked('apr_b', 'run_late', 'pending'), approvers: [w.admin.id], turnUser: w.admin.id });
    await settle();
    w.bus.publish('approval', { approval: asked('apr_a', 'run_cancelled', 'expired'), approvers: [w.admin.id], turnUser: w.admin.id });
    w.bus.publish('approval', { approval: asked('apr_b', 'run_late', 'expired'), approvers: [w.admin.id], turnUser: w.admin.id });
    await settle();
    const items = (await w.chat.notifications.list(w.admin.id, {})).items;
    const outcome = (run: string): string | undefined => items.find((n) => 'run' in n.link && n.link.run === run)?.resolved;
    expect([outcome('run_cancelled'), outcome('run_late')]).toEqual(['No longer needed', 'Timed out']);
    stop();
  });

  it('ask admins once to raise a budget that says ask, linking the waiting run', async () => {
    const w = await chatWorld();
    await w.user('Bo');
    const stop = w.chat.start();
    const budget = {
      id: IDS.budget.parse('bgt_1'), target: { scope: 'hub' as const }, period: 'all-time' as const, maxCost: 1, onLimit: 'ask' as const, setBy: w.admin.id,
    };
    const run = IDS.run.parse('run_1');
    w.bus.publish('budget.reached', { budget, run, reason: 'the hub budget of $1.00 is used up' });
    w.bus.publish('budget.reached', { budget, run, reason: 'the hub budget of $1.00 is used up' });
    await settle();
    const items = (await w.chat.notifications.list(w.admin.id, {})).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reason: 'spend-limit', link: { run } });
    expect(items[0]?.body).toContain('the hub budget of $1.00 is used up');
    expect((await w.chat.notifications.list(IDS.actor.parse('act_bo'), {})).items).toEqual([]);
    stop();
  });

  it('ask admins once per budget per window to raise a budget the hub’s own work reached, linking the budget', async () => {
    const w = await chatWorld();
    const stop = w.chat.start();
    const budget = {
      id: IDS.budget.parse('bgt_2'), target: { scope: 'work' as const }, period: { window: 3_600_000 }, maxCost: 1, onLimit: 'ask' as const, setBy: w.admin.id,
    };
    const reached = { budget, purpose: 'search', reason: 'the hub work budget of $1.00 is used up' };
    w.bus.publish('budget.reached', reached);
    w.bus.publish('budget.reached', { ...reached, purpose: 'index' });
    await settle();
    const items = (await w.chat.notifications.list(w.admin.id, {})).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reason: 'spend-limit', link: { budget: 'bgt_2' } });
    expect(items[0]?.body).toContain('The hub’s own work (search) is falling back because the hub work budget of $1.00 is used up');
    // the next window asks again
    w.advance(3_600_000);
    w.bus.publish('budget.reached', reached);
    await settle();
    expect((await w.chat.notifications.list(w.admin.id, {})).items).toHaveLength(2);
    stop();
  });

  it('tell admins in one item which models in use can\'t keep zero data retention, resolved once none remain', async () => {
    const w = await chatWorld();
    await w.user('Bo');
    const stop = w.chat.start();
    const use = (model: string, where: string) => ({ model, where, provider: 'openrouter', reason: 'no endpoint serves it', fix: { tab: 'roles', role: 'decide' } });
    w.bus.publish('zdr.problems', { problems: [use('acme/judge', 'the Decisions role')] });
    await settle();
    w.bus.publish('zdr.problems', { problems: [use('acme/judge', 'the Decisions role'), use('acme/chat', 'the Fast category')] });
    await settle();
    const items = (await w.chat.notifications.list(w.admin.id, {})).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reason: 'zdr-models', title: "2 models in use can't keep zero data retention", link: { models: { tab: 'roles', role: 'decide' } }, read: false });
    expect(items[0]?.body).toContain('acme/chat (the Fast category)');
    expect((await w.chat.notifications.list(IDS.actor.parse('act_bo'), {})).items).toEqual([]);
    w.bus.publish('zdr.problems', { problems: [] });
    await settle();
    expect((await w.chat.notifications.list(w.admin.id, {})).items[0]).toMatchObject({ read: true, resolved: 'All models keep zero data retention' });
    stop();
  });

  it('tell admins once when search still names the removed embedder system\'s models, resolved once an admin picks others', async () => {
    const w = await chatWorld();
    await w.user('Bo');
    const stop = w.chat.start();
    w.bus.publish('index.embedders.gone', { embedders: ['embedder/document', 'embedder/query'] });
    await settle();
    // a second start says it again: still one item
    w.bus.publish('index.embedders.gone', { embedders: ['embedder/document', 'embedder/query'] });
    await settle();
    const items = (await w.chat.notifications.list(w.admin.id, {})).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reason: 'system-notice', key: 'embedder-gone', title: 'Search needs a new embedder', link: { models: { tab: 'roles', embedder: '1' } }, read: false });
    expect(items[0]?.body).toContain('embedder/document, embedder/query');
    expect(items[0]?.body).toContain('embeddinggemma');
    expect((await w.chat.notifications.list(IDS.actor.parse('act_bo'), {})).items).toEqual([]);
    w.bus.publish('index.embedders.gone', { embedders: [] });
    await settle();
    expect((await w.chat.notifications.list(w.admin.id, {})).items[0]).toMatchObject({ read: true, resolved: 'A new embedder is chosen' });
    stop();
  });
});

describe('approvers', () => {
  it('are the turn\'s user, one actor, a group\'s members, or nobody for judges and the hub', async () => {
    const w = await chatWorld();
    const group = IDS.actor.parse('act_ops');
    for (const user of ['act_a', 'act_b']) { await w.store.table('memberships').insert({ group, user: IDS.actor.parse(user), addedBy: w.admin.id, addedAt: 0 }); }
    expect(await w.chat.approvers.approvers({ by: 'turn-user' }, w.admin.id)).toEqual([w.admin.id]);
    expect(await w.chat.approvers.approvers({ by: 'actor', actor: IDS.actor.parse('act_x') }, w.admin.id)).toEqual(['act_x']);
    expect((await w.chat.approvers.approvers({ by: 'group', group }, w.admin.id)).sort()).toEqual(['act_a', 'act_b']);
    expect(await w.chat.approvers.approvers({ by: 'judge', fn: 'hub/judge' }, w.admin.id)).toEqual([]);
    expect(await w.chat.approvers.approvers({ by: 'hub' }, w.admin.id)).toEqual([]);
    // a run a system proposed outside any run: every enabled admin
    expect(await w.chat.approvers.approvers({ by: 'admins' }, w.admin.id)).toEqual([w.admin.id]);
  });

  it('hold a needs-config notice for the grace, and drop it when the system connects first', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const w = await chatWorld();
      const notices = new StoreNotifications({ ...w.deps, settings: { ...w.deps.settings, chat: { ...w.deps.settings.chat, FNLOOM_CONFIG_NOTICE_GRACE: 30_000 } } }, new MemoryPresence(w.deps));
      const stop = notices.start();
      w.bus.publish('system.status', { system: SystemName.parse('fs'), status: 'needs-config' });
      w.bus.publish('system.status', { system: SystemName.parse('git'), status: 'needs-config' });
      await vi.advanceTimersByTimeAsync(10_000);
      w.bus.publish('system.status', { system: SystemName.parse('fs'), status: 'connected' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await notices.list(w.admin.id, {})).items).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_001);
      await vi.waitFor(async () => { expect((await notices.list(w.admin.id, {})).items.map((n) => n.title)).toEqual(['git needs config']); });
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('more admin notices and questions', () => {
  it('tell admins a system was paused or sent a notice, and ask a pairing only once', async () => {
    const w = await chatWorld();
    const stop = w.chat.start();
    const fs = SystemName.parse('fs');
    w.bus.publish('system.paused', { system: fs, refusals: 3 });
    w.bus.publish('system.notice', { system: fs, title: 'Disk low', body: '2 GB left' });
    const pairing: PairingRequest = {
      id: IDS.pairing.parse('par_9'), name: SystemName.parse('crm'), keyFingerprint: 'f', publicKey: 'k', version: '1', address: '10.0.0.9', method: 'code', code: '1', status: 'pending', createdAt: 0, expiresAt: 1,
    };
    w.bus.publish('pairing', { pairing });
    w.bus.publish('pairing', { pairing });
    await settle();
    const items = (await w.chat.notifications.list(w.admin.id, {})).items;
    const paused = items.find((n) => n.reason === 'system-paused');
    expect(paused).toMatchObject({ title: 'fs was paused', link: { system: 'fs' } });
    expect(paused?.body).toContain('refused 3 times');
    expect(items.find((n) => n.reason === 'system-notice')).toMatchObject({ title: 'fs: Disk low', body: '2 GB left', link: { system: 'fs' } });
    expect(items.filter((n) => n.reason === 'pairing-requested')).toHaveLength(1);
    stop();
  });

  it('say which chat a question with nothing telling to show was asked in, and resolve it once answered', async () => {
    const w = await chatWorld();
    const stop = w.chat.start();
    const run = IDS.run.parse('run_q');
    await w.store.table('runs').insert(makeRun({ id: run, fn: 'fs/write', turn: IDS.turn.parse('trn_q'), session: w.session.id, actor: w.admin.id, status: 'waiting' }));
    const call: HandlerCall = {
      id: IDS.handlerCall.parse('hcl_q'), run, handler: 'confirm', args: {}, decl: { description: 'Go ahead?', args: gin({ name: 'any' }), returns: gin({ name: 'bool' }) },
      answerer: { user: w.admin.id }, status: 'pending', createdAt: 0,
    };
    w.bus.publish('handler', { call });
    await settle();
    const asked = (await w.chat.notifications.list(w.admin.id, {})).items.find((n) => n.reason === 'input-needed');
    expect(asked?.body).toBe(`A run is waiting for your answer in “${w.session.title}”`);
    w.bus.publish('handler', { call: { ...call, status: 'answered' } });
    await settle();
    expect((await w.chat.notifications.list(w.admin.id, {})).items.find((n) => n.reason === 'input-needed')).toMatchObject({ resolved: 'Answered' });
    stop();
  });
});
