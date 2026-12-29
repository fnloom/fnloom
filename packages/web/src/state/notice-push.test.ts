/** The service worker's side of chat notices: how one is shown, and what a click on it does. */
import { describe, expect, it, vi } from 'vitest';
import { NotificationId, SessionId } from '@fnloom/core';
import { chatLinkPath, handleNoticeClick, noticeClick, noticeShown, replyPath, RESPOND_PATH } from './notice-push.ts';
import type { PushPayload } from './push-payload.ts';
import { PushPayloadSchema } from './push-schema.ts';

const ID = NotificationId.parse('ntf_1');
const SESSION = SessionId.parse('ses_1');

/** A notice's push payload as the hub sends it. */
function payload(notice: Record<string, unknown>, extra: Record<string, unknown> = {}): PushPayload {
  return PushPayloadSchema.parse({ id: ID, title: 'Hub: Deploy waiting', body: 'Deploy 2.4?', reason: 'chat-notice', link: { session: SESSION }, notice: { inbox: true, actions: [], reply: false, ...notice }, ...extra });
}

describe('showing a chat notice', () => {
  it('shows its buttons then Reply, its options and pictures, tagged by its key', () => {
    const shown = noticeShown(payload({
      actions: [{ id: 'deploy', title: 'Deploy' }], reply: true, token: 't'.repeat(43), requireInteraction: true, silent: true, renotify: true, image: '/files/i.png', icon: '/files/c.png',
    }, { key: 'notify:ses_1:deploy' }));
    expect(shown?.title).toBe('Hub: Deploy waiting');
    expect(shown?.options).toMatchObject({
      body: 'Deploy 2.4?', tag: 'notify:ses_1:deploy', icon: '/files/c.png', image: '/files/i.png', requireInteraction: true, silent: true, renotify: true,
      actions: [{ action: 'deploy', title: 'Deploy' }, { action: 'reply', title: 'Reply' }],
      // an answerable notice's tap opens the reply page (an iPhone shows no buttons)
      data: { link: replyPath(ID), notice: { id: ID, token: 't'.repeat(43), actions: ['deploy'], reply: true } },
    });
  });

  it('leads a tap to the Inbox when it is there, else to its chat; with the app icon and no options it wasn\'t given', () => {
    const inInbox = noticeShown(payload({}));
    expect(inInbox?.options).toMatchObject({ icon: '/icons/icon-192.png', data: { link: `/inbox?open=${ID}` } });
    expect(inInbox?.options).not.toHaveProperty('renotify');
    expect(inInbox?.options).not.toHaveProperty('actions');
    const deviceOnly = noticeShown(payload({ inbox: false }, { link: { session: SESSION, open: { run: 'run_9' } } }));
    expect(deviceOnly?.options.data).toMatchObject({ link: '/chat/ses_1?run=run_9' });
    // a plain push is no notice
    expect(noticeShown(PushPayloadSchema.parse({ id: ID, title: 't', body: 'b', reason: 'message', link: { session: SESSION } }))).toBeUndefined();
  });

  it('opens a run or resource over the chat', () => {
    expect(chatLinkPath({ session: SESSION })).toBe('/chat/ses_1');
    expect(chatLinkPath({ session: SESSION, open: { resource: 'files://a b.png' } })).toBe('/chat/ses_1?resource=files%3A%2F%2Fa%20b.png');
    expect(chatLinkPath({ run: 'run_1' })).toBeUndefined();
  });
});

describe('clicking a chat notice', () => {
  const data = { link: '/inbox?open=ntf_1', notice: { id: 'ntf_1', token: 'tok-1', actions: ['deploy', 'hold'], reply: true } };

  it('posts a button press with the notice\'s token, and opens nothing when the hub takes it', async () => {
    const click = noticeClick(data, 'deploy');
    expect(click).toEqual({ kind: 'respond', notification: 'ntf_1', token: 'tok-1', action: 'deploy', fallback: replyPath('ntf_1') });
    const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}', { status: 200 })));
    const open = vi.fn(() => Promise.resolve());
    if (click === undefined) throw new Error('no click');
    await handleNoticeClick(click, { fetch: fetcher, open });
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe(RESPOND_PATH);
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit' });
    expect(JSON.parse(typeof init?.body === 'string' ? init.body : '')).toEqual({ notification: 'ntf_1', token: 'tok-1', action: 'deploy' });
    expect(open).not.toHaveBeenCalled();
  });

  it('opens the reply page when the hub refuses the press or can\'t be reached', async () => {
    const click = noticeClick(data, 'hold');
    if (click === undefined) throw new Error('no click');
    const open = vi.fn(() => Promise.resolve());
    await handleNoticeClick(click, { fetch: () => Promise.resolve(new Response('{}', { status: 401 })), open });
    await handleNoticeClick(click, { fetch: () => Promise.reject(new Error('offline')), open });
    expect(open.mock.calls).toEqual([[replyPath('ntf_1')], [replyPath('ntf_1')]]);
  });

  it('Reply opens the reply page; a tap opens the notice\'s link; an unknown button or a missing token posts nothing', () => {
    expect(noticeClick(data, 'reply')).toEqual({ kind: 'open', path: replyPath('ntf_1') });
    expect(noticeClick(data, '')).toEqual({ kind: 'open', path: '/inbox?open=ntf_1' });
    expect(noticeClick(data, 'evil')).toEqual({ kind: 'open', path: '/inbox?open=ntf_1' });
    expect(noticeClick({ ...data, notice: { ...data.notice, token: undefined } }, 'deploy')).toEqual({ kind: 'open', path: replyPath('ntf_1') });
  });

  it('leaves other notifications to the plain handling, and never opens a path off the app', () => {
    expect(noticeClick({ link: '/inbox?open=ntf_1' }, '')).toBeUndefined();
    expect(noticeClick('/inbox', '')).toBeUndefined();
    expect(noticeClick({ ...data, link: '//evil.example/' }, '')).toBeUndefined();
    expect(noticeClick({ ...data, link: 'https://evil.example/' }, '')).toBeUndefined();
  });
});
