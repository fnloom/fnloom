/**
 * Moving the claude system's config from a pasted hub MCP to a picked one. Before, an admin pasted the hub MCP's
 * address, its secret (sealed as a config secret) and the person it was made for into `hubMcp`; now the config keeps
 * only the MCP's id (`hubMcp.mcp`), and the claude system asks the hub for the address and a session token for each
 * session it starts.
 *
 * For each `claude` instance whose config still holds a pasted address, once (a data step, before systems connect):
 *
 * - the route in the address (`/mcp/<slug>`) names a hub MCP: the config keeps that MCP's id; when the MCP doesn't let
 *   the Claude system give its sessions its tools yet, the admins are told how to turn that on;
 * - it names none: the hub MCP is taken off the config and the admins are told to pick one;
 * - either way the pasted secret is removed from the hub's secrets, never kept.
 *
 * A config with no pasted address is already moved, so running it again changes nothing.
 */
import type { Logger } from '@ayepi/log';
import { isJsonObject, McpSlug, SealedConfigSecret, SystemName, type HubMcp, type InstanceRecord, type JsonObject } from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import type { ConfigVault } from './config-secrets.ts';

/**
 * What the migration knows of the claude system. The hub never imports a system, so its name is written here; the
 * claude system's own (`systems/claude/shared/session.ts`) must keep it.
 */
const CLAUDE = SystemName.parse('claude');

/** What the migration uses. */
export interface ClaudeMcpMigrationDeps {
  readonly store: HubStore;
  /** The hub's secrets, where the pasted secret is removed from. */
  readonly vault: () => Pick<ConfigVault, 'remove'>;
  /** Where the admins are told (`system.notice`). */
  readonly bus: Pick<EventBus, 'publish'>;
  readonly log: Logger;
  readonly clock: () => number;
}

/** The route a pasted hub MCP address names (`https://hub.example/mcp/claude` → `claude`), if it names one. */
export function slugOfAddress(address: string): McpSlug | undefined {
  let path: string;
  try { path = new URL(address).pathname; } catch { return undefined; }
  const match = /\/mcp\/([^/]+)\/?$/u.exec(path);
  const parsed = McpSlug.safeParse(match?.[1]);
  return parsed.success ? parsed.data : undefined;
}

/** The instance's label in a notice: `claude` for the main one, `claude on laptop` for another. */
function instanceWords(row: InstanceRecord): string {
  return row.instance === 'main' ? 'The Claude system' : `The Claude system on ${row.instance}`;
}

/** Move every claude instance's pasted hub MCP to a picked one; answers how many configs changed. */
export async function migrateClaudeHubMcp(deps: ClaudeMcpMigrationDeps): Promise<number> {
  const { store, log } = deps;
  const rows = await allRows(store.table('instances'), { where: { system: CLAUDE } });
  const mcps = rows.length === 0 ? [] : await allRows(store.table('mcps'));
  let moved = 0;
  for (const row of rows) {
    const config = row.config;
    const value = config?.value;
    if (config === undefined || !isJsonObject(value)) continue;
    const pasted = value['hubMcp'];
    if (!isJsonObject(pasted) || typeof pasted['url'] !== 'string') continue;
    const address = pasted['url'];
    const slug = slugOfAddress(address);
    const mcp: HubMcp | undefined = slug === undefined ? undefined : mcps.find((one) => one.slug === slug);
    const { hubMcp: _pasted, ...rest } = value;
    const next: JsonObject = mcp === undefined ? rest : { ...rest, hubMcp: { mcp: mcp.id } };
    await store.table('instances').put({ ...row, config: { ...config, value: next, version: config.version + 1, setAt: deps.clock() } });
    // the pasted secret is never kept: the claude system asks the hub for a session token instead
    const sealed = SealedConfigSecret.safeParse(pasted['secret']);
    if (sealed.success) await deps.vault().remove(sealed.data.$secret);
    moved += 1;
    log.info('link.claude_hub_mcp.moved', { instance: row.instance, mcp: mcp?.id ?? null, slug: slug ?? null });
    if (mcp === undefined) {
      deps.bus.publish('system.notice', {
        system: CLAUDE,
        title: 'Pick the hub MCP for Claude sessions again',
        body: `${instanceWords(row)} was set up with a hub MCP address and secret pasted in (${address}). No hub MCP has that address now, so it was taken off and the secret removed. Until you pick one on the Claude system’s config page, its sessions have only Claude Code’s own tools.`,
      });
    } else if (!mcp.grantees.includes(CLAUDE)) {
      deps.bus.publish('system.notice', {
        system: CLAUDE,
        title: `Let the Claude system use ${mcp.name}`,
        body: `${instanceWords(row)} now gives its sessions the hub MCP ${mcp.name} without a pasted secret (it was removed). Turn on “Let the Claude system give its sessions these tools” in Admin › Hub MCP › ${mcp.name}, or sessions won’t get its tools.`,
      });
    }
  }
  return moved;
}
