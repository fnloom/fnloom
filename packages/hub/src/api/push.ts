/**
 * Web push (VAPID) with `@ayepi/push`. The hub signs pushes with its VAPID keys (given in `pushEnv`, or generated
 * into the keys file). A subscription the push service says is gone (404, 410) is removed.
 */
import { WebPush, generateVapidKeys as makeVapidKeys, type PushSender, type VapidDetails, type VapidKeys } from '@ayepi/push';
import type { ActorId, NoticePush, Notification, NotifyUrgency, PushSubscription } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import type { HubIdentityService } from '../boot/identity.ts';
import type { PushService } from './index.ts';

export type { PushSender } from '@ayepi/push';

const PAGE = 100;

/** How long a push service keeps an undelivered push, in seconds (web push's unit). */
const PUSH_TTL = 24 * 60 * 60;

/** The library's sender, keeping undelivered pushes for a day. */
export function webPushSender(vapid: VapidDetails): PushSender {
  return new WebPush({ vapid, defaults: { ttl: PUSH_TTL } });
}

/** Make a VAPID key pair. */
export function generateVapidKeys(): Promise<VapidKeys> {
  return makeVapidKeys();
}

/**
 * What a push carries to the service worker: enough to show it and open the right place. Its title starts with the
 * hub's display name, so a push says which hub it is from ("Family Desk: Approve fs/write?").
 */
export function pushPayload(notification: Notification, hubName: string, extras?: PushExtras): string {
  return JSON.stringify({
    id: notification.id, title: `${hubName}: ${notification.title}`, body: notification.body, link: notification.link, reason: notification.reason,
    // a second link is a push action; a key is its tag, so a later notice of the same key replaces it on the phone
    ...(notification.also === undefined ? {} : { also: notification.also }),
    ...(notification.key === undefined ? {} : { key: notification.key }),
    ...(notification.tone === undefined ? {} : { tone: notification.tone }),
    // a chat notice (`hub/notify_me`): its buttons, reply, answer token and device options
    ...(extras?.notice === undefined ? {} : { notice: extras.notice }),
  });
}

/** What a push carries besides its notification, and how urgent it is (`hub/notify_me`). */
export interface PushExtras {
  /** The push's `Urgency` header. */
  readonly urgency?: NotifyUrgency;
  /** A chat notice's buttons, reply, answer token and device options. */
  readonly notice?: NoticePush;
}

/** Pushes to every browser a user subscribed. */
export class WebPushService implements PushService {
  readonly #store: HubStore;
  readonly #sender: PushSender;
  readonly #publicKey: string;
  readonly #onError: (error: unknown, subscription: PushSubscription) => void;
  readonly #identity: Pick<HubIdentityService, 'identity'>;

  constructor(options: {
    store: HubStore; sender: PushSender; publicKey: string; identity: Pick<HubIdentityService, 'identity'>; onError: (error: unknown, subscription: PushSubscription) => void;
  }) {
    this.#store = options.store;
    this.#identity = options.identity;
    this.#sender = options.sender;
    this.#publicKey = options.publicKey;
    this.#onError = options.onError;
  }

  publicKey(): string {
    return this.#publicKey;
  }

  async send(user: ActorId, notification: Notification, extras?: PushExtras): Promise<{ sent: number; gone: number }> {
    const table = this.#store.table('pushSubscriptions');
    const payload = pushPayload(notification, (await this.#identity.identity()).name, extras);
    const options = extras?.urgency === undefined ? undefined : { urgency: extras.urgency };
    let sent = 0;
    const gone: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await table.find({ where: { user }, limit: PAGE, ...(cursor === undefined ? {} : { cursor }) });
      const results = await Promise.all(page.items.map(async (subscription) => {
        try {
          return { subscription, result: await this.#sender.send({ endpoint: subscription.endpoint, keys: subscription.keys }, payload, options) };
        } catch (error) {
          this.#onError(error, subscription);
          return { subscription, result: undefined };
        }
      }));
      for (const { subscription, result } of results) {
        if (result === undefined) { continue; }
        if (result.gone) {
          gone.push(subscription.id);
        } else if (result.ok) {
          sent += 1;
        } else {
          // Refused for now (rate limited, too large, bad keys): reported, and the subscription is kept.
          this.#onError(new Error(`the push service answered ${result.status}`), subscription);
        }
      }
      cursor = page.cursor;
    } while (cursor !== undefined);
    // Removed after paging, so the cursor isn't disturbed.
    for (const id of gone) { await table.remove(id); }
    return { sent, gone: gone.length };
  }
}
