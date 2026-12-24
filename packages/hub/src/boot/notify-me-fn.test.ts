/**
 * `hub/notify_me` as the hub wires it (`notifyMeOf`, `registerNotifyMeFn`) over a chat world: one service per hub,
 * reading the hub's store, clock, notifications, access and content links when it sends; a notice sent by a run of the
 * chat reaches its person with a picture link the hub signed, and an answer lands back in the chat; a refusal fails the
 * run with the reason the agent passes on, and any other error fails it as it is.
 */
import { IDS, NOTIFY_ME_DEFAULT, QualifiedName, SystemName, type Json, type OutcomeWire, type ResourceUri, type SessionId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { chatWorld } from '../chat/testing.ts';
import { NotifyMeService } from '../chat/notify-me.ts';
import { HubFns } from '../execution/executors.ts';
import type { ExecutionJob } from '../execution/ports.ts';
import type { HubServices } from './index.ts';
import { notifyMeOf, registerNotifyMeFn } from './notify-me-fn.ts';

/** Matchers typed as the values they stand for, so they sit in expected objects. */
const containing = (text: string): unknown => expect.stringContaining(text);
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const anyOf = (type: NumberConstructor | StringConstructor): unknown => expect.any(type);

const PICTURE = 'files://pics/cat.png';
const HIDDEN = 'files://secret/plan.png';

/** A chat world and the hub services the notice service reads, from it. */
async function world() {
  const w = await chatWorld();
  const presigned: Array<{ hash: string; name: string; ttl: number }> = [];
  const hub = {
    store: w.store, clock: () => w.deps.clock(), bus: w.bus, log: w.deps.log,
    chat: { notifications: w.chat.notifications, turns: w.chat.turns },
    access: { scope: () => Promise.resolve({ seesUri: (uri: ResourceUri) => Promise.resolve(uri !== HIDDEN) }) },
    api: { content: { presignDownload: (ref: { hash: string }, name: string, ttl: number) => { presigned.push({ hash: ref.hash, name, ttl }); return Promise.resolve(`/files/content/${ref.hash}/${name}?sig=x`); } } },
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the notice service reads only these services
  const services = hub as unknown as HubServices;
  const raw = { hash: 'a'.repeat(64), size: 10, mime: 'image/png' };
  for (const uri of [PICTURE, HIDDEN] as const) {
    await w.store.table('resources').insert({ uri, system: SystemName.parse('files'), stat: { uri, name: 'pic.png', type: 'file', size: 10, version: 'v1' }, links: [], raw, seenAt: 0 });
  }
  return { w, services, presigned };
}

/** Run `hub/notify_me` as a run of `session` by the chat's admin. */
function caller(fns: HubFns, w: Awaited<ReturnType<typeof chatWorld>>, inChat: SessionId | null = w.session.id) {
  const session = inChat ?? undefined;
  return (args: Json): Promise<OutcomeWire> => {
    const run = IDS.run.parse(`run_n${String(Math.random()).slice(2, 12)}`);
    const user = { id: w.admin.id, name: 'Ada', email: 'ada@example.com', role: 'admin', groups: [], timeZone: 'UTC', locale: 'en' };
    return fns.execute(
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fn reads only the run and its request
      { run: { id: run, fn: QualifiedName.parse('hub/notify_me') }, request: { args, run: { id: run, session, user } } } as unknown as ExecutionJob,
      new AbortController().signal,
    );
  };
}

describe('hub/notify_me as the hub wires it', () => {
  it('keeps one notice service per hub', async () => {
    const { services } = await world();
    const service = notifyMeOf(services);
    expect(service).toBeInstanceOf(NotifyMeService);
    expect(notifyMeOf(services)).toBe(service);
    const other = await world();
    expect(notifyMeOf(other.services)).not.toBe(service);
  });

  it('notifies the chat\'s person with a signed picture, and their answer lands in the chat', async () => {
    const { w, services, presigned } = await world();
    w.push.subscribed.add(w.admin.id);
    const fns = new HubFns();
    registerNotifyMeFn(fns, () => notifyMeOf(services));
    const send = caller(fns, w);
    const outcome = await send({ title: 'Deploy waiting', body: 'Deploy 2.4?', image: PICTURE, link: { resource: PICTURE }, actions: [{ id: 'deploy', title: 'Deploy' }] });
    expect(outcome).toMatchObject({ status: 'done', result: { people: [{ name: anyOf(String), inbox: true, device: 'sent' }], answers: { buttons: ['deploy'], reply: false } } });
    expect(presigned).toEqual([{ hash: 'a'.repeat(64), name: 'image.png', ttl: NOTIFY_ME_DEFAULT.tokenHours * 3_600_000 }]);
    const [item] = (await w.store.table('notifications').find({ where: { user: w.admin.id }, limit: 10 })).items;
    expect(item).toMatchObject({ reason: 'chat-notice', title: 'Deploy waiting', link: { session: w.session.id, open: { resource: PICTURE } } });

    // the person's answer becomes their message in the chat, through the hub's turns
    const answered = await notifyMeOf(services).answer({ notification: IDS.notification.parse(String(item?.id)), action: 'deploy' }, w.admin.id);
    const message = await w.store.table('messages').get(answered.message);
    expect(message?.parts[0]).toEqual({ type: 'text', text: 'Deploy' });
    expect(w.bus.of('notification').some((event) => event.notification.id === item?.id)).toBe(true);
  });

  it('fails the run with the refusal\'s code and words, and passes other errors on as they are', async () => {
    const { w, services } = await world();
    const fns = new HubFns();
    registerNotifyMeFn(fns, () => notifyMeOf(services));
    const send = caller(fns, w);
    expect(await send({ title: 'x', body: 'y', image: HIDDEN })).toMatchObject({ status: 'failed', error: { code: 'notify-me-picture', message: matching(/may open/) } });
    expect(await caller(fns, w, null)({ title: 'x', body: 'y' })).toMatchObject({ status: 'failed', error: { code: 'notify-me-no-chat' } });

    const broken = new HubFns();
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a service that only fails
    registerNotifyMeFn(broken, () => ({ send: () => Promise.reject(new Error('store gone')) }) as unknown as NotifyMeService);
    const failed = await caller(broken, w)({ title: 'x', body: 'y' });
    expect(failed).toMatchObject({ status: 'failed', error: { message: containing('store gone') } });
    expect(failed.status === 'failed' ? failed.error.code ?? '' : 'done').not.toMatch(/^notify-me-/);
  });
});
