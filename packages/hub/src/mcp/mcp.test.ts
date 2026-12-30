/**
 * Hub MCPs end to end in one process: a real registry, scopes, tokens, runner and endpoints over a real store, a
 * catalog of test fns and a fake run service, reached by `@ayepi/mcp`'s own client over Streamable HTTP into the
 * router (no sockets). Session tokens for grantee systems (with the MCP's address, labelled, renewed by minting again)
 * and session secrets (issued, labelled on runs and events, revoked) are covered too.
 */
import { signJwt } from '@ayepi/auth/server';
import { McpClient, McpHttpClientTransport } from '@ayepi/mcp';
import {
  ActorId, ADMIN_TAG, HubMcpId, McpSlug, mintId, SystemName, type HubMcpInput, type OutcomeWire, type Run, type RunId, type RunSettled,
} from '@fnloom/core';
import { fn, g } from '@fnloom/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryEventBus } from '../bus/memory.ts';
import type { HubEvents } from '../bus.ts';
import { openScope } from '../access/index.ts';
import type { Catalog } from '../catalog/index.ts';
import type { RunInput } from '../execution/index.ts';
import { ALICE_INFO, OPEN_LIMITS, TestCatalog } from '../execution/testing.ts';
import { memoryLog, settle, testStore } from '../testing.ts';
import { limiter } from '@ayepi/rate';
import { McpRunner } from './calls.ts';
import { PeopleRules } from '../access/people.ts';
import { HubMcpEndpoints } from './endpoints.ts';
import { StoreMcpGrants, exposesInWords, namesInWords } from './grants.ts';
import { StoreMcpRegistry } from './registry.ts';
import { CatalogMcpScopes } from './scopes.ts';
import { HubMcpPrompts, HubMcpResources } from './sources.ts';
import { JwtMcpTokens, MCP_TOKEN_AUDIENCE } from './tokens.ts';
import { HubMcpTools } from './tools.ts';
import { McpSignIns, NO_MCP_SIGN_INS, type McpSignIn } from './sign-ins.ts';

const ALICE = ActorId.parse(ALICE_INFO.id);
const CLAUDE = SystemName.parse('claude');

/** How a fake run ends: an outcome at once, or held until the test (or a cancel) ends it. */
type Plan = OutcomeWire | 'hold';

/** A run service that records what it was asked and settles runs as the test plans. */
class FakeRuns {
  plan: (input: RunInput) => Plan = (input) => ({ status: 'done', result: { read: input.args } });
  readonly started: RunInput[] = [];
  readonly cancelled: RunId[] = [];
  readonly #rows = new Map<RunId, Run>();
  readonly #held = new Map<RunId, (settled: RunSettled) => void>();

  start(input: RunInput): Promise<{ run: RunId; settled: Promise<RunSettled> }> {
    this.started.push(input);
    const id = mintId('run');
    const base: Run = {
      id, fn: input.fn, fnVersion: 'v1', kind: 'native', system: SystemName.parse(input.fn.split('/')[0] ?? 'fs'), root: id, turn: input.turn, key: input.key,
      actor: input.actor, caller: input.caller, args: input.args, status: 'queued', allowed: { cancel: true, pause: false, background: false }, cost: 0, totalCost: 0,
      priority: input.priority, background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 0,
    };
    const plan = this.plan(input);
    if (plan === 'hold') {
      this.#rows.set(id, { ...base, status: 'awaiting-approval' });
      return Promise.resolve({ run: id, settled: new Promise<RunSettled>((resolve) => { this.#held.set(id, resolve); }) });
    }
    this.#rows.set(id, { ...base, status: plan.status === 'paused' ? 'paused' : plan.status, outcome: plan });
    return Promise.resolve({ run: id, settled: Promise.resolve({ status: 'done', result: null }) });
  }

  get(id: RunId): Promise<Run | undefined> {
    return Promise.resolve(this.#rows.get(id));
  }

  cancel(id: RunId): Promise<{ accepted: boolean }> {
    this.cancelled.push(id);
    const row = this.#rows.get(id);
    if (row !== undefined) this.#rows.set(id, { ...row, status: 'cancelled', outcome: { status: 'cancelled' } });
    this.#held.get(id)?.({ status: 'cancelled' });
    return Promise.resolve({ accepted: true });
  }
}

/** A catalog of test fns, with no types or context. */
function testCatalog(): TestCatalog & Pick<Catalog, 'entries' | 'typeClosure' | 'type'> {
  const catalog = new TestCatalog();
  catalog.add('fs', 'read', fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] }));
  catalog.add('fs', 'write', fn({ description: 'Write a file.', args: g.obj({ path: g.text(), text: g.text() }), returns: g.bool() }));
  catalog.add('fs', 'bash', fn({ description: 'Run a shell command.', args: g.obj({ command: g.text() }), returns: g.text() }));
  catalog.add('hub', 'create_mcp', fn({ description: 'Make an MCP.', args: g.obj({}), returns: g.obj({}), tags: [ADMIN_TAG] }));
  return Object.assign(catalog, {
    entries: () => Promise.resolve([]),
    typeClosure: (names: readonly string[]) => Promise.resolve({ order: [...names].flatMap((n) => (n.includes('/') ? [] : [])), missing: [] }),
    type: () => Promise.resolve(undefined),
  });
}

const stops: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

async function hub(settings: { ask?: number; total?: number; rate?: number; idle?: number; capabilities?: Set<string>; signIns?: McpSignIns } = {}) {
  const store = await testStore();
  const bus = new MemoryEventBus(() => undefined);
  const { log, records } = memoryLog();
  const clock = (): number => Date.now();
  await store.table('actors').insert({ id: ALICE, kind: 'user', name: 'Alice', about: '', email: ALICE_INFO.email, role: 'admin', createdAt: 0, disabled: false });
  const catalog = testCatalog();
  const runs = new FakeRuns();
  // the hub's people rules, over capabilities a test can change (absent: no such rule)
  const caps = settings.capabilities;
  const people = caps === undefined ? undefined : new PeopleRules({ store, capabilities: { has: (name) => caps.has(name) } });
  const registry: StoreMcpRegistry = new StoreMcpRegistry({ store, bus, clock, log, publicUrl: 'https://hub.example', sessions: (mcp): number => endpoints.sessionCount(mcp), ...(people === undefined ? {} : { people }) });
  const scopes = new CatalogMcpScopes({ catalog: () => catalog, resources: () => ({ roots: () => [], route: () => undefined }), registry: () => registry, bus });
  const tokens = new JwtMcpTokens({ keys: () => store.ports.work.store, registry: () => registry, clock, log, maxTtl: 3_600_000 });
  const runner = new McpRunner({
    store, runs: () => runs, limits: () => ({ resolve: () => Promise.resolve(OPEN_LIMITS) }), clock, log, bus,
    settings: { FNLOOM_HUB_MCP_ASK_TIMEOUT: settings.ask ?? 60_000, FNLOOM_HUB_MCP_RUN_TIMEOUT: settings.total ?? 120_000 },
    rate: limiter({ limit: settings.rate ?? 100, window: 60_000 }), ...(people === undefined ? {} : { people }),
  });
  const sources = { scopes: () => scopes, catalog: () => catalog, resources: () => ({ roots: () => [], read: () => Promise.reject(new Error('no resources here')) }), content: () => ({ read: () => Promise.resolve(new Uint8Array()) }) };
  const endpoints: HubMcpEndpoints = new HubMcpEndpoints({
    registry: () => registry, tokens: () => tokens, ...(settings.signIns === undefined ? {} : { signIns: () => settings.signIns ?? NO_MCP_SIGN_INS }), bus, clock, log, maxBody: 1_048_576, idleTimeout: settings.idle ?? 1_800_000, serverInfo: { name: 'harness', version: 'test' },
    list: async () => (await store.table('mcps').find({ limit: 50 })).items,
    parts: (mcp) => ({
      tools: new HubMcpTools(mcp, { registry: () => registry, scopes: () => scopes, catalog: () => catalog, runner, log, access: () => ({ scope: (actor) => Promise.resolve(openScope(actor)) }) }),
      resources: new HubMcpResources(mcp.id, sources),
      prompts: new HubMcpPrompts(mcp.id, sources),
    }),
  });
  stops.push(await endpoints.start());

  /** Make an MCP and wait for it to be mounted. */
  const create = async (input: Partial<HubMcpInput> = {}) => {
    const made = await registry.create({
      slug: McpSlug.parse('claude'), name: 'Claude', instructions: 'Use fs.', toolMode: 'each', user: ALICE, grantees: [CLAUDE], origins: [], enabled: true,
      rules: { include: { systems: [SystemName.parse('fs'), SystemName.parse('hub')] }, exclude: { fns: [{ fn: 'fs/bash' }] } }, ...input,
    }, ALICE);
    await endpoints.settled();
    return made;
  };

  /** A client of an MCP with a bearer token. */
  const connect = async (slug: string, bearer: string) => {
    const transport = new McpHttpClientTransport(`http://hub/mcp/${slug}`, {
      fetch: (input, init) => endpoints.handle(new Request(input, init)), headers: { authorization: `Bearer ${bearer}` },
    });
    const client = await McpClient.connect(transport, { clientInfo: { name: 'claude-code', version: '2.0' } });
    stops.push(() => client.close());
    return client;
  };

  const grants = new StoreMcpGrants({ store: () => store, registry: () => registry, scopes: () => scopes, tokens: () => tokens, settings: { FNLOOM_HUB_MCP_TOKEN_TTL: 3_600_000 } });
  return { store, bus, catalog, runs, registry, scopes, tokens, grants, endpoints, create, connect, records };
}

describe('hub MCPs', () => {
  it('list the exposed fns as tools, never admin-tagged or excluded ones', async () => {
    const h = await hub();
    const { secret } = await h.create();
    const client = await h.connect('claude', secret);
    expect(client.server.instructions).toBe('Use fs.');
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['fs__read', 'fs__write']);
    expect(tools[0]).toMatchObject({ title: 'fs/read', description: 'Read a file.', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } });
    expect(tools[1]?.annotations?.readOnlyHint).toBe(false);
  });

  it('run a call as a real run for the MCP’s person, attributed to its actor, and answer with the result', async () => {
    const h = await hub();
    const { mcp, secret } = await h.create();
    const client = await h.connect('claude', secret);
    const result = await client.callTool('fs__read', { path: 'README.md' });
    expect(result).toMatchObject({ structuredContent: { read: { path: 'README.md' } } });
    expect(result.isError).not.toBe(true);
    expect(h.runs.started).toMatchObject([{ fn: 'fs/read', args: { path: 'README.md' }, actor: ALICE, caller: mcp.actor, priority: 'interactive' }]);
    const turn = await h.store.table('turns').get(h.runs.started[0]?.turn ?? mintId('turn'));
    expect(turn).toMatchObject({ actor: ALICE, status: 'done' });
    expect(turn?.root).toBeDefined();
    const sessions = await h.endpoints.sessions(mcp.id);
    expect(sessions).toMatchObject([{ label: 'secret', client: { name: 'claude-code', version: '2.0' }, calls: 1 }]);
    expect((await h.registry.get(mcp.id))).toMatchObject({ url: 'https://hub.example/mcp/claude', sessions: 1 });
  });

  it('answer refused input and failures as errors the model reads', async () => {
    const h = await hub();
    const { secret } = await h.create();
    const client = await h.connect('claude', secret);
    h.runs.plan = () => ({ status: 'invalid-input', invalid: { source: 'schema', problems: [{ path: 'path', message: 'Expected string' }] } });
    const refused = await client.callTool('fs__read', { path: 3 });
    expect(refused).toMatchObject({ isError: true, content: [{ type: 'text', text: 'The input for fs__read was refused; fix it and call again:\n- path: Expected string' }] });
    h.runs.plan = () => ({ status: 'failed', error: { class: 'fatal', message: 'disk on fire' } });
    expect(await client.callTool('fs__write', { path: 'a', text: 'b' })).toMatchObject({ isError: true, content: [{ text: 'disk on fire' }] });
  });

  it('keep a call open while it waits for approval, and end it when approval takes too long', async () => {
    const h = await hub({ ask: 30 });
    const { secret } = await h.create();
    const client = await h.connect('claude', secret);
    h.runs.plan = () => 'hold';
    expect(await client.callTool('fs__write', { path: 'a', text: 'b' })).toMatchObject({ isError: true, content: [{ text: 'The call was not approved in time.' }] });
    expect(h.runs.cancelled).toHaveLength(1);
  });

  it('cancel the run when the client cancels the call', async () => {
    const h = await hub();
    const { secret } = await h.create();
    const client = await h.connect('claude', secret);
    h.runs.plan = () => 'hold';
    const stop = new AbortController();
    const call = client.callTool('fs__write', { path: 'a', text: 'b' }, { signal: stop.signal });
    await settle(20);
    stop.abort();
    // the client hears the cancel at once (or the answer saying so); either way the run is cancelled
    await call.catch(() => undefined);
    await settle(20);
    expect(h.runs.cancelled).toHaveLength(1);
  });

  it('end open sessions when the rules change, tell clients when the catalog changes the list, and refuse a tool hidden since', async () => {
    const h = await hub();
    const { mcp, secret } = await h.create();
    const client = await h.connect('claude', secret);
    expect((await client.listTools()).map((t) => t.name)).toEqual(['fs__read', 'fs__write']);
    await h.registry.update(mcp.id, { rules: { include: { systems: [SystemName.parse('fs')] }, exclude: { fns: [{ fn: 'fs/bash' }, { fn: 'fs/write' }] } } }, ALICE);
    await h.endpoints.settled();
    // a change to an MCP remounts it, which ends its sessions: the open client's next call is refused, so it reconnects
    await expect(client.listTools()).rejects.toThrow('unknown or ended session');
    await expect(client.callTool('fs__write', { path: 'a', text: 'b' })).rejects.toThrow('unknown or ended session');
    expect(h.runs.started).toEqual([]);
    const again = await h.connect('claude', secret);
    expect((await again.listTools()).map((t) => t.name)).toEqual(['fs__read']);
    expect(await again.callTool('fs__write', { path: 'a', text: 'b' }).catch((error: unknown) => (error instanceof Error ? error.message : ''))).toMatch(/unknown tool/);
    // a catalog change refreshes the list on the open session
    const next = again.nextNotification('notifications/tools/list_changed');
    h.catalog.add('fs', 'stat', fn({ description: 'Stat a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] }));
    h.bus.publish('catalog.changed', { added: ['fs/stat'], removed: [], fns: [] });
    await h.endpoints.settled();
    await next;
    expect((await again.listTools()).map((t) => t.name)).toEqual(['fs__read', 'fs__stat']);
  });

  it('refuse a missing or wrong bearer, an old secret after rotating, and a switched-off MCP', async () => {
    const h = await hub();
    const { mcp, secret } = await h.create();
    await expect(h.connect('claude', 'hmcp_wrong')).rejects.toThrow();
    const raw = await h.endpoints.handle(new Request('http://hub/mcp/claude', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }));
    expect(raw.status).toBe(401);
    expect(raw.headers.get('www-authenticate')).toContain('Bearer');
    const { secret: fresh } = await h.registry.rotate(mcp.id, ALICE);
    await h.endpoints.settled();
    await expect(h.connect('claude', secret)).rejects.toThrow();
    await expect((await h.connect('claude', fresh)).listTools()).resolves.toHaveLength(2);
    await h.registry.update(mcp.id, { enabled: false }, ALICE);
    await h.endpoints.settled();
    expect((await h.endpoints.handle(new Request('http://hub/mcp/claude', { method: 'POST', body: '{}' }))).status).toBe(404);
    expect((await h.endpoints.handle(new Request('http://hub/mcp/nobody', { method: 'POST', body: '{}' }))).status).toBe(404);
  });

  it('let grantee systems mint labelled session tokens, refusing others and expired tokens', async () => {
    const h = await hub();
    const { mcp } = await h.create();
    await expect(h.tokens.mint({ mcp: mcp.id, label: 'session 1', ttl: 60_000, system: SystemName.parse('web') })).rejects.toMatchObject({ status: 403 });
    const { url, token, expiresAt } = await h.tokens.mint({ mcp: mcp.id, label: 'session 1', ttl: 60_000, system: CLAUDE });
    expect(url).toBe('https://hub.example/mcp/claude');
    expect(expiresAt).toBeGreaterThan(Date.now());
    await expect(h.tokens.mint({ mcp: mcp.id, label: 'session 2', ttl: 60_000, system: CLAUDE, person: ActorId.parse('act_bob') })).rejects.toMatchObject({ status: 403, code: 'NOT_THE_MCP_PERSON' });
    const client = await h.connect('claude', token);
    await client.callTool('fs__read', { path: 'a' });
    expect(await h.endpoints.sessions(mcp.id)).toMatchObject([{ label: 'token:session 1' }]);
    const secret = await h.store.ports.work.store.get('mcp:token-secret');
    const expired = signJwt({ mcp: mcp.id, label: 'old' }, { secret: secret ?? '', expiresIn: -60, audience: MCP_TOKEN_AUDIENCE }).token;
    await expect(h.connect('claude', expired)).rejects.toThrow();
    await expect(h.tokens.verify(expired)).resolves.toBeUndefined();
    const other = signJwt({ mcp: HubMcpId.parse('mcp_other'), label: 'x', exp: 0 }, { secret: secret ?? '', expiresIn: 60, audience: MCP_TOKEN_AUDIENCE }).token;
    await expect(h.connect('claude', other)).rejects.toThrow();
  });

  it('give the Claude system its MCPs and a token with the address for each session, renewed by minting again, its runs labelled', async () => {
    const h = await hub();
    const { mcp } = await h.create();
    await h.create({ slug: McpSlug.parse('other'), name: 'Not for Claude', grantees: [] });
    await h.create({ slug: McpSlug.parse('off'), name: 'Off', enabled: false });
    // only the enabled MCPs that name the system, with who they run as and what they expose
    expect(await h.grants.granted(CLAUDE)).toEqual([{
      id: mcp.id, name: 'Claude', slug: 'claude', url: 'https://hub.example/mcp/claude', runsAs: { id: ALICE, name: 'Alice' }, exposes: '2 fns from fs',
    }]);
    expect(await h.grants.granted(SystemName.parse('web'))).toEqual([]);
    // a session's token, minted from outside any run: the hub supplies the address
    const first = await h.grants.connect(CLAUDE, { mcp: mcp.id, label: 'Claude session: Fix the test (0b7c3c56)', person: ALICE });
    if (!first.ok) throw new Error(first.problem);
    expect(first.url).toBe('https://hub.example/mcp/claude');
    const client = await h.connect('claude', first.token);
    await client.callTool('fs__read', { path: 'a' });
    // renewing is minting again with the same label: the session's calls keep showing it
    const renewed = await h.grants.connect(CLAUDE, { mcp: mcp.id, label: 'Claude session: Fix the test (0b7c3c56)', person: ALICE });
    if (!renewed.ok) throw new Error(renewed.problem);
    const again = await h.connect('claude', renewed.token);
    await again.callTool('fs__read', { path: 'b' });
    expect(h.runs.started.map((run) => run.via)).toEqual(['Claude session: Fix the test (0b7c3c56)', 'Claude session: Fix the test (0b7c3c56)']);
    expect(h.runs.started[0]).toMatchObject({ caller: mcp.actor, actor: ALICE });
    // refused, with why: another person's session, a system that isn't a grantee, an MCP that is gone
    expect(await h.grants.connect(CLAUDE, { mcp: mcp.id, label: 'x', person: ActorId.parse('act_bob') })).toMatchObject({ ok: false, reason: 'other-person' });
    expect(await h.grants.connect(SystemName.parse('web'), { mcp: mcp.id, label: 'x' })).toMatchObject({ ok: false, reason: 'not-granted' });
    expect(await h.grants.connect(CLAUDE, { mcp: HubMcpId.parse('mcp_gone'), label: 'x' })).toMatchObject({ ok: false, reason: 'missing' });
  });

  it('say what an MCP exposes in a few words', () => {
    expect(namesInWords(['fs'])).toBe('fs');
    expect(namesInWords(['fs', 'notes', 'mail'])).toBe('fs, notes and mail');
    expect(namesInWords(['a', 'b', 'c', 'd', 'e'])).toBe('a, b and 3 more');
    const none = { include: {}, exclude: {} };
    expect(exposesInWords({ fns: new Set(), context: new Set() }, { rules: none })).toBe('Nothing yet: its rules expose no fns.');
    expect(exposesInWords({ fns: new Set(['fs/read']), context: new Set(['fs/docs', 'notes/how']) }, { rules: { include: { resources: [{ uri: 'file://' }] }, exclude: {} } }))
      .toBe('1 fn from fs, 2 context items, 1 resource prefix');
  });

  it('let a session secret in until it is revoked, its label on the runs and events of its calls, the main secret untouched', async () => {
    const h = await hub();
    const told: Array<HubEvents['mcp.call']> = [];
    h.bus.subscribe('mcp.call', (event) => { told.push(event); });
    const { mcp, secret } = await h.create();
    const laptop = await h.registry.addSessionSecret(mcp.id, '  laptop ', ALICE);
    expect(laptop.secret).toMatch(/^hmcp_/);
    expect(laptop.item).toMatchObject({ mcp: mcp.id, label: 'laptop', createdBy: ALICE });
    expect(laptop.item).not.toHaveProperty('digest');
    // only its digest is kept
    const row = await h.store.table('mcpSecrets').get(laptop.item.id);
    expect(row?.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(laptop.secret);
    const cloud = await h.registry.addSessionSecret(mcp.id, 'cloud session 12', ALICE);

    const client = await h.connect('claude', laptop.secret);
    await client.callTool('fs__read', { path: 'a' });
    expect(h.runs.started[0]).toMatchObject({ via: 'laptop', caller: mcp.actor, actor: ALICE });
    expect(await h.endpoints.sessions(mcp.id)).toMatchObject([{ label: 'secret:laptop' }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(told.at(-1)?.label).toBe('laptop');
    expect(typeof told.at(-1)?.run).toBe('string');
    // its last use is kept for the admin page
    expect((await h.registry.sessionSecrets(mcp.id)).find((item) => item.id === laptop.item.id)?.lastUsedAt).toBeGreaterThan(0);
    expect((await h.registry.sessionSecrets(mcp.id)).map((item) => item.label).sort()).toEqual(['cloud session 12', 'laptop']);

    // revoked: its next request is refused; the other session secret and the main secret go on
    expect(await h.registry.revokeSessionSecret(mcp.id, laptop.item.id, ALICE)).toBe(true);
    await expect(client.callTool('fs__read', { path: 'b' })).rejects.toThrow();
    await expect(h.connect('claude', laptop.secret)).rejects.toThrow();
    await (await h.connect('claude', cloud.secret)).callTool('fs__read', { path: 'c' });
    await (await h.connect('claude', secret)).callTool('fs__read', { path: 'd' });
    expect(h.runs.started.map((run) => run.via)).toEqual(['laptop', 'cloud session 12', undefined]);
    expect(await h.registry.revokeSessionSecret(mcp.id, laptop.item.id, ALICE)).toBe(false);

    // a session secret of one MCP is no key to another; rotating the main secret leaves session secrets be; deleting the MCP removes them
    await h.create({ slug: McpSlug.parse('other'), name: 'Other' });
    await expect(h.connect('other', cloud.secret)).rejects.toThrow();
    await h.registry.rotate(mcp.id, ALICE);
    await h.endpoints.settled();
    await expect((await h.connect('claude', cloud.secret)).listTools()).resolves.toHaveLength(2);
    await h.registry.remove(mcp.id, ALICE);
    expect(await h.store.table('mcpSecrets').get(cloud.item.id)).toBeUndefined();
  });

  it('drop a session when its client closes it, or goes quiet past the idle timeout', async () => {
    const h = await hub({ idle: 40 });
    const { mcp, secret } = await h.create();
    const closing = await h.connect('claude', secret);
    expect(h.endpoints.sessionCount(mcp.id)).toBe(1);
    await closing.close();
    expect(h.endpoints.sessionCount(mcp.id)).toBe(0);

    // a client with no event stream that never says goodbye (killed, crashed)
    const quiet = await McpClient.connect(new McpHttpClientTransport('http://hub/mcp/claude', {
      fetch: (input, init) => h.endpoints.handle(new Request(input, init)), headers: { authorization: `Bearer ${secret}` }, events: false,
    }), { clientInfo: { name: 'gone', version: '1' } });
    await quiet.callTool('fs__read', { path: 'a' });
    expect(await h.endpoints.sessions(mcp.id)).toMatchObject([{ client: { name: 'gone' }, calls: 1 }]);
    await expect.poll(() => h.endpoints.sessionCount(mcp.id)).toBe(0);
    expect(h.records).toContainEqual(expect.objectContaining({ msg: 'mcp.session.ended', mcp: mcp.id, reason: 'idle' }));
    await expect(quiet.ping()).rejects.toThrow('unknown or ended session');
  });

  it('serve the static toolset: find, find_ctx and inspect as runs of the hub fns, run over the exposed fns', async () => {
    const h = await hub();
    const { mcp, secret } = await h.create({ toolMode: 'static', slug: McpSlug.parse('small') });
    const client = await h.connect('small', secret);
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['find', 'find_ctx', 'inspect', 'run']);
    // the args are the hub fns' own and the chat's `run` args, so a fleet's `on` is there too
    expect(tools[0]?.inputSchema).toMatchObject({ properties: { text: {}, kinds: {}, limit: {} } });
    expect(tools[0]?.inputSchema).not.toMatchObject({ properties: { items: {} } });
    expect(tools[1]?.inputSchema).toMatchObject({ properties: { text: {}, origins: {}, scopes: {}, tags: {}, limit: {} } });
    expect(tools[2]?.inputSchema).toMatchObject({ properties: { name: {}, detail: {} } });
    expect(tools[3]?.inputSchema).toMatchObject({ properties: { fn: {}, args: {}, on: {} } });
    expect(await client.callTool('find', { text: 'write a file' })).toMatchObject({ structuredContent: { read: { text: 'write a file' } } });
    expect(await client.callTool('find_ctx', { text: 'how files work' })).toMatchObject({ structuredContent: { read: { text: 'how files work' } } });
    // the one fn name: what the client reads names fns as a chat model's tools do
    expect(await client.callTool('inspect', { name: 'fs/read' })).toMatchObject({ structuredContent: { read: { name: 'fs__read' } } });
    expect(await client.callTool('run', { fn: 'fs__read', args: { path: 'x' }, on: 'laptop' })).toMatchObject({ structuredContent: { read: { path: 'x' } } });
    // a qualified name is tolerated
    expect(await client.callTool('run', { fn: 'fs/read', args: { path: 'y' } })).toMatchObject({ structuredContent: { read: { path: 'y' } } });
    expect(await client.callTool('run', { fn: 'fs__bash', args: { command: 'rm -rf /' } })).toMatchObject({ isError: true, content: [{ text: 'fs__bash is not available through this MCP.' }] });
    expect(await client.callTool('run', { fn: 'hub/create_mcp', args: {} })).toMatchObject({ isError: true });
    expect(h.runs.started).toMatchObject([
      { fn: 'hub/fns_search', args: { text: 'write a file' }, caller: mcp.actor },
      { fn: 'hub/ctx_search', args: { text: 'how files work' }, caller: mcp.actor },
      { fn: 'hub/inspect', args: { name: 'fs/read' }, caller: mcp.actor },
      { fn: 'fs/read', args: { path: 'x' }, on: 'laptop', caller: mcp.actor },
      { fn: 'fs/read', args: { path: 'y' }, caller: mcp.actor },
    ]);
  });

  it('limit how many calls an MCP may start a minute', async () => {
    const h = await hub({ rate: 1 });
    const told: Array<HubEvents['mcp.call']> = [];
    h.bus.subscribe('mcp.call', (event) => { told.push(event); });
    const { secret } = await h.create();
    const client = await h.connect('claude', secret);
    await client.callTool('fs__read', { path: 'a' });
    const limited = await client.callTool('fs__read', { path: 'b' });
    expect(limited.isError).toBe(true);
    expect(limited.content[0]?.type === 'text' ? limited.content[0].text : '').toContain('Too many calls');
    expect(h.runs.started).toHaveLength(1);
    // each call is the auditable event `mcp.call`: the run it started, or why it was refused
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(told.map((event) => [event.fn, event.actor, event.run === undefined ? 'no run' : 'a run', event.refused])).toEqual([['fs/read', ALICE, 'a run', undefined], ['fs/read', ALICE, 'no run', 'rate']]);
  });

  it('keep routes unique and only for active people', async () => {
    const h = await hub();
    await h.create();
    await expect(h.create()).rejects.toMatchObject({ status: 409 });
    await expect(h.create({ slug: McpSlug.parse('other'), user: ActorId.parse('act_nobody') })).rejects.toMatchObject({ status: 422 });
  });

  it('on a hub for one person, bind only its owner, and run nothing for an MCP bound to a person it keeps', async () => {
    const capabilities = new Set<string>(['people.manage']);
    const h = await hub({ capabilities });
    const bob = ActorId.parse('act_bob');
    await h.store.table('actors').insert({ id: bob, kind: 'user', name: 'Bob', about: '', email: 'bob@example.com', role: 'member', createdAt: 5, disabled: false });
    // made while the hub was for several people
    const { mcp, secret } = await h.create({ user: bob });
    capabilities.delete('people.manage');
    await expect(h.create({ slug: McpSlug.parse('other'), user: bob })).rejects.toMatchObject({ status: 403, code: 'PEOPLE_OFF' });
    await expect(h.registry.update(mcp.id, { user: bob }, ALICE)).rejects.toMatchObject({ status: 403, code: 'PEOPLE_OFF' });
    const client = await h.connect('claude', secret);
    const result = await client.callTool('fs__read', { path: 'README.md' });
    expect(result.isError).toBe(true);
    expect(h.runs.started).toEqual([]);
    // moved to its owner, it runs again
    await h.registry.update(mcp.id, { user: ALICE }, ALICE);
    await h.endpoints.settled();
    const again = await (await h.connect('claude', secret)).callTool('fs__read', { path: 'README.md' });
    expect(again.isError).not.toBe(true);
  });
});

describe('MCP sign-ins (a person connecting an outside app as themselves)', () => {
  const BOB = ActorId.parse('act_bob');
  /** A sign-in that takes `flm_<person>` on every MCP while `mcp.oauth` is on, and names where its metadata is. */
  const signInFor = (caps: Set<string>, accepts: (token: string) => boolean = () => true): { signIns: McpSignIns; seen: string[] } => {
    const seen: string[] = [];
    const one: McpSignIn = {
      name: 'test-oauth', prefix: 'flm_', capability: 'mcp.oauth',
      verify: (token, mcp) => { seen.push(`${mcp.slug}:${token}`); return Promise.resolve(accepts(token) ? { person: ActorId.parse(token.slice(4)), label: 'Claude' } : undefined); },
      resourceMetadata: (mcp) => Promise.resolve(`https://hub.example/.well-known/oauth-protected-resource/mcp/${mcp.slug}`),
    };
    return { signIns: new McpSignIns([one], (name) => caps.has(name)), seen };
  };
  const addBob = async (store: Awaited<ReturnType<typeof testStore>>, disabled = false) => {
    await store.table('actors').insert({ id: BOB, kind: 'user', name: 'Bob', about: '', email: 'bob@example.com', role: 'member', createdAt: 0, disabled });
  };

  it('run each call as the person who signed in, the MCP\'s actor the caller and the app\'s label on the run and the event', async () => {
    const caps = new Set(['mcp.oauth']);
    const { signIns, seen } = signInFor(caps);
    const h = await hub({ signIns });
    await addBob(h.store);
    const { mcp } = await h.create();
    const events: Array<HubEvents['mcp.call']> = [];
    h.bus.subscribe('mcp.call', (event) => { events.push(event); });
    const client = await h.connect('claude', `flm_${BOB}`);
    const result = await client.callTool('fs__read', { path: 'README.md' });
    expect(result.isError).not.toBe(true);
    expect(seen[0]).toBe(`claude:flm_${BOB}`);
    expect(h.runs.started).toMatchObject([{ fn: 'fs/read', actor: BOB, caller: mcp.actor, via: 'Claude' }]);
    expect(await h.store.table('turns').get(h.runs.started[0]?.turn ?? mintId('turn'))).toMatchObject({ actor: BOB, status: 'done' });
    expect(events).toMatchObject([{ mcp: mcp.id, fn: 'fs/read', actor: BOB, label: 'Claude' }]);
    expect(await h.endpoints.sessions(mcp.id)).toMatchObject([{ label: `person:${BOB}:Claude`, calls: 1 }]);
  });

  it('challenge a missing bearer with the sign-in\'s resource metadata, only while its capability is on', async () => {
    const caps = new Set(['mcp.oauth']);
    const h = await hub({ signIns: signInFor(caps).signIns });
    await h.create();
    const ask = () => h.endpoints.handle(new Request('http://hub/mcp/claude', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }));
    const on = await ask();
    expect(on.status).toBe(401);
    expect(on.headers.get('www-authenticate')).toBe('Bearer realm="harness", resource_metadata="https://hub.example/.well-known/oauth-protected-resource/mcp/claude"');
    caps.delete('mcp.oauth');
    expect((await ask()).headers.get('www-authenticate')).toBe('Bearer realm="harness"');
  });

  it('refuse a sign-in\'s token when it refuses it, when its capability is off, and for a person turned off', async () => {
    const caps = new Set(['mcp.oauth']);
    const h = await hub({ signIns: signInFor(caps, (token) => token !== 'flm_act_nobody').signIns });
    await addBob(h.store);
    await h.create();
    await expect(h.connect('claude', 'flm_act_nobody')).rejects.toThrow();
    const refused = await h.endpoints.handle(new Request('http://hub/mcp/claude', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', authorization: 'Bearer flm_act_nobody' } }));
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toContain('error="invalid_token"');
    caps.delete('mcp.oauth');
    await expect(h.connect('claude', `flm_${BOB}`)).rejects.toThrow();
    caps.add('mcp.oauth');
    const client = await h.connect('claude', `flm_${BOB}`);
    await h.store.table('actors').update(BOB, { disabled: true });
    expect(await client.callTool('fs__read', { path: 'a' })).toMatchObject({ isError: true, content: [{ text: 'You can no longer use this hub: ask an admin, then sign in to the MCP again.' }] });
    expect(h.runs.started).toEqual([]);
  });

  it('never hand a secret, a session secret or a minted token to a sign-in', async () => {
    const caps = new Set(['mcp.oauth']);
    const { signIns, seen } = signInFor(caps);
    const h = await hub({ signIns });
    const { secret } = await h.create();
    await (await h.connect('claude', secret)).callTool('fs__read', { path: 'a' });
    expect(seen).toEqual([]);
    expect(h.runs.started).toMatchObject([{ actor: ALICE }]);
  });

  it('check sign-ins\' prefixes: letters and digits ending in _, never the hub\'s own, never two alike', () => {
    const one = (prefix: string): McpSignIn => ({ name: prefix, prefix, capability: 'mcp.oauth', verify: () => Promise.resolve(undefined) });
    expect(() => new McpSignIns([one('eyx_')], () => true)).toThrow('letters and digits');
    expect(() => new McpSignIns([one('hmcp_')], () => true)).toThrow('the hub\'s own');
    expect(() => new McpSignIns([one('flm_'), one('flm_')], () => true)).toThrow('two use the prefix');
    const signIns = new McpSignIns([one('flm_')], () => false);
    expect(signIns.for('flm_abc')?.name).toBe('flm_');
    expect(signIns.for('hmcp_abc')).toBeUndefined();
  });
});
