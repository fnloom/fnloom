/**
 * Inbound webhooks: an endpoint is a secret token URL (`/hooks/in/<token>`) that turns each call into a
 * `hub/webhook.received` event, with the body (at most `WEBHOOK_BODY_MAX` bytes, untrusted) and a short list of
 * headers, heard by the endpoint's owner only. This is how GitHub, Stripe or anything else that can call a public URL
 * feeds hooks; a hub on a laptop needs a tunnel for it, so first-party systems poll instead.
 *
 * Admins make endpoints, for themselves or for someone else; people who aren't admins make their own only when the
 * admin lets them (`EventsHubSettings.webhooks.who`, admins only by default). Nothing answers until someone makes an
 * endpoint. The hub keeps only a hash of each token: the token is shown once, when it is made or replaced.
 *
 * Calls sit behind two caps: each endpoint's own per minute (`perMinute`, default `WEBHOOK_DEFAULT_RATE`), then the
 * emit's cap for `hub/webhook.received` (the event catalog's rate, shared by every endpoint).
 */
import { z } from 'zod';
import { ActorId, IDS, Timestamp, type IdOf } from './primitives.ts';

/** Where endpoints are called: `<hub>/hooks/in/<token>`. */
export const WEBHOOK_PATH = '/hooks/in';
/** The largest body a call may send (bytes); a bigger one is refused with 413 and stores nothing. */
export const WEBHOOK_BODY_MAX = 32 * 1024;
/** An endpoint's calls a minute when its maker didn't choose. */
export const WEBHOOK_DEFAULT_RATE = 60;
/** The most calls a minute an endpoint may be set to take. */
export const WEBHOOK_MAX_RATE = 600;
/** The methods an endpoint answers (anything else: 405). */
export const WEBHOOK_METHODS = ['POST', 'PUT', 'PATCH'] as const;

/**
 * The request headers an event keeps (lower case), so a hook can tell what was sent and check a signature: the body's
 * type and the sender, and the event, delivery and signature headers of the common senders (GitHub, GitLab, Stripe,
 * Slack, Shopify, Twilio, Svix-style senders). Every other header is dropped; none of these carry the hub's secrets.
 * Headers that carry a shared secret as is (GitLab's x-gitlab-token, authorization, cookie) are never kept: events can
 * be forwarded and exported, and a stored secret would let anyone who sees the event call the webhook as its sender.
 */
export const WEBHOOK_HEADERS: readonly string[] = [
  'content-type', 'user-agent', 'x-request-id',
  'x-github-event', 'x-github-delivery', 'x-hub-signature', 'x-hub-signature-256', 'x-github-hook-id',
  'x-gitlab-event', 'x-gitlab-event-uuid',
  'stripe-signature',
  'x-slack-signature', 'x-slack-request-timestamp',
  'x-shopify-topic', 'x-shopify-hmac-sha256', 'x-shopify-webhook-id',
  'x-twilio-signature',
  'webhook-id', 'webhook-timestamp', 'webhook-signature', 'svix-id', 'svix-timestamp', 'svix-signature',
  'x-event-type', 'x-event-id', 'x-signature',
];
/** The longest header value an event keeps (characters); longer ones are cut. */
export const WEBHOOK_HEADER_MAX = 1_000;

export const WebhookId = IDS.webhook;
export type WebhookId = IdOf<'webhook'>;

/** An endpoint's name: what its events are titled with ("Webhook GitHub pushes called"). */
export const WebhookName = z.string().trim().min(1).max(80);

/** One inbound endpoint (`webhookEndpoints`). */
export const WebhookEndpointRecord = z.object({
  id: WebhookId,
  name: WebhookName,
  /** Who hears its events (the audience of `hub/webhook.received`). */
  owner: ActorId,
  /** The token's SHA-256 (hex): what a call's token is looked up by. The token itself is never stored. */
  tokenHash: z.string().min(1),
  /** The token's last four characters, so a person can tell which token a sender has. */
  tokenHint: z.string(),
  /** Off: calls are answered 404, as for a token the hub doesn't know. */
  enabled: z.boolean(),
  /** Calls a minute it takes (absent: `WEBHOOK_DEFAULT_RATE`). */
  perMinute: z.number().int().min(1).max(WEBHOOK_MAX_RATE).optional(),
  createdBy: ActorId,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** When a call last stored an event. */
  lastCalledAt: Timestamp.optional(),
  /** Calls that stored an event, all time. */
  calls: z.number().int().min(0),
  /** Calls refused (over its cap, too big, or the event off), all time. */
  refused: z.number().int().min(0).optional(),
});
export type WebhookEndpointRecord = z.infer<typeof WebhookEndpointRecord>;

/** An endpoint as people see it: no token hash, and the URL with the token hidden (`…/hooks/in/••••abcd`). */
export const WebhookEndpoint = WebhookEndpointRecord.omit({ tokenHash: true }).extend({
  /** The URL without the token, to show beside the hint. */
  base: z.string(),
});
export type WebhookEndpoint = z.infer<typeof WebhookEndpoint>;

/** Make an endpoint: its name, whose it is (admins only; absent: the maker's own) and its calls a minute. */
export const WebhookCreate = z.object({
  name: WebhookName,
  owner: ActorId.optional(),
  perMinute: z.number().int().min(1).max(WEBHOOK_MAX_RATE).optional(),
});
export type WebhookCreate = z.infer<typeof WebhookCreate>;

/** A new endpoint (or a new token for one): the full URL, shown this once. */
export const WebhookMade = z.object({
  endpoint: WebhookEndpoint,
  /** The URL to give the sender, with the token in it. The hub can't show it again. */
  url: z.string(),
});
export type WebhookMade = z.infer<typeof WebhookMade>;

/** Change an endpoint: its name, on or off, its calls a minute (`null`: back to the default). */
export const WebhookUpdate = z.object({
  id: WebhookId,
  name: WebhookName.optional(),
  enabled: z.boolean().optional(),
  perMinute: z.number().int().min(1).max(WEBHOOK_MAX_RATE).nullable().optional(),
});
export type WebhookUpdate = z.infer<typeof WebhookUpdate>;

/** What the endpoints page may offer the person asking. */
export const WebhookRules = z.object({
  /** They may make endpoints of their own. */
  mayMake: z.boolean(),
  /** Admins see and change everyone's endpoints, and may make them for others. */
  admin: z.boolean(),
  /** The URL endpoints are under (`<hub>/hooks/in`). */
  base: z.string(),
  /**
   * The hub has a public address (`FNLOOM_PUBLIC_URL`). Without one the URL is the hub's own address, which outside
   * senders usually can't reach (a laptop hub needs a tunnel).
   */
  publicUrl: z.boolean(),
});
export type WebhookRules = z.infer<typeof WebhookRules>;

/** Who may make endpoints of their own (the admin's `EventsHubSettings.webhooks.who`): absent means admins only. */
export function mayMakeWebhooks(who: 'everyone' | 'admins' | readonly string[] | undefined, admin: boolean, groups: readonly string[]): boolean {
  if (admin || who === 'everyone') return true;
  return who !== undefined && who !== 'admins' && who.some((group) => groups.includes(group));
}

/** The headers an event keeps from a request: the allowed list, lower case, each value cut to `WEBHOOK_HEADER_MAX`. */
export function keptWebhookHeaders(headers: Readonly<Record<string, string | readonly string[] | undefined>>): Record<string, string> {
  const allowed = new Set(WEBHOOK_HEADERS);
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (!allowed.has(key) || raw === undefined) continue;
    const value = typeof raw === 'string' ? raw : raw.join(', ');
    out[key] = value.length > WEBHOOK_HEADER_MAX ? value.slice(0, WEBHOOK_HEADER_MAX) : value;
  }
  return out;
}
