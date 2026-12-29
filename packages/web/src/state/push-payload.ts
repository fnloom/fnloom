/**
 * What a web push carries and where its click leads, shared by the app and its service worker (`sw/sw.ts`), so both
 * read the one shape: the notification's own fields, as the hub sends them. A push with a second link (`also`) offers
 * it as an action; one with a `key` is tagged by it, so a later one of the same key replaces it on the phone.
 *
 * The worker imports this module, so it imports nothing at run time: no zod and none of `@fnloom/core` (types only),
 * which keeps the worker's build a few kilobytes (`scripts/web-budget.ts` checks it). `readPushPayload` checks the
 * fields the worker reads; `push-schema.ts` is the same shape as a zod schema, and a test keeps the two agreeing.
 */
import type { NoticePush, Notification } from '@fnloom/core';

/** What a push carries; a chat notice (`hub/notify_me`) also its buttons, reply, answer token and device options (`notice`). */
export type PushPayload = Pick<Notification, 'id' | 'title' | 'body' | 'link' | 'reason' | 'also' | 'key' | 'tone'> & { notice?: NoticePush | undefined };

/** A field of an object, or undefined. */
function field(value: object, key: string): unknown {
  return Reflect.get(value, key);
}

/** An object (not null, not an array). */
function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Absent, or of the given kind. */
function optional(value: unknown, kind: 'string' | 'boolean'): boolean {
  return value === undefined || typeof value === kind;
}

/** Whether a value is a notice's push part: its buttons, reply, token and device options. */
function isNoticePush(value: unknown): value is NoticePush {
  if (!isObject(value)) return false;
  const actions = field(value, 'actions');
  return typeof field(value, 'inbox') === 'boolean' && typeof field(value, 'reply') === 'boolean'
    && Array.isArray(actions) && actions.every((a: unknown) => isObject(a) && typeof field(a, 'id') === 'string' && typeof field(a, 'title') === 'string')
    && optional(field(value, 'token'), 'string') && optional(field(value, 'image'), 'string') && optional(field(value, 'icon'), 'string')
    && optional(field(value, 'requireInteraction'), 'boolean') && optional(field(value, 'silent'), 'boolean') && optional(field(value, 'renotify'), 'boolean');
}

/** The tones a notification has. */
const TONES: readonly unknown[] = ['ok', 'failed', 'info'];

/** Whether a value is a push the hub sent: what the worker reads of it has the right shape. */
export function isPushPayload(value: unknown): value is PushPayload {
  if (!isObject(value)) return false;
  const also = field(value, 'also');
  const key = field(value, 'key');
  const tone = field(value, 'tone');
  const notice = field(value, 'notice');
  return typeof field(value, 'id') === 'string' && field(value, 'id') !== '' && typeof field(value, 'title') === 'string' && typeof field(value, 'body') === 'string'
    && typeof field(value, 'reason') === 'string' && isObject(field(value, 'link'))
    && (also === undefined || (isObject(also) && typeof field(also, 'label') === 'string' && field(also, 'label') !== '' && isObject(field(also, 'link'))))
    && (key === undefined || (typeof key === 'string' && key !== ''))
    && (tone === undefined || TONES.includes(tone))
    && (notice === undefined || isNoticePush(notice));
}

/** A push's payload as the hub sent it (its JSON), or undefined when it isn't JSON or isn't a push. */
export function readPushPayload(json: () => unknown): PushPayload | undefined {
  let value: unknown;
  try { value = json(); } catch { return undefined; }
  return isPushPayload(value) ? value : undefined;
}

/** The query key the inbox opens a notification by (a push's click lands there). */
export const OPEN_KEY = 'open';
/** The query key saying which of a notification's links to follow when the inbox opens it (`also`: its second). */
export const VIA_KEY = 'via';

/** Which of a notification's links opening it follows: its main link, or its second (`also`); `routes.ts` has its schema. */
export const NOTICE_VIAS = ['link', 'also'] as const;
export type NoticeVia = (typeof NOTICE_VIAS)[number];

/** The push action that opens a notification's second link. */
export const ALSO_ACTION = 'also';

/** Where clicking a push leads: the inbox, which opens the notification as a click there would (its second link for the action). */
export function pushOpenPath(payload: Pick<PushPayload, 'id'>, via: NoticeVia = 'link'): string {
  return `/inbox?${OPEN_KEY}=${encodeURIComponent(payload.id)}${via === 'also' ? `&${VIA_KEY}=also` : ''}`;
}

/** The tag a push is shown under: its key when it has one (a later one replaces it), else its own id. */
export function pushTag(payload: Pick<PushPayload, 'id' | 'key'>): string {
  return payload.key ?? payload.id;
}

/** Where a push leads when clicked (`link`) and when its action is (`also`), kept on the shown notification. */
export interface PushTargets {
  readonly link: string;
  readonly also?: string;
}

/** The paths a push's click and action open. */
export function pushTargets(payload: Pick<PushPayload, 'id' | 'also'>): PushTargets {
  return payload.also === undefined ? { link: pushOpenPath(payload) } : { link: pushOpenPath(payload), also: pushOpenPath(payload, 'also') };
}

/** The path a click opens: the action's when it was the action, else the push's own (an older push kept a bare path). */
export function clickedPath(data: unknown, action: string): string {
  const inApp = (path: unknown): path is string => typeof path === 'string' && path.startsWith('/') && !path.startsWith('//');
  if (inApp(data)) { return data; }
  if (typeof data === 'object' && data !== null) {
    const also: unknown = Reflect.get(data, 'also');
    const link: unknown = Reflect.get(data, 'link');
    if (action === ALSO_ACTION && inApp(also)) { return also; }
    if (inApp(link)) { return link; }
  }
  return '/inbox';
}
