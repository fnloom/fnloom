/**
 * Hub MCP records in the hub store (`McpRegistry`, table `mcps`). Making an MCP also makes its `mcp` actor (what its
 * runs are attributed to, so policies can target it) and its endpoint secret: `hmcp_` and 32 random bytes, shown once
 * and kept only as its sha-256 digest. Rotating gives a new secret and ends the MCP's open sessions. Every change is
 * announced (`mcp.changed`) so its endpoint is rebuilt.
 */
import { randomBytes } from 'node:crypto';
import type { PeopleRules } from '../access/people.ts';
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  DAY_MS, mintId, type ActorId, type HubMcp, type HubMcpId, type HubMcpInput, type HubMcpView, type McpActor, type McpSecretId, type McpSessionSecret, type McpSessionSecretView, type McpSlug,
  type Timestamp,
} from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import { MCP_PATH } from '../api/http.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { sha256Hex } from '../link/keys.ts';
import type { McpRegistry } from './index.ts';

/** The prefix every endpoint secret starts with, so a leaked one is easy to find. */
export const SECRET_PREFIX = 'hmcp_';
/** A new endpoint secret. */
export function newSecret(): string {
  return `${SECRET_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/** The sha-256 digest of a secret, hex: what the record keeps and a bearer is looked up by. */
export function secretDigest(secret: string): string {
  return sha256Hex(secret);
}

/** How often a session secret's last use is written: once a minute at most, so a busy session doesn't write every call. */
const LAST_USED_STEP = 60_000;

/** The first moment of a time's UTC day. */
function dayStart(at: Timestamp): Timestamp {
  return at - (at % DAY_MS);
}

/** What the registry uses. */
export interface StoreMcpRegistryDeps {
  readonly store: HubStore;
  readonly bus: EventBus;
  readonly clock: () => number;
  readonly log: Logger;
  /** The hub's public URL, which every MCP's URL starts with, so a client elsewhere can connect with it as shown. */
  readonly publicUrl: string;
  /** How many sessions an MCP has open now (the endpoints know). */
  readonly sessions: (mcp: HubMcpId) => number;
  /** One person or several (`access/people.ts`): an MCP's person must be one the hub lets in. Absent (a test), no such rule. */
  readonly people?: Pick<PeopleRules, 'onlyOwn'>;
}

/** Hub MCPs on the hub store. */
export class StoreMcpRegistry implements McpRegistry {
  readonly #deps: StoreMcpRegistryDeps;

  constructor(deps: StoreMcpRegistryDeps) {
    this.#deps = deps;
  }

  async list(): Promise<HubMcpView[]> {
    const records = await allRows(this.#deps.store.table('mcps'), { order: [['name', 'asc']] });
    return Promise.all(records.map((record) => this.#view(record)));
  }

  async get(mcp: HubMcpId): Promise<HubMcpView | undefined> {
    const record = await this.record(mcp);
    return record === undefined ? undefined : this.#view(record);
  }

  record(mcp: HubMcpId): Promise<HubMcp | undefined> {
    return this.#deps.store.table('mcps').get(mcp);
  }

  urlOf(mcp: Pick<HubMcp, 'slug'>): string {
    return `${this.#deps.publicUrl.replace(/\/$/, '')}${MCP_PATH}/${mcp.slug}`;
  }

  async bySlug(slug: McpSlug): Promise<HubMcp | undefined> {
    return (await this.#deps.store.table('mcps').find({ where: { slug }, limit: 1 })).items[0];
  }

  async create(input: HubMcpInput, by: ActorId): Promise<{ mcp: HubMcpView; secret: string }> {
    const { store, clock } = this.#deps;
    await this.#checkSlug(input.slug, undefined);
    await this.#checkUser(input.user);
    const id = mintId('mcp');
    const now = clock();
    const actor: McpActor = { id: mintId('actor'), kind: 'mcp', mcp: id, name: input.name, about: `Hub MCP /mcp/${input.slug}`, createdAt: now, disabled: false };
    const secret = newSecret();
    const record: HubMcp = { ...input, id, actor: actor.id, secretDigest: secretDigest(secret), createdBy: by, createdAt: now, updatedAt: now };
    await store.tx(async (tx) => {
      await tx.table('actors').insert(actor);
      await tx.table('mcps').insert(record);
    });
    this.#deps.log.info('mcp.created', { mcp: id, slug: input.slug, by });
    this.#deps.bus.publish('mcp.changed', { mcp: id, removed: false });
    return { mcp: await this.#view(record), secret };
  }

  async update(mcp: HubMcpId, change: Partial<HubMcpInput>, by: ActorId): Promise<HubMcpView> {
    const record = await this.#found(mcp);
    if (change.slug !== undefined && change.slug !== record.slug) await this.#checkSlug(change.slug, mcp);
    if (change.user !== undefined) await this.#checkUser(change.user);
    const updated = await this.#deps.store.tx(async (tx) => {
      const row = await tx.table('mcps').update(mcp, { ...change, updatedAt: Math.max(this.#deps.clock(), record.updatedAt + 1) });
      if (change.name !== undefined) await tx.table('actors').update(record.actor, { name: change.name });
      return row;
    });
    this.#deps.log.info('mcp.updated', { mcp, by, fields: Object.keys(change).join(',') });
    this.#deps.bus.publish('mcp.changed', { mcp, removed: false });
    return this.#view(updated);
  }

  async rotate(mcp: HubMcpId, by: ActorId): Promise<{ secret: string }> {
    const record = await this.#found(mcp);
    const secret = newSecret();
    await this.#deps.store.table('mcps').update(mcp, { secretDigest: secretDigest(secret), updatedAt: Math.max(this.#deps.clock(), record.updatedAt + 1) });
    this.#deps.log.info('mcp.secret.rotated', { mcp, by });
    this.#deps.bus.publish('mcp.changed', { mcp, removed: false });
    return { secret };
  }

  async remove(mcp: HubMcpId, by: ActorId): Promise<boolean> {
    const record = await this.record(mcp);
    if (record === undefined) return false;
    const secrets = await allRows(this.#deps.store.table('mcpSecrets'), { where: { mcp } });
    await this.#deps.store.tx(async (tx) => {
      await tx.table('mcps').remove(mcp);
      for (const secret of secrets) await tx.table('mcpSecrets').remove(secret.id);
      // the actor stays (runs are attributed to it), switched off
      await tx.table('actors').update(record.actor, { disabled: true });
    });
    this.#deps.log.info('mcp.removed', { mcp, by });
    this.#deps.bus.publish('mcp.changed', { mcp, removed: true });
    return true;
  }

  async sessionSecrets(mcp: HubMcpId): Promise<McpSessionSecretView[]> {
    const rows = await allRows(this.#deps.store.table('mcpSecrets'), { where: { mcp } });
    return rows.sort((a, b) => b.createdAt - a.createdAt).map(secretView);
  }

  async addSessionSecret(mcp: HubMcpId, label: string, by: ActorId): Promise<{ item: McpSessionSecretView; secret: string }> {
    await this.#found(mcp);
    const secret = newSecret();
    const row: McpSessionSecret = { id: mintId('mcpSecret'), mcp, label: label.trim(), digest: secretDigest(secret), createdBy: by, createdAt: this.#deps.clock() };
    await this.#deps.store.table('mcpSecrets').insert(row);
    this.#deps.log.info('mcp.session-secret.created', { mcp, secret: row.id, label: row.label, by });
    return { item: secretView(row), secret };
  }

  async revokeSessionSecret(mcp: HubMcpId, secret: McpSecretId, by: ActorId): Promise<boolean> {
    const row = await this.#deps.store.table('mcpSecrets').get(secret);
    if (row?.mcp !== mcp) return false;
    await this.#deps.store.table('mcpSecrets').remove(secret);
    this.#deps.log.info('mcp.session-secret.revoked', { mcp, secret, label: row.label, by });
    return true;
  }

  async sessionSecretByDigest(mcp: HubMcpId, digest: string): Promise<McpSessionSecret | undefined> {
    const row = (await this.#deps.store.table('mcpSecrets').find({ where: { digest }, limit: 1 })).items[0];
    if (row?.mcp !== mcp) return undefined;
    const now = this.#deps.clock();
    if (row.lastUsedAt === undefined || now - row.lastUsedAt >= LAST_USED_STEP) {
      // its last use is a hint for the admin page: a write that fails never refuses the call
      await this.#deps.store.table('mcpSecrets').update(row.id, { lastUsedAt: now }).catch(() => undefined);
    }
    return row;
  }

  async #found(mcp: HubMcpId): Promise<HubMcp> {
    const record = await this.record(mcp);
    if (record === undefined) throw reject(404, 'MCP_NOT_FOUND', `no hub MCP ${mcp}`);
    return record;
  }

  /** A route is one MCP's. */
  async #checkSlug(slug: McpSlug, self: HubMcpId | undefined): Promise<void> {
    const taken = await this.bySlug(slug);
    if (taken !== undefined && taken.id !== self) throw reject(409, 'MCP_SLUG_TAKEN', `/mcp/${slug} is already another MCP's route`);
  }

  /** An MCP's runs are for a real, active person. */
  async #checkUser(user: ActorId): Promise<void> {
    const actor = await this.#deps.store.table('actors').get(user);
    if (actor?.kind !== 'user' || actor.disabled) throw reject(422, 'MCP_USER_INVALID', `${user} is not an active person`);
    // on a hub for one person, the MCP's calls run as its owner, never as another person it keeps
    await this.#deps.people?.onlyOwn([user]);
  }

  async #view(record: HubMcp): Promise<HubMcpView> {
    const { secretDigest: _digest, ...shown } = record;
    const callsToday = await this.#deps.store.table('runs').count({ caller: record.actor, createdAt: { gte: dayStart(this.#deps.clock()) } });
    return { ...shown, url: this.urlOf(record), sessions: this.#deps.sessions(record.id), callsToday };
  }
}

/** A session secret as the admin page lists it. */
function secretView(row: McpSessionSecret): McpSessionSecretView {
  const { digest: _digest, ...shown } = row;
  return shown;
}
