/**
 * Refreshing a person's OAuth sign-in on their link, over the SDK's link runtime and the test kit's fake hub: a small
 * MCP server served over Streamable HTTP (`mcpHttp`) behind a bearer check, reached by the real dialer and signed
 * `fetch`, and a scripted authorization server whose refresh tokens rotate (each works once). Two tool calls refused
 * together spend the refresh token once: one token request, one connection update to the hub with the new
 * credentials, and both calls answered; a call refused after the refresh just uses the new token.
 */
import { McpToolSet, bearerToken, mcpHttp, mcpSourceServer, textResult, type McpAuthorizer, type McpHttpHandler } from '@ayepi/mcp';
import { Json, mintId, type OutcomeWire, type RunConnection } from '@fnloom/core';
import { testHub, TEST_USER, type TestSystem } from '@fnloom/sdk/testing';
import type { RunningSystem, SystemPatch } from '@fnloom/sdk/server';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MCP_TOOL_KIND, McpToolSpec } from '../shared/servers.ts';
import { mcp, type McpContract } from '../shared/index.ts';
import { NodeDialers } from './dial.ts';
import { mcpEnv } from './env.ts';
import { createMcpImpl, type McpServer as McpSystem } from './impl.ts';

const SERVER = 'http://fixture.test/mcp';
const ISSUER = 'https://auth.example';
const SETTINGS = { ...mcpEnv.parse(), MCP_RECONNECT_MIN: 20, MCP_RECONNECT_MAX: 40, MCP_MIRROR_SETTLE: 5, MCP_PING_EVERY: 0 };
const CONFIG = { label: 'Fixture', transport: { type: 'http', url: SERVER }, auth: { kind: 'oauth', per: 'person' } };

/** The tool every call runs: it says who called, so a test sees the token the server took. */
const ECHO = McpToolSpec.parse({
  tool: 'echo-text', description: 'Say something back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  args: { name: 'obj', props: { text: { type: { name: 'text' } } } },
});

/**
 * The MCP server behind a bearer check (`valid` says which access tokens it takes now, all Ada's) and the authorization
 * server: a refresh token works once and comes back rotated. `fetch` is the dialer's, `oauth` the sign-in's.
 */
function servers() {
  const valid = new Set(['access-1']);
  const refreshes: string[] = [];
  let rotation = 1;
  const tools = new McpToolSet().define({
    name: 'echo-text', description: 'Say something back.', args: z.object({ text: z.string() }),
    run: ({ text }, { caller }) => textResult(`${text} (as ${caller.auth?.subject ?? 'anyone'})`),
  });
  const auth: McpAuthorizer = {
    authorize: (request) => {
      const token = bearerToken(request);
      return Promise.resolve(token !== undefined && valid.has(token)
        ? { ok: true, auth: { subject: 'ada', scopes: [] } }
        : { ok: false, status: 401, message: 'The token expired.', challenge: 'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource/mcp"' });
    },
  };
  const http: McpHttpHandler = mcpHttp(mcpSourceServer({ tools }, { serverInfo: { name: 'fixture', version: '1.0.0' } }), { authorize: auth });
  const fetcher: typeof fetch = (input, init) => http.fetch(new Request(input, init));
  const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
  const oauth: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === SERVER) { return Promise.resolve(json({ error: 'unauthorized' }, 401, { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource/mcp"' })); }
    if (url === 'https://mcp.example/.well-known/oauth-protected-resource/mcp') { return Promise.resolve(json({ resource: SERVER, authorization_servers: [ISSUER] })); }
    if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
      return Promise.resolve(json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token` }));
    }
    if (url === `${ISSUER}/token`) {
      const body = typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : '';
      const spent = new URLSearchParams(body).get('refresh_token') ?? '';
      refreshes.push(spent);
      // rotation: only the newest refresh token works, once
      if (spent !== `refresh-${String(rotation)}`) { return Promise.resolve(json({ error: 'invalid_grant' }, 400)); }
      rotation += 1;
      const access = `access-${String(rotation)}`;
      valid.add(access);
      return Promise.resolve(json({ access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: `refresh-${String(rotation)}` }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  return { valid, refreshes, fetcher, oauth, close: () => { http.close(); } };
}

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

describe('a person\'s OAuth sign-in on their link', () => {
  let kit: TestSystem<'mcp', McpContract['defs']> | undefined;
  let system: McpSystem | undefined;
  let close: (() => void) | undefined;

  afterEach(async () => {
    await kit?.stop();
    await system?.close();
    close?.();
    kit = undefined;
    system = undefined;
  });

  async function start(world: ReturnType<typeof servers>): Promise<TestSystem<'mcp', McpContract['defs']>> {
    close = world.close;
    let resolveRunning: (running: RunningSystem<'mcp'>) => void = () => undefined;
    const running = new Promise<RunningSystem<'mcp'>>((resolve) => { resolveRunning = resolve; });
    system = createMcpImpl({
      settings: SETTINGS, dialers: new NodeDialers(world.fetcher), version: '0.1.0', now: () => Date.now(), fetch: world.oauth,
      patch: async (change: SystemPatch) => (await running).patch(change),
    });
    kit = await testHub(mcp, system.impl, { config: CONFIG });
    resolveRunning(kit.running);
    return kit;
  }

  const echo = (test: TestSystem<'mcp', McpContract['defs']>, text: string, connection: RunConnection) =>
    test.hub.run('mcp/main_echo_text', { text }, { kind: MCP_TOOL_KIND, payload: Json.parse(ECHO), connection });

  it('refreshes once for calls refused together, hands the hub the new credentials once, and answers both', async () => {
    const world = servers();
    const test = await start(world);
    const connection: RunConnection = {
      id: mintId('connection'), owner: TEST_USER.id, settings: {},
      credentials: { accessToken: 'access-1', tokenType: 'Bearer', clientId: 'client-1', refreshToken: 'refresh-1' },
    };
    expect(done(await echo(test, 'first', connection))).toEqual({ text: 'first (as ada)' });

    // the access token expires: both calls are refused with it at once
    world.valid.delete('access-1');
    const [a, b] = await Promise.all([echo(test, 'a', connection), echo(test, 'b', connection)]);
    expect(done(a)).toEqual({ text: 'a (as ada)' });
    expect(done(b)).toEqual({ text: 'b (as ada)' });
    // the rotating refresh token was spent once, and the hub heard of the new credentials once
    expect(world.refreshes).toEqual(['refresh-1']);
    const updates = test.hub.connectionUpdates.map((update) => update.update);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ credentials: { accessToken: 'access-2', refreshToken: 'refresh-2' } });

    // later calls on the link carry the new token, and refresh nothing
    expect(done(await echo(test, 'later', connection))).toEqual({ text: 'later (as ada)' });
    expect(world.refreshes).toEqual(['refresh-1']);
  });
});
