/**
 * Chat notices on the device (`hub/notify_me`), for the service worker (`sw/sw.ts`): how one is shown (its buttons, a
 * Reply button, its pictures and options) and what a click on it does. A button press is posted straight to the hub
 * with the notice's token (`respondNotification`), so it works with the app closed and no sign-in; Reply, and a tap on
 * an answerable notice (an iPhone shows no buttons), open the reply page (`/reply?n=<id>`), which shows the buttons and
 * a text box. A press the hub refuses (expired, answered already) opens the reply page too, which says why.
 */
import { NOTIFY_REPLY_ACTION, type NotificationId, type NotificationLink } from '@fnloom/core';
import { pushOpenPath, pushTag, type PushPayload } from './push-payload.ts';

/** The reply page's path, and the query key naming the notice. */
export const REPLY_PATH = '/reply';
export const REPLY_KEY = 'n';

/** The app's own icon, shown when a notice brings none. */
export const APP_ICON = '/icons/icon-192.png';

/** The hub endpoint the service worker posts a button press to (the web API's HTTP path). */
export const RESPOND_PATH = '/api/respondNotification';

/** The reply page for a notice. */
export function replyPath(id: NotificationId | string): string {
  return `${REPLY_PATH}?${REPLY_KEY}=${encodeURIComponent(id)}`;
}

/** The path a chat link opens: the chat, with a run or resource open over it (a message opens the chat). */
export function chatLinkPath(link: NotificationLink): string | undefined {
  if (!('session' in link)) return undefined;
  const base = `/chat/${encodeURIComponent(link.session)}`;
  if (link.open?.run !== undefined) return `${base}?run=${encodeURIComponent(link.open.run)}`;
  if (link.open?.resource !== undefined) return `${base}?resource=${encodeURIComponent(link.open.resource)}`;
  return base;
}

/** What a shown notice keeps (the notification's `data`): where a tap leads, and how to answer it. */
export interface NoticeData {
  readonly link: string;
  readonly notice: { readonly id: string; readonly token?: string; readonly actions: readonly string[]; readonly reply: boolean };
}

/** A notification as the service worker shows it. */
export interface Shown {
  readonly title: string;
  readonly options: NotificationOptions & {
    actions?: { action: string; title: string }[]; renotify?: boolean; image?: string; requireInteraction?: boolean; silent?: boolean;
  };
}

/**
 * How a chat notice is shown: its title and body, tagged by its key (a later one with the same tag replaces it), its
 * buttons then Reply as actions, its pictures, and its options. A tap opens it in the Inbox when it is there (marking it
 * read), else its chat; an answerable one's tap opens the reply page instead.
 */
export function noticeShown(payload: PushPayload): Shown | undefined {
  const notice = payload.notice;
  if (notice === undefined) return undefined;
  const actions = [
    ...notice.actions.map((a) => ({ action: a.id, title: a.title })),
    ...(notice.reply ? [{ action: NOTIFY_REPLY_ACTION, title: 'Reply' }] : []),
  ];
  const answerable = notice.token !== undefined && actions.length > 0;
  const link = answerable ? replyPath(payload.id) : notice.inbox ? pushOpenPath(payload) : chatLinkPath(payload.link) ?? pushOpenPath(payload);
  const data: NoticeData = {
    link, notice: { id: payload.id, ...(notice.token === undefined ? {} : { token: notice.token }), actions: notice.actions.map((a) => a.id), reply: notice.reply },
  };
  return {
    title: payload.title,
    options: {
      body: payload.body, tag: pushTag(payload), icon: notice.icon ?? APP_ICON, data,
      ...(notice.image === undefined ? {} : { image: notice.image }),
      ...(actions.length === 0 ? {} : { actions }),
      ...(notice.requireInteraction === true ? { requireInteraction: true } : {}),
      ...(notice.silent === true ? { silent: true } : {}),
      // a replacement buzzes again only when asked (a renotify needs a tag, which every notice has)
      ...(notice.renotify === true ? { renotify: true } : {}),
    },
  };
}

/** What a click on a shown notice does: open a path, or post a button press (opening `fallback` when it is refused). */
export type NoticeClick =
  | { readonly kind: 'open'; readonly path: string }
  | { readonly kind: 'respond'; readonly notification: string; readonly token: string; readonly action: string; readonly fallback: string };

/** Read a shown notification's data as a notice's, or undefined when it is some other notification. */
function noticeData(data: unknown): NoticeData | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const link: unknown = Reflect.get(data, 'link');
  const notice: unknown = Reflect.get(data, 'notice');
  if (typeof link !== 'string' || !link.startsWith('/') || link.startsWith('//') || typeof notice !== 'object' || notice === null) return undefined;
  const id: unknown = Reflect.get(notice, 'id');
  const token: unknown = Reflect.get(notice, 'token');
  const actions: unknown = Reflect.get(notice, 'actions');
  const reply: unknown = Reflect.get(notice, 'reply');
  if (typeof id !== 'string' || !Array.isArray(actions)) return undefined;
  return {
    link, notice: { id, ...(typeof token === 'string' ? { token } : {}), actions: actions.filter((a): a is string => typeof a === 'string'), reply: reply === true },
  };
}

/** What a click on a notice does, or undefined when it is no notice (the plain push handling takes it). */
export function noticeClick(data: unknown, action: string): NoticeClick | undefined {
  const shown = noticeData(data);
  if (shown === undefined) return undefined;
  const reply = replyPath(shown.notice.id);
  if (action === NOTIFY_REPLY_ACTION) return { kind: 'open', path: reply };
  if (action !== '' && shown.notice.actions.includes(action)) {
    return shown.notice.token === undefined ? { kind: 'open', path: reply } : { kind: 'respond', notification: shown.notice.id, token: shown.notice.token, action, fallback: reply };
  }
  return { kind: 'open', path: shown.link };
}

/** Post a button press to the hub with the notice's token. True when the hub took it. */
export async function postPress(click: Extract<NoticeClick, { kind: 'respond' }>, fetcher: typeof fetch): Promise<boolean> {
  try {
    const answer = await fetcher(RESPOND_PATH, {
      method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'omit',
      body: JSON.stringify({ notification: click.notification, token: click.token, action: click.action }),
    });
    return answer.ok;
  } catch {
    return false;
  }
}

/**
 * Handle a click on a notice: post a press (opening the reply page when the hub refuses it, so the person learns why
 * and can answer in the app), or open a path. `open` focuses a window of the app at the path, or opens one.
 */
export async function handleNoticeClick(click: NoticeClick, deps: { readonly fetch: typeof fetch; readonly open: (path: string) => Promise<void> }): Promise<void> {
  if (click.kind === 'open') { await deps.open(click.path); return; }
  if (!(await postPress(click, deps.fetch))) await deps.open(click.fallback);
}
