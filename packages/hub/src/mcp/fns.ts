/**
 * The mcp module's hub fns: `hub/mint_mcp_token`, the short-lived session token a grantee system (a Claude system)
 * gives each session it starts, with the MCP's full address (the hub's public URL), so the system is never configured
 * with one. Only a run a grantee system's fn called may mint one (outside a run, a grantee asks `mcpConnect` on the
 * link, `grants.ts`); the admin fns over hub MCPs
 * (`hub/create_mcp`, …) are admin operations (`boot/admin-fns.ts`).
 */
import { MintMcpTokenArgs, SystemName } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import type { HubFns } from '../execution/executors.ts';
import type { McpEnv } from './env.ts';
import type { McpTokens } from './index.ts';

/** Register the mcp module's hub fns. Services are read when a fn runs. */
export function registerMcpFns(fns: HubFns, deps: { readonly tokens: () => Pick<McpTokens, 'mint'>; readonly settings: Pick<McpEnv, 'FNLOOM_HUB_MCP_TOKEN_TTL'> }): void {
  fns.register(hub.fns.mint_mcp_token, async (raw, ctx) => {
    // the contract declares the args from this schema (`ginAs`); parsing adds the brands
    const args = MintMcpTokenArgs.parse(raw);
    const from = ctx.request.run.system.from?.system;
    const system = from === undefined ? undefined : SystemName.safeParse(from);
    if (system?.success !== true) throw new Error('only a system\'s fn may mint an MCP token, for a session it starts');
    const minted = await deps.tokens().mint({
      mcp: args.mcp, label: args.label, ttl: args.ttl ?? deps.settings.FNLOOM_HUB_MCP_TOKEN_TTL, system: system.data, ...(args.person === undefined ? {} : { person: args.person }),
    });
    return { url: minted.url, token: minted.token, expiresAt: new Date(minted.expiresAt) };
  });
}
