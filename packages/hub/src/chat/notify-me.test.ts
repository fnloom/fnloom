/** `hub/notify_me`: who is told, where, how often, the off switches, links, pictures, and answers with their token. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { IDS, NOTIFY_ME_DEFAULT, notifiedMessageXml, QualifiedName, SUBAGENT_KEY, SystemName, type ActorId, type NotifyMeSettings, type ResourceUri, type SessionId, type UserInfo } from '@fnloom/core';
import { pushPayload } from '../api/push.ts';
import { NotifyMeRefused, NotifyMeService } from './notify-me.ts';
import { chatWorld, makeRun } from './testing.ts';

/** A world with a chat, its owner, and the service over the chat module. */
async function world(options: { sees?: (user: ActorId, uri: ResourceUri) => boolean; tokens?: string[] } = {}) {
  const w = await chatWorld();
  // each picture link made, with how long it is good for
  const presigned: Array<{ name: string; ttl: number }> = [];
  const tokens = [...(options.tokens ?? ['token-one-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'token-two-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'token-three-ccccccccccccccccccccccccccccccc'])];
  const service = new NotifyMeService({
    store: () => w.store, clock: () => w.deps.clock(), notifications: () => w.chat.notifications, turns: () => w.chat.turns,
    seesUri: (user, uri) => Promise.resolve(options.sees?.(user, uri) ?? true),
    presign: (ref, name, ttl) => { presigned.push({ name, ttl }); return Promise.resolve(`/files/content/${ref.hash}/${name}?sig=x`); },
    bus: () => w.bus, log: w.deps.log,
    token: () => tokens.shift() ?? 'token-spare-ddddddddddddddddddddddddddddddd',
  });
  const info = (id: ActorId, name = 'Ada'): UserInfo => ({ id, name, email: `${name.toLowerCase()}@example.com`, role: 'admin', groups: [], timeZone: 'UTC', locale: 'en' });
  const caller = (session: SessionId = w.session.id, who: UserInfo = info(w.admin.id), run = 'run_notify1') => ({ id: IDS.run.parse(run), session, user: who });
  const settings = (patch: Partial<NotifyMeSettings>) => service.setSettings({ ...NOTIFY_ME_DEFAULT, ...patch }, w.admin.id);
  return { ...w, service, info, caller, settings, presigned };
}

/** A push payload: an object of fields. */
const Payload = z.record(z.string(), z.unknown());
/** A notice in a push payload, read for its answer token. */
const NoticeToken = z.object({ token: z.string().optional() }).optional();

/** The fake push's notices, as the service worker would get them. */
function pushes(w: Awaited<ReturnType<typeof world>>) {
  return w.push.sent.map((sent) => ({ user: sent.user, payload: Payload.parse(JSON.parse(pushPayload(sent.notification, 'Hub', sent.extras))), extras: sent.extras }));
}

describe('who hub/notify_me reaches', () => {
  it('tells the chat\'s person in the Inbox and on their devices, and no one else', async () => {
    const w = await world();
    w.push.subscribed.add(w.admin.id);
    const outsider = await w.user('Zed');
    w.push.subscribed.add(outsider.id);
    const result = await w.service.send(w.caller(), { title: 'Export finished', body: 'The export is ready.' });
    expect(result.people).toEqual([{ name: 'Ada', inbox: true, device: 'sent' }]);
    const inbox = await w.store.table('notifications').find({ where: { user: w.admin.id }, limit: 50 });
    expect(inbox.items.map((n) => [n.reason, n.title, n.link])).toEqual([['chat-notice', 'Export finished', { session: w.session.id }]]);
    expect(w.push.sent.map((s) => s.user)).toEqual([w.admin.id]);
    expect((await w.store.table('notifications').find({ where: { user: outsider.id }, limit: 50 })).items).toEqual([]);
  });

  it('follows each person\'s notify choice for the chat: all, replies for the turn\'s person only, none never', async () => {
    const w = await world();
    const bob = await w.user('Bob');
    const cat = await w.user('Cat');
    const dan = await w.user('Dan');
    for (const who of [bob, cat, dan]) await w.chat.sessions.share(w.session.id, who.id, 'send', w.admin.id);
    await w.chat.sessions.update(w.session.id, { notify: 'replies' }, cat.id);
    await w.chat.sessions.update(w.session.id, { notify: 'none' }, dan.id);
    // Bob's turn: Ada and Bob chose all; Cat only hears replies to her own turns; Dan hears nothing
    const result = await w.service.send(w.caller(w.session.id, w.info(bob.id, 'Bob')), { title: 'Done', body: 'Done.' });
    expect(result.people.map((p) => p.name).sort()).toEqual(['Ada', 'Bob']);
    const asCat = await w.service.send(w.caller(w.session.id, w.info(cat.id, 'Cat'), 'run_notify2'), { title: 'Done', body: 'Done.' });
    expect(asCat.people.map((p) => p.name).sort()).toEqual(['Ada', 'Bob', 'Cat']);
  });

  it('in a subagent\'s chat, tells the people of the chat it came from', async () => {
    const w = await world();
    const sub = await w.chat.sessions.create({ owner: w.admin.id });
    await w.store.table('sessions').update(sub.id, { subagent: { run: IDS.run.parse('run_sub'), turn: IDS.turn.parse('trn_sub'), chat: w.session.id, level: 1, depthLeft: 0, limits: { maxSpend: 1, timeout: 60_000, depth: 0 } } });
    await w.service.send(w.caller(sub.id), { title: 'Found it', body: 'The subagent found the file.' });
    const [item] = (await w.store.table('notifications').find({ where: { user: w.admin.id }, limit: 50 })).items;
    expect(item?.link).toEqual({ session: w.session.id });
    const notice = await w.store.table('agentNotices').get(item?.id ?? IDS.notification.parse('ntf_none'));
    expect(notice).toMatchObject({ session: w.session.id, chat: sub.id });
  });

  it('is refused outside a chat, and when nobody in the chat takes notifications', async () => {
    const w = await world();
    await expect(w.service.send({ ...w.caller(), session: undefined }, { title: 'x', body: 'y' })).rejects.toThrow(NotifyMeRefused);
    await w.chat.sessions.update(w.session.id, { notify: 'none' }, w.admin.id);
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y' })).rejects.toThrow(/Nobody in this chat/);
  });
});

describe('hub/notify_me\'s channels', () => {
  it('inbox only: an Inbox item and no push', async () => {
    const w = await world();
    w.push.subscribed.add(w.admin.id);
    const result = await w.service.send(w.caller(), { title: 'Report', body: 'In your inbox.', channels: ['inbox'] });
    expect(result.people[0]).toMatchObject({ inbox: true, device: 'not-asked' });
    expect(w.push.sent).toEqual([]);
    expect((await w.store.table('notifications').find({ where: { user: w.admin.id }, limit: 50 })).items).toHaveLength(1);
  });

  it('device only: a push and no Inbox item', async () => {
    const w = await world();
    w.push.subscribed.add(w.admin.id);
    const result = await w.service.send(w.caller(), { title: 'Ping', body: 'Your phone only.', channels: ['device'] });
    expect(result.people[0]).toMatchObject({ inbox: false, device: 'sent' });
    expect((await w.store.table('notifications').find({ where: { user: w.admin.id }, limit: 50 })).items).toEqual([]);
    expect(w.push.sent).toHaveLength(1);
  });

  it('a device the person keeps to the Inbox, or quiet hours, puts it in the Inbox instead', async () => {
    const w = await world();
    w.push.subscribed.add(w.admin.id);
    await w.service.setPerson(w.admin.id, { allow: 'inbox' });
    const held = await w.service.send(w.caller(), { title: 'Ping', body: 'Phone only.', channels: ['device'] });
    expect(held.people[0]).toMatchObject({ inbox: true, device: 'inbox-only' });
    // the rig's clock is 14:30 UTC
    await w.service.setPerson(w.admin.id, { allow: 'on', quiet: { from: '14:00', to: '07:00' } });
    const quiet = await w.service.send(w.caller(w.session.id, undefined, 'run_notify2'), { title: 'Ping', body: 'Phone only.', channels: ['device'] });
    expect(quiet.people[0]).toMatchObject({ inbox: true, device: 'quiet' });
    expect(w.push.sent).toEqual([]);
  });

  it('carries the urgency to the push and the Inbox, and the device options in its payload', async () => {
    const w = await world();
    w.push.subscribed.add(w.admin.id);
    await w.service.send(w.caller(), {
      title: 'Deploy waiting', body: 'Deploy 2.4?', urgency: 'high', actions: [{ id: 'deploy', title: 'Deploy' }, { id: 'hold', title: 'Hold' }],
      requireInteraction: true, silent: true, tag: 'deploy', renotify: true,
    });
    const [sent] = pushes(w);
    expect(sent?.extras?.urgency).toBe('high');
    expect(sent?.payload).toMatchObject({
      title: 'Hub: Deploy waiting', body: 'Deploy 2.4?', reason: 'chat-notice', key: `notify:${w.session.id}:deploy`,
      notice: { inbox: true, actions: [{ id: 'deploy', title: 'Deploy' }, { id: 'hold', title: 'Hold' }], reply: false, token: 'token-one-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', requireInteraction: true, silent: true, renotify: true },
    });
    const [item] = (await w.store.table('notifications').find({ where: { user: w.admin.id }, limit: 50 })).items;
    expect(item).toMatchObject({ urgency: 'high', actions: [{ id: 'deploy', title: 'Deploy' }, { id: 'hold', title: 'Hold' }] });
    // the payload holds nothing secret beyond the token: never its hash
    expect(JSON.stringify(sent?.payload)).not.toContain('tokenHash');
    const notice = await w.store.table('agentNotices').get(item?.id ?? IDS.notification.parse('ntf_none'));
    expect(notice?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(notice?.tokenHash).not.toBe('token-one-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  });

  it('cuts the body at the admin\'s length and refuses three buttons', async () => {
    const w = await world();
    await w.settings({ bodyMax: 40 });
    await w.service.send(w.caller(), { title: 'Long', body: 'word '.repeat(40) });
    const [item] = (await w.store.table('notifications').find({ where: { user: w.admin.id }, limit: 50 })).items;
    expect(item?.body.length).toBeLessThanOrEqual(40);
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y', actions: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }], reply: true })).rejects.toThrow(/two buttons at most/);
  });
});

describe('hub/notify_me\'s limits and off switches', () => {
  it('limits a chat per hour, counting calls, and a person per day', async () => {
    const w = await world();
    await w.settings({ perChatHour: 2, perPersonDay: 3 });
    await w.service.send(w.caller(w.session.id, undefined, 'run_a1'), { title: '1', body: 'one' });
    await w.service.send(w.caller(w.session.id, undefined, 'run_a2'), { title: '2', body: 'two' });
    await expect(w.service.send(w.caller(w.session.id, undefined, 'run_a3'), { title: '3', body: 'three' })).rejects.toThrow(/in the last hour/);
    w.advance(61 * 60 * 1000);
    await w.service.send(w.caller(w.session.id, undefined, 'run_a4'), { title: '4', body: 'four' });
    // the person's fourth today, from another chat
    const other = await w.chat.sessions.create({ owner: w.admin.id });
    await expect(w.service.send(w.caller(other.id, undefined, 'run_a5'), { title: '5', body: 'five' })).rejects.toThrow(/as many notifications from chats today/);
    w.advance(24 * 60 * 60 * 1000);
    await expect(w.service.send(w.caller(other.id, undefined, 'run_a6'), { title: '6', body: 'six' })).resolves.toBeDefined();
  });

  it('is refused when the admin turned it off, or for people outside the admin\'s groups', async () => {
    const w = await world();
    await w.settings({ enabled: false });
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y' })).rejects.toThrow(/An admin has turned off/);
    await w.settings({ groups: [IDS.actor.parse('act_family')] });
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y' })).rejects.toThrow(/only for some groups/);
  });

  it('is refused when the person turned it off; the admin can keep it off devices', async () => {
    const w = await world();
    w.push.subscribed.add(w.admin.id);
    await w.service.setPerson(w.admin.id, { allow: 'off' });
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y' })).rejects.toThrow(/turned off notifications from chats/);
    await w.service.setPerson(w.admin.id, { allow: 'on' });
    await w.settings({ device: false });
    const result = await w.service.send(w.caller(), { title: 'x', body: 'y' });
    expect(result.people[0]).toMatchObject({ inbox: true, device: 'inbox-only' });
    expect(w.push.sent).toEqual([]);
  });

  it('offers no answers when the admin turned answers off', async () => {
    const w = await world();
    await w.settings({ answers: false });
    const result = await w.service.send(w.caller(), { title: 'x', body: 'y', reply: true });
    expect(result.answers).toBeUndefined();
    const [item] = (await w.store.table('notifications').find({ where: { user: w.admin.id }, limit: 50 })).items;
    expect(item?.reply).toBeUndefined();
  });
});

describe('hub/notify_me\'s links and pictures', () => {
  it('leads to the chat, or a run or message of it; never another chat\'s', async () => {
    const w = await world();
    await w.store.table('runs').insert(makeRun({ id: IDS.run.parse('run_mine'), fn: QualifiedName.parse('fs/read'), turn: IDS.turn.parse('trn_x'), actor: w.admin.id, session: w.session.id }));
    const other = await w.chat.sessions.create({ owner: w.admin.id });
    await w.store.table('runs').insert(makeRun({ id: IDS.run.parse('run_theirs'), fn: QualifiedName.parse('fs/read'), turn: IDS.turn.parse('trn_y'), actor: w.admin.id, session: other.id }));
    await w.service.send(w.caller(), { title: 'x', body: 'y', link: { run: IDS.run.parse('run_mine') } });
    const [item] = (await w.store.table('notifications').find({ where: { user: w.admin.id }, limit: 50 })).items;
    expect(item?.link).toEqual({ session: w.session.id, open: { run: 'run_mine' } });
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y', link: { run: IDS.run.parse('run_theirs') } })).rejects.toThrow(/not a run of this chat/);
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y', link: { run: IDS.run.parse('run_mine'), message: IDS.message.parse('msg_x') } })).rejects.toThrow(/at most one/);
  });

  it('leads to a resource and shows pictures only the people may open, as hub links that last as long as its answer window', async () => {
    const hidden = 'files://secret/plan.png';
    const w = await world({ sees: (_user, uri) => uri !== hidden });
    w.push.subscribed.add(w.admin.id);
    const raw = { hash: 'a'.repeat(64), size: 10, mime: 'image/png' };
    for (const uri of ['files://pics/cat.png', hidden] as const) {
      await w.store.table('resources').insert({ uri, system: SystemName.parse('files'), stat: { uri, name: 'pic.png', type: 'file', size: 10, version: 'v1' }, links: [], raw, seenAt: 0 });
    }
    await w.service.send(w.caller(), { title: 'x', body: 'y', image: 'files://pics/cat.png', link: { resource: 'files://pics/cat.png' } });
    const [sent] = pushes(w);
    expect(sent?.payload['notice']).toMatchObject({ image: `/files/content/${'a'.repeat(64)}/image.png?sig=x` });
    // good for the notice's answer window (24 hours by default), and no longer
    expect(w.presigned).toEqual([{ name: 'image.png', ttl: 24 * 3_600_000 }]);
    await w.settings({ tokenHours: 2 });
    await w.service.send(w.caller(), { title: 'x', body: 'y', icon: 'files://pics/cat.png' });
    expect(w.presigned.at(-1)).toEqual({ name: 'icon.png', ttl: 2 * 3_600_000 });
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y', image: hidden })).rejects.toThrow(/not an image resource/);
    // one the person themself may not open reads as one that isn't there
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y', link: { resource: hidden } })).rejects.toThrow(/There is no resource/);
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y', icon: 'https://evil.example/x.png' })).rejects.toThrow(/not an image resource/);
  });
});

describe('answering a notice', () => {
  /** A notice with two buttons, sent to the chat's owner. */
  async function sent(options: { reply?: boolean } = {}) {
    const w = await world();
    w.push.subscribed.add(w.admin.id);
    await w.service.send(w.caller(), {
      title: 'Deploy waiting', body: 'Deploy 2.4?', ...(options.reply === true ? { actions: [{ id: 'deploy', title: 'Deploy' }], reply: true } : { actions: [{ id: 'deploy', title: 'Deploy' }, { id: 'hold', title: 'Hold' }] }),
    });
    const [push] = pushes(w);
    const id = String(push?.payload['id']);
    const token = String(NoticeToken.parse(push?.payload['notice'])?.token);
    return { w, id: IDS.notification.parse(id), token };
  }

  it('a button press with the token lands in the chat as the person\'s message, marked via notification', async () => {
    const { w, id, token } = await sent();
    const answered = await w.service.respond({ notification: id, token, action: 'deploy' });
    expect(answered.session).toBe(w.session.id);
    const message = await w.store.table('messages').get(answered.message);
    expect(message?.parts[0]).toEqual({ type: 'text', text: 'Deploy' });
    expect(message).toMatchObject({ author: w.admin.id, role: 'user', notified: { notification: id, title: 'Deploy waiting', action: { id: 'deploy', title: 'Deploy' } } });
    // the model reads which button
    expect(notifiedMessageXml(message?.notified ?? { notification: id, title: '' }, 'Deploy')).toContain('button="Deploy" action="deploy"');
    // the Inbox item says it was answered
    const item = await w.store.table('notifications').get(id);
    expect(item).toMatchObject({ read: true, resolved: 'Answered: Deploy', answered: { action: 'Deploy' } });
  });

  it('refuses a replayed, wrong, expired or another notice\'s token, changing nothing', async () => {
    const { w, id, token } = await sent();
    await expect(w.service.respond({ notification: id, token: 'x'.repeat(43), action: 'deploy' })).rejects.toMatchObject({ status: 401 });
    // another notice's token doesn't open this one
    await w.service.send(w.caller(w.session.id, undefined, 'run_other'), { title: 'Other', body: 'Other?', actions: [{ id: 'ok', title: 'OK' }] });
    const otherToken = String(NoticeToken.parse(pushes(w)[1]?.payload['notice'])?.token);
    await expect(w.service.respond({ notification: id, token: otherToken, action: 'deploy' })).rejects.toMatchObject({ status: 401 });
    await expect(w.service.respond({ notification: id, token, action: 'nope' })).rejects.toMatchObject({ status: 422 });
    await w.service.respond({ notification: id, token, action: 'hold' });
    await expect(w.service.respond({ notification: id, token, action: 'deploy' })).rejects.toMatchObject({ status: 401 });
    const messages = (await w.store.table('messages').find({ where: { session: w.session.id }, limit: 50 })).items.filter((m) => m.notified !== undefined);
    expect(messages).toHaveLength(1);

    const late = await sent();
    late.w.advance(25 * 60 * 60 * 1000);
    await expect(late.w.service.respond({ notification: late.id, token: late.token, action: 'deploy' })).rejects.toMatchObject({ status: 401 });
  });

  it('answers only the person\'s own notice from the app, once', async () => {
    const { w, id } = await sent();
    const bob = await w.user('Bob');
    await expect(w.service.answer({ notification: id, action: 'deploy' }, bob.id)).rejects.toMatchObject({ status: 404 });
    await w.service.answer({ notification: id, action: 'deploy' }, w.admin.id);
    await expect(w.service.answer({ notification: id, action: 'hold' }, w.admin.id)).rejects.toMatchObject({ status: 409 });
  });

  it('the reply page shows the notice and sends the person\'s reply into the chat', async () => {
    const { w, id, token } = await sent({ reply: true });
    const view = await w.service.view(id, w.admin.id);
    expect(view).toMatchObject({ title: 'Deploy waiting', body: 'Deploy 2.4?', chat: { session: w.session.id }, reply: true, actions: [{ id: 'deploy', title: 'Deploy' }] });
    expect(view.closed).toBeUndefined();
    // a reply never goes by token: only from the page, signed in
    await expect(w.service.respond({ notification: id, token, reply: 'Ship it' })).rejects.toMatchObject({ status: 422 });
    const answered = await w.service.answer({ notification: id, reply: 'Ship it tonight, after 9.' }, w.admin.id);
    const message = await w.store.table('messages').get(answered.message);
    expect(message?.parts[0]).toEqual({ type: 'text', text: 'Ship it tonight, after 9.' });
    expect(message?.notified).toMatchObject({ reply: true });
    expect((await w.service.view(id, w.admin.id)).closed).toMatch(/answered already/);
  });
});

describe('hub/notify_me, more ways in and out', () => {
  it('leads to a message of its chat and never another chat’s, and is refused for a chat that is gone', async () => {
    const w = await world();
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, parts: [{ type: 'text', text: 'hi' }], client: { timeZone: 'UTC', locale: 'en', now: 0 } });
    await w.service.send(w.caller(), { title: 'x', body: 'y', link: { message: sent.message.id } });
    const [item] = (await w.store.table('notifications').find({ where: { user: w.admin.id, reason: 'chat-notice' }, limit: 50 })).items;
    expect(item?.link).toEqual({ session: w.session.id, open: { message: sent.message.id } });
    await expect(w.service.send(w.caller(), { title: 'x', body: 'y', link: { message: IDS.message.parse('msg_elsewhere') } })).rejects.toThrow(/not a message of this chat/);
    await expect(w.service.send(w.caller(IDS.session.parse('ses_gone')), { title: 'x', body: 'y' })).rejects.toThrow('This chat is gone.');
  });

  it('takes one button or one reply, only the kind the notice offers, and says why a notice is closed', async () => {
    const w = await world();
    await w.service.send(w.caller(), { title: 'Pick', body: 'Pick one', actions: [{ id: 'a', title: 'A' }] });
    await w.service.send(w.caller(w.session.id, undefined, 'run_plain'), { title: 'FYI', body: 'Nothing to answer' });
    const items = (await w.store.table('notifications').find({ where: { user: w.admin.id, reason: 'chat-notice' }, limit: 50 })).items;
    const pick = items.find((n) => n.title === 'Pick');
    const plain = items.find((n) => n.title === 'FYI');
    if (pick === undefined || plain === undefined) throw new Error('the notices were not sent');
    await expect(w.service.answer({ notification: pick.id, action: 'a', reply: 'and words' }, w.admin.id)).rejects.toMatchObject({ status: 422, code: 'NOTICE_ANSWER' });
    await expect(w.service.answer({ notification: pick.id, reply: 'words' }, w.admin.id)).rejects.toMatchObject({ status: 422, code: 'NOTICE_REPLY' });
    expect((await w.service.view(plain.id, w.admin.id)).closed).toBe('It takes no answer.');
    await w.settings({ answers: false });
    expect((await w.service.view(pick.id, w.admin.id)).closed).toMatch(/turned off/);
    await w.settings({ answers: true });
    w.advance(25 * 60 * 60 * 1000);
    expect((await w.service.view(pick.id, w.admin.id)).closed).toMatch(/expired/);
  });

  it('sends an answer to a stopped subagent’s notice into the chat it came from, and to a working one’s own chat', async () => {
    const w = await world();
    const sub = await w.chat.sessions.create({ owner: w.admin.id });
    await w.store.table('sessions').update(sub.id, { subagent: { run: IDS.run.parse('run_sub'), turn: IDS.turn.parse('trn_sub'), chat: w.session.id, level: 1, depthLeft: 0, limits: { maxSpend: 1, timeout: 60_000, depth: 0 } } });
    await w.service.send(w.caller(sub.id), { title: 'Which?', body: 'Which one?', actions: [{ id: 'a', title: 'A' }] });
    await w.service.send(w.caller(sub.id, undefined, 'run_notify9'), { title: 'Which again?', body: 'Which one now?', actions: [{ id: 'b', title: 'B' }] });
    const items = (await w.store.table('notifications').find({ where: { user: w.admin.id, reason: 'chat-notice' }, limit: 50 })).items;
    const first = items.find((n) => n.title === 'Which?');
    const second = items.find((n) => n.title === 'Which again?');
    if (first === undefined || second === undefined) throw new Error('the notices were not sent');
    expect((await w.service.answer({ notification: first.id, action: 'a' }, w.admin.id)).session).toBe(w.session.id);
    await w.store.table('runs').insert(makeRun({ id: IDS.run.parse('run_subagent'), fn: QualifiedName.parse('hub/chat'), turn: IDS.turn.parse('trn_sub'), actor: w.admin.id, session: sub.id, key: SUBAGENT_KEY, status: 'running' }));
    expect((await w.service.answer({ notification: second.id, action: 'b' }, w.admin.id)).session).toBe(sub.id);
  });
});
