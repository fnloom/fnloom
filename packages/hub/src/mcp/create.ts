/**
 * The mcp module's factory: the registry over the hub store, scopes over the catalog and the resource router, session
 * tokens, what grantee systems ask over the link, and the endpoints that serve each enabled MCP at `/mcp/<slug>` (mounted as the hub starts its work, and
 * kept current as MCPs and the catalog change). Other modules are read when a method runs, never while building.
 */
import { limiter } from '@ayepi/rate';
import { PeopleRules } from '../access/people.ts';
import type { ModuleFactory } from '../boot/index.ts';
import { HUB_INFO } from '../boot/info.ts';
import { hubNameOf } from '@fnloom/core';
import { McpRunner } from './calls.ts';
import { mcpGrantsPlugin, StoreMcpGrants } from './grants.ts';
import { HubMcpEndpoints } from './endpoints.ts';
import { StoreMcpRegistry } from './registry.ts';
import { CatalogMcpScopes } from './scopes.ts';
import { HubMcpPrompts, HubMcpResources } from './sources.ts';
import { JwtMcpTokens } from './tokens.ts';
import { allRows } from '../store/rows.ts';
import { HubMcpTools } from './tools.ts';

/** Builds the mcp module. */
export const mcpModule: ModuleFactory<'mcp'> = ({ hub }) => {
  const settings = hub.settings.mcpEnv;
  const clock = (): number => hub.clock();
  const people = new PeopleRules({ store: hub.store, capabilities: hub.capabilities });
  const registry: StoreMcpRegistry = new StoreMcpRegistry({
    store: hub.store, bus: hub.bus, clock, log: hub.log, publicUrl: hub.settings.packagingEnv.FNLOOM_PUBLIC_URL ?? hub.settings.hubEnv.FNLOOM_URL,
    // the endpoints are made below; this is only called once the hub is serving
    sessions: (mcp): number => endpoints.sessionCount(mcp),
    people,
  });
  const scopes = new CatalogMcpScopes({ catalog: () => hub.catalog, resources: () => hub.link.resources, registry: () => registry, bus: hub.bus });
  const tokens = new JwtMcpTokens({ keys: () => hub.store.ports.work.store, registry: () => registry, clock, log: hub.log, maxTtl: settings.FNLOOM_HUB_MCP_TOKEN_TTL });
  const runner = new McpRunner({
    store: hub.store, runs: () => hub.execution.runs, limits: () => hub.execution.limits, clock, log: hub.log, settings, bus: hub.bus, people,
    rate: limiter({ limit: settings.FNLOOM_HUB_MCP_RATE, window: 60_000, algorithm: 'sliding-window', prefix: 'mcp:', store: hub.store.ports.rate }),
  });
  const sources = { scopes: () => scopes, catalog: () => hub.catalog, resources: () => hub.link.resources, content: () => hub.api.content };
  const endpoints: HubMcpEndpoints = new HubMcpEndpoints({
    registry: () => registry, tokens: () => tokens, bus: hub.bus, clock, log: hub.log, maxBody: settings.FNLOOM_HUB_MCP_MAX_BODY, idleTimeout: settings.FNLOOM_HUB_MCP_IDLE_TIMEOUT,
    // MCP clients show the env's name (an admin's later rename shows on the next start)
    serverInfo: { name: hubNameOf(undefined, hub.settings.hubEnv.FNLOOM_NAME).name, version: HUB_INFO.version },
    list: async () => allRows(hub.store.table('mcps'), { where: { enabled: true } }),
    parts: (mcp) => ({
      tools: new HubMcpTools(mcp, { registry: () => registry, scopes: () => scopes, catalog: () => hub.catalog, runner, log: hub.log, access: () => hub.access }),
      resources: new HubMcpResources(mcp.id, sources),
      prompts: new HubMcpPrompts(mcp.id, sources),
    }),
  });
  const grants = new StoreMcpGrants({ store: () => hub.store, registry: () => registry, scopes: () => scopes, tokens: () => tokens, settings });
  let stop: (() => void) | undefined;
  return {
    services: { registry, scopes, endpoints, tokens, grants },
    // a grantee system's MCPs and session tokens, asked from outside a run (`grants.ts`)
    linkPlugins: [mcpGrantsPlugin(() => grants)],
    hooks: { work: { up: async () => { stop = await endpoints.start(); }, pre: () => { stop?.(); stop = undefined; return Promise.resolve(); } } },
  };
};
