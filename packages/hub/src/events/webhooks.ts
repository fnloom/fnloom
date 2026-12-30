/**
 * Inbound webhooks (`@fnloom/core` `webhooks.ts`): the endpoints people make, and what a call to one does.
 *
 * - **Managing** (`webhookRules`, `webhookList`, `webhookCreate`, …): admins see and change every endpoint and may
 *   make one for anyone; a person who isn't an admin sees and changes only their own, and makes one only when the
 *   admin's `EventsHubSettings.webhooks.who` lets them (admins only by default). A token is made from 32 random bytes,
 *   shown once in the URL, and kept only as its SHA-256. An admin's change is reported as `admin.action`.
 * - **A call** (`receive`, from the `/hooks/in/<token>` route): the token is looked up by its hash; an unknown token, an
 *   endpoint turned off, and one whose owner is gone, turned off or no longer allowed all answer the same "not found".
 *   Then the endpoint's own cap (`perMinute` a minute), then the emit, which checks the payload and applies the event
 *   catalog's own switch and rate for `hub/webhook.received`. The event is the owner's: emitted as them, heard by them.
 */
import { createHash, randomBytes } from 'node:crypto';
import { reject } from '@ayepi/core';
import {
  mayMakeWebhooks, mintId, WEBHOOK_DEFAULT_RATE, WEBHOOK_PATH, WebhookCreate, WebhookUpdate,
  type ActorId, type WebhookEndpoint, type WebhookEndpointRecord, type WebhookId, type WebhookMade, type WebhookRules,
} from '@fnloom/core';
import type { AccessScope } from '../access/index.ts';
import type { EventBus } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { readEventsSettings } from './admin.ts';
import { HUB_EVENTS_SYSTEM } from './catalog.ts';
import { EventRateGate } from './rate.ts';
import type { EmitDone, EventService } from './service.ts';

/** Who is asking, as the web API knows them. */
export interface WebhookAsker {
  readonly id: ActorId;
}

/** What the endpoints read and do. */
export interface WebhookDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly scope: (actor: ActorId) => Promise<AccessScope>;
  readonly bus: Pick<EventBus, 'publish'>;
  readonly service: () => Pick<EventService, 'emit'>;
  /** The hub's address as senders reach it (`FNLOOM_PUBLIC_URL`, else `FNLOOM_URL`). */
  readonly hubUrl: string;
  /** Whether `hubUrl` is a public address (`FNLOOM_PUBLIC_URL` is set). */
  readonly publicUrl: boolean;
  /** A new token (tests give stable ones). Default: 32 random bytes, base64url. */
  readonly token?: () => string;
}

/** One call to an endpoint, as the route read it. */
export interface WebhookCall {
  readonly token: string;
  readonly method: string;
  readonly contentType: string;
  /** The body as text (at most `WEBHOOK_BODY_MAX` bytes, checked by the route). */
  readonly body: string;
  /** The headers kept (`keptWebhookHeaders`). */
  readonly headers: Readonly<Record<string, string>>;
}

/** What became of a call: the HTTP status the route answers, and the event when one stored. */
export type WebhookAnswer =
  | { readonly status: 202; readonly event: string }
  | { readonly status: 404 | 413 | 429 | 503; readonly why: string };

/** A token's hash, as stored. */
export function webhookTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** The default token: 32 random bytes as base64url (43 characters). */
const newToken = (): string => randomBytes(32).toString('base64url');

/** A plausible token (what the route bothers to look up): base64url, 20 to 200 characters. */
export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,200}$/;

/** Inbound webhook endpoints: managing them, and a call to one. */
export class WebhookEndpoints {
  readonly #deps: WebhookDeps;
  readonly #gate: EventRateGate;

  constructor(deps: WebhookDeps) {
    this.#deps = deps;
    // one window per endpoint; the hub-wide cap is the emit's (its own gate)
    this.#gate = new EventRateGate(deps.clock, Number.MAX_SAFE_INTEGER);
  }

  /** The URL endpoints are under. */
  get base(): string {
    return `${this.#deps.hubUrl.replace(/\/+$/, '')}${WEBHOOK_PATH}`;
  }

  /** Whether a person may make endpoints of their own now (admins always). */
  async #mayMake(scope: AccessScope): Promise<boolean> {
    if (scope.admin) return true;
    const who = (await readEventsSettings(this.#deps.store)).value.webhooks?.who;
    if (who === undefined || who === 'admins') return false;
    const groups = (await allRows(this.#deps.store.table('memberships'), { where: { user: scope.actor } })).map((row) => row.group);
    return mayMakeWebhooks(who, false, groups);
  }

  /** What the page may offer the asker. */
  async rules(asker: WebhookAsker): Promise<WebhookRules> {
    const scope = await this.#deps.scope(asker.id);
    return { mayMake: await this.#mayMake(scope), admin: scope.admin, base: this.base, publicUrl: this.#deps.publicUrl };
  }

  /** An endpoint as people see it. */
  view(record: WebhookEndpointRecord): WebhookEndpoint {
    const { tokenHash: _hash, ...rest } = record;
    return { ...rest, base: this.base };
  }

  /** The endpoints the asker may manage: every one for an admin, else their own; newest first. */
  async list(asker: WebhookAsker): Promise<WebhookEndpoint[]> {
    const scope = await this.#deps.scope(asker.id);
    const rows = await allRows(this.#deps.store.table('webhookEndpoints'), scope.admin ? {} : { where: { owner: asker.id } });
    return rows.sort((a, b) => b.createdAt - a.createdAt).map((row) => this.view(row));
  }

  /** An endpoint the asker may manage (404 for any other, so ids of others' endpoints tell nothing). */
  async #mine(id: WebhookId, scope: AccessScope): Promise<WebhookEndpointRecord> {
    const row = await this.#deps.store.table('webhookEndpoints').get(id);
    if (row === undefined || (!scope.admin && row.owner !== scope.actor)) throw reject(404, 'NO_WEBHOOK', `no webhook endpoint ${id}`);
    return row;
  }

  /** Report an admin's change. */
  #audit(scope: AccessScope, endpoint: string): void {
    if (scope.admin) this.#deps.bus.publish('admin.action', { by: scope.actor, endpoint, read: false });
  }

  /** A fresh token and its URL. */
  #token(): { token: string; hash: string; hint: string } {
    const token = (this.#deps.token ?? newToken)();
    return { token, hash: webhookTokenHash(token), hint: token.slice(-4) };
  }

  /** Make an endpoint: the asker's own, or (admins) anyone's. Its full URL is in the answer, and nowhere else ever. */
  async create(input: WebhookCreate, asker: WebhookAsker): Promise<WebhookMade> {
    const parsed = WebhookCreate.parse(input);
    const scope = await this.#deps.scope(asker.id);
    if (!(await this.#mayMake(scope))) throw reject(403, 'NO_WEBHOOKS', 'Only admins may make webhook endpoints on this hub.');
    const owner = parsed.owner ?? asker.id;
    if (owner !== asker.id) {
      if (!scope.admin) throw reject(403, 'NOT_YOURS', 'Only an admin may make an endpoint for someone else.');
      const actor = await this.#deps.store.table('actors').get(owner);
      if (actor?.kind !== 'user' || actor.disabled) throw reject(400, 'NO_PERSON', `no person ${owner}`);
    }
    const { token, hash, hint } = this.#token();
    const now = this.#deps.clock();
    const record: WebhookEndpointRecord = {
      id: mintId('webhook'), name: parsed.name, owner, tokenHash: hash, tokenHint: hint, enabled: true,
      ...(parsed.perMinute === undefined ? {} : { perMinute: parsed.perMinute }),
      createdBy: asker.id, createdAt: now, updatedAt: now, calls: 0,
    };
    await this.#deps.store.table('webhookEndpoints').put(record);
    this.#audit(scope, 'webhookCreate');
    return { endpoint: this.view(record), url: `${this.base}/${token}` };
  }

  /** Rename, turn on or off, or change the calls a minute. */
  async update(input: WebhookUpdate, asker: WebhookAsker): Promise<WebhookEndpoint> {
    const parsed = WebhookUpdate.parse(input);
    const scope = await this.#deps.scope(asker.id);
    const row = await this.#mine(parsed.id, scope);
    const { perMinute: _rate, ...rest } = row;
    const perMinute = parsed.perMinute === undefined ? row.perMinute : parsed.perMinute ?? undefined;
    const next: WebhookEndpointRecord = {
      ...rest, ...(parsed.name === undefined ? {} : { name: parsed.name }), ...(parsed.enabled === undefined ? {} : { enabled: parsed.enabled }),
      ...(perMinute === undefined ? {} : { perMinute }), updatedAt: this.#deps.clock(),
    };
    await this.#deps.store.table('webhookEndpoints').put(next);
    this.#audit(scope, 'webhookUpdate');
    return this.view(next);
  }

  /** A new token: the old URL stops answering at once. */
  async rotate(id: WebhookId, asker: WebhookAsker): Promise<WebhookMade> {
    const scope = await this.#deps.scope(asker.id);
    const row = await this.#mine(id, scope);
    const { token, hash, hint } = this.#token();
    const next: WebhookEndpointRecord = { ...row, tokenHash: hash, tokenHint: hint, updatedAt: this.#deps.clock() };
    await this.#deps.store.table('webhookEndpoints').put(next);
    this.#audit(scope, 'webhookRotate');
    return { endpoint: this.view(next), url: `${this.base}/${token}` };
  }

  /** Delete an endpoint; the events it made stay until retention removes them. */
  async remove(id: WebhookId, asker: WebhookAsker): Promise<{ ok: true }> {
    const scope = await this.#deps.scope(asker.id);
    const row = await this.#mine(id, scope);
    await this.#deps.store.table('webhookEndpoints').remove(row.id);
    this.#audit(scope, 'webhookDelete');
    return { ok: true };
  }

  /**
   * The endpoint a token opens, when it answers now: on, its owner a person who isn't turned off, and either the owner
   * may make endpoints now or an admin (still one) made it for them.
   */
  async #answering(token: string): Promise<WebhookEndpointRecord | undefined> {
    if (!TOKEN_SHAPE.test(token)) return undefined;
    const hash = webhookTokenHash(token);
    const row = (await this.#deps.store.table('webhookEndpoints').find({ where: { tokenHash: hash }, limit: 1 })).items[0];
    if (row === undefined || !row.enabled) return undefined;
    const owner = await this.#deps.store.table('actors').get(row.owner);
    if (owner?.kind !== 'user' || owner.disabled) return undefined;
    if (await this.#mayMake(await this.#deps.scope(row.owner))) return row;
    return row.createdBy !== row.owner && (await this.#deps.scope(row.createdBy)).admin ? row : undefined;
  }

  /** Count a call on its endpoint (stored, or refused). */
  async #count(row: WebhookEndpointRecord, stored: boolean): Promise<void> {
    const table = this.#deps.store.table('webhookEndpoints');
    const now = await table.get(row.id);
    if (now === undefined) return;
    await table.put(stored ? { ...now, calls: now.calls + 1, lastCalledAt: this.#deps.clock() } : { ...now, refused: (now.refused ?? 0) + 1 });
  }

  /** A call to an endpoint: an event for its owner, or why not. */
  async receive(call: WebhookCall): Promise<WebhookAnswer> {
    const row = await this.#answering(call.token);
    if (row === undefined) return { status: 404, why: 'not found' };
    if (!this.#gate.take(row.id, row.perMinute ?? WEBHOOK_DEFAULT_RATE)) {
      await this.#count(row, false);
      return { status: 429, why: 'too many calls: try again in a minute' };
    }
    const done: EmitDone = await this.#deps.service().emit({ system: HUB_EVENTS_SYSTEM, actor: row.owner }, {
      name: 'webhook.received',
      payload: { endpoint: row.id, name: row.name, owner: row.owner, method: call.method, contentType: call.contentType, body: call.body, headers: { ...call.headers } },
    });
    await this.#count(row, done.stored);
    if (done.stored && done.id !== undefined) return { status: 202, event: done.id };
    if (done.why === 'rate') return { status: 429, why: 'too many calls: try again in a minute' };
    if (done.why === 'size') return { status: 413, why: 'the body is too big' };
    if (done.why === 'off') return { status: 503, why: 'webhooks are turned off on this hub' };
    return { status: 503, why: `not stored (${done.why ?? 'unknown'})` };
  }
}
