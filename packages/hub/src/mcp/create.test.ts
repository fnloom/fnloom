/**
 * The mcp module as the hub builds it (`create.ts`): the tool runner, the endpoints and the grants reach the other
 * modules (and this module's own registry, scopes and tokens) when they run, never while building; the endpoints
 * list only enabled MCPs; and the work hooks mount the endpoints as work starts and unmount them before it stops.
 */
import { peers } from '@ayepi/core';
import { ActorId, MAIN_INSTANCE, McpSlug, SystemName, systemLinkSpec, type HubMcpInput } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { rig } from '../api/testing/rig.ts';
import { JwtSystemTokens } from '../link/tokens.ts';
import type { McpRunnerDeps } from './calls.ts';
import { mcpModule } from './create.ts';
import type { HubMcpEndpointsDeps } from './endpoints.ts';
import { HubMcpPrompts, HubMcpResources } from './sources.ts';
import { HubMcpTools } from './tools.ts';
import type { StoreMcpGrantsDeps } from './grants.ts';
import type * as RealCalls from './calls.ts';
import type * as RealEndpoints from './endpoints.ts';
import type * as RealGrants from './grants.ts';

/** The deps each part was built with, caught as the module builds them. */
const built = vi.hoisted(() => ({ runner: new Array<unknown>(), endpoints: new Array<unknown>(), grants: new Array<unknown>() }));

vi.mock('./calls.ts', async (original) => {
  const real = await original<typeof RealCalls>();
  return { ...real, McpRunner: class extends real.McpRunner { constructor(deps: McpRunnerDeps) { super(deps); built.runner.push(deps); } } };
});
vi.mock('./endpoints.ts', async (original) => {
  const real = await original<typeof RealEndpoints>();
  return { ...real, HubMcpEndpoints: class extends real.HubMcpEndpoints { constructor(deps: HubMcpEndpointsDeps) { super(deps); built.endpoints.push(deps); } } };
});
vi.mock('./grants.ts', async (original) => {
  const real = await original<typeof RealGrants>();
  return { ...real, StoreMcpGrants: class extends real.StoreMcpGrants { constructor(deps: StoreMcpGrantsDeps) { super(deps); built.grants.push(deps); } } };
});

/** The last deps a part was built with, read as its type. */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each list only ever holds that part's deps
const last = <T>(list: unknown[]): T => list.at(-1) as T;

async function world() {
  const r = await rig();
  const module = mcpModule({ hub: r.hub, peers: peers(systemLinkSpec), hubActor: ActorId.parse('act_hub'), systemTokens: new JwtSystemTokens({ secret: 'x'.repeat(32), ttl: 60_000 }) });
  return { r, module };
}

describe('the mcp module’s wiring', () => {
  it('hands the tool runner the execution module’s runs and limits, read when a call runs', async () => {
    const { r } = await world();
    const deps = last<McpRunnerDeps>(built.runner);
    expect(deps.runs()).toBe(r.hub.execution.runs);
    expect(deps.limits()).toBe(r.hub.execution.limits);
    expect(deps.clock()).toBe(r.hub.clock());
  });

  it('gives the endpoints the module’s own registry and tokens, and lists only the enabled MCPs', async () => {
    const { r, module } = await world();
    const deps = last<HubMcpEndpointsDeps>(built.endpoints);
    expect(deps.registry()).toBe(module.services.registry);
    expect(deps.tokens()).toBe(module.services.tokens);
    const owner = ActorId.parse('act_owner');
    await r.store.table('actors').insert({ id: owner, kind: 'user', name: 'Owner', about: '', email: 'owner@example.com', role: 'admin', createdAt: 1, disabled: false });
    const input = (slug: string, enabled: boolean): HubMcpInput => ({
      slug: McpSlug.parse(slug), name: slug, instructions: '', toolMode: 'each', user: owner, grantees: [], origins: [], enabled, rules: { include: {}, exclude: {} },
    });
    const on = await module.services.registry.create(input('on', true), owner);
    await module.services.registry.create(input('off', false), owner);
    const listed = await deps.list();
    expect(listed.map((mcp) => mcp.id)).toEqual([on.mcp.id]);
    // the admin page lists them all by name
    expect((await module.services.registry.list()).map((mcp) => mcp.slug)).toEqual(['off', 'on']);
    // each mounted MCP gets its own tools, resources and prompts
    const [record] = listed;
    if (record === undefined) throw new Error('no MCP listed');
    const parts = deps.parts(record);
    expect(parts.tools).toBeInstanceOf(HubMcpTools);
    expect(parts.resources).toBeInstanceOf(HubMcpResources);
    expect(parts.prompts).toBeInstanceOf(HubMcpPrompts);
  });

  it('gives the grants the store and the module’s registry, scopes and tokens', async () => {
    const { r, module } = await world();
    const deps = last<StoreMcpGrantsDeps>(built.grants);
    expect(deps.store()).toBe(r.hub.store);
    expect(deps.registry()).toBe(module.services.registry);
    expect(deps.scopes()).toBe(module.services.scopes);
    expect(deps.tokens()).toBe(module.services.tokens);
  });

  it('mounts the endpoints as work starts and unmounts them before it stops, once', async () => {
    const { module } = await world();
    const unmount = vi.fn();
    const start = vi.spyOn(module.services.endpoints, 'start').mockResolvedValue(unmount);
    // stopping before starting unmounts nothing
    await module.hooks?.work?.pre?.();
    await module.hooks?.work?.up?.();
    expect(start).toHaveBeenCalledOnce();
    await module.hooks?.work?.pre?.();
    await module.hooks?.work?.pre?.();
    expect(unmount).toHaveBeenCalledOnce();
  });
});

/** A link plugin's handlers by endpoint, as the hub's link server mounts them (the plugin's own implementation). */
function handlersOf(linkPlugin: unknown): Record<string, (payload: unknown) => Promise<unknown>> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin's runtime, as `@ayepi/plugin`'s host reads it
  const runtime = linkPlugin as { __implement(ctx: unknown): { __bag: { handlers: Map<string, (payload: unknown) => Promise<unknown>> } } };
  return Object.fromEntries(runtime.__implement({}).__bag.handlers);
}

describe('the mcp module on the system link', () => {
  it('answers a grantee system’s MCPs and connections through the module’s grants, for the asking system', async () => {
    const { module } = await world();
    const handlers = handlersOf(module.linkPlugins?.[0]);
    const granted = vi.spyOn(module.services.grants, 'granted').mockResolvedValue([]);
    const connect = vi.spyOn(module.services.grants, 'connect').mockRejectedValue(new Error('not granted'));
    const link = { system: SystemName.parse('claude'), instance: MAIN_INSTANCE, boot: 'b1' };
    await expect(handlers['hubMcps']?.({ data: {}, link })).resolves.toEqual([]);
    expect(granted).toHaveBeenCalledWith('claude');
    await expect(handlers['mcpConnect']?.({ data: { mcp: 'mcp_1' }, link })).rejects.toThrow('not granted');
    expect(connect).toHaveBeenCalledWith('claude', { mcp: 'mcp_1' });
  });
});
