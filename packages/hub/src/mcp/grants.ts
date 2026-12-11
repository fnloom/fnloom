/**
 * What a grantee system asks of the hub MCPs over the link (`McpGrants`, the `hubMcps` and `mcpConnect` endpoints):
 * the enabled MCPs that name it among their grantees, each with its address, the person its calls run as and what it
 * exposes in a few words (a Claude system's config page offers them), and a short-lived session token with the MCP's
 * address for a session it starts or keeps running. That is `hub/mint_mcp_token` for a system outside a run (it
 * renews a long session's token on its own timer), answered with why not rather than thrown, so the system can say it.
 */
import { reject as refuse, spec } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import {
  hubLinkSpec, messageOf, type GrantedHubMcp, type HubMcp, type McpConnectAnswer, type McpConnectRefusal, type MintMcpTokenArgs, type QualifiedName, type SystemName,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import type { McpEnv } from './env.ts';
import type { McpGrants, McpRegistry, McpScopes, McpTokens } from './index.ts';

const endpoints = hubLinkSpec.endpoints;

/** The slice of the hub link this module answers. */
export const MCP_GRANTS_SPEC = spec({ endpoints: { hubMcps: endpoints.hubMcps, mcpConnect: endpoints.mcpConnect } });

/** What the grants use, each looked up when a call arrives. */
export interface StoreMcpGrantsDeps {
  readonly store: () => HubStore;
  readonly registry: () => Pick<McpRegistry, 'urlOf'>;
  readonly scopes: () => Pick<McpScopes, 'scope'>;
  readonly tokens: () => Pick<McpTokens, 'mint'>;
  readonly settings: Pick<McpEnv, 'FNLOOM_HUB_MCP_TOKEN_TTL'>;
}

/** Up to three names in words: `fs`, `fs and notes`, `fs, notes and mail`, `fs, notes and 4 more`. */
export function namesInWords(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
  return `${names.slice(0, 2).join(', ')} and ${String(names.length - 2)} more`;
}

/** What an MCP exposes now, in a few words: its fns by system, its context items, and the resource prefixes it opens. */
export function exposesInWords(scope: { readonly fns: ReadonlySet<QualifiedName>; readonly context: ReadonlySet<QualifiedName> }, record: Pick<HubMcp, 'rules'>): string {
  const systems = [...new Set([...scope.fns].map((fn) => fn.split('/')[0] ?? fn))].sort();
  const parts: string[] = [];
  if (scope.fns.size > 0) parts.push(`${String(scope.fns.size)} ${scope.fns.size === 1 ? 'fn' : 'fns'} from ${namesInWords(systems)}`);
  if (scope.context.size > 0) parts.push(`${String(scope.context.size)} context ${scope.context.size === 1 ? 'item' : 'items'}`);
  const resources = record.rules.include.resources?.length ?? 0;
  if (resources > 0) parts.push(`${String(resources)} resource ${resources === 1 ? 'prefix' : 'prefixes'}`);
  return parts.length === 0 ? 'Nothing yet: its rules expose no fns.' : parts.join(', ');
}

/** The refusal a mint failed with, in the grantee's terms. */
function refusalOf(error: unknown): { reason: McpConnectRefusal; problem: string } | undefined {
  const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  switch (code) {
    case 'MCP_NOT_FOUND': return { reason: 'missing', problem: 'That hub MCP is gone or turned off.' };
    case 'NOT_A_GRANTEE': return { reason: 'not-granted', problem: 'That hub MCP doesn’t let this system give its sessions its tools: an admin turns that on in Admin › Hub MCP.' };
    case 'NOT_THE_MCP_PERSON': return { reason: 'other-person', problem: 'That hub MCP runs as another person, so this session doesn’t get its tools.' };
    default: return undefined;
  }
}

/** The grants over the hub store. */
export class StoreMcpGrants implements McpGrants {
  readonly #deps: StoreMcpGrantsDeps;

  constructor(deps: StoreMcpGrantsDeps) {
    this.#deps = deps;
  }

  async granted(system: SystemName): Promise<GrantedHubMcp[]> {
    const store = this.#deps.store();
    const records = (await allRows(store.table('mcps'), { where: { enabled: true }, order: [['name', 'asc']] })).filter((record) => record.grantees.includes(system));
    return Promise.all(records.map(async (record): Promise<GrantedHubMcp> => {
      const person = await store.table('actors').get(record.user);
      const scope = await this.#deps.scopes().scope(record.id);
      return {
        id: record.id, name: record.name, slug: record.slug, url: this.#deps.registry().urlOf(record),
        runsAs: { id: record.user, name: person?.name ?? 'a person no longer here' }, exposes: exposesInWords(scope, record),
      };
    }));
  }

  async connect(system: SystemName, args: MintMcpTokenArgs): Promise<McpConnectAnswer> {
    try {
      const minted = await this.#deps.tokens().mint({
        mcp: args.mcp, label: args.label, ttl: args.ttl ?? this.#deps.settings.FNLOOM_HUB_MCP_TOKEN_TTL, system, ...(args.person === undefined ? {} : { person: args.person }),
      });
      return { ok: true, ...minted };
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal === undefined) throw refuse(500, 'MCP_CONNECT_FAILED', messageOf(error));
      return { ok: false, ...refusal };
    }
  }
}

/** The grants as a link plugin: the asking system is the link's. */
export function mcpGrantsPlugin(grants: () => McpGrants) {
  return plugin({ name: 'mcp.grants', spec: MCP_GRANTS_SPEC }).handlers(() => ({
    hubMcps: ({ link }) => grants().granted(link.system),
    mcpConnect: ({ data, link }) => grants().connect(link.system, data),
  }));
}
