/**
 * The MCP face: a system's native fns as MCP tools over Streamable HTTP (`@ayepi/mcp`), with field docs in their
 * input schemas, following runtime adds and removes and telling clients the list changed.
 */
import { McpClient, McpHttpClientTransport, type McpProgress } from '@ayepi/mcp';
import { afterEach, describe, expect, it } from 'vitest';
import { fn, linear, steps } from '../fn.ts';
import { g } from '../gin.ts';
import { system } from '../system.ts';
import { serve, type RunningSystem } from './index.ts';
import { elicitationSchema } from './mcp.ts';
import { FakeHub } from './testing.ts';

/** A port for this test's MCP server (above 4300, as the repo asks). */
const PORT = 4387;
const URL_ = `http://127.0.0.1:${PORT}/`;

const calc = system('calc', { description: 'Arithmetic.' }).with({
  fns: {
    add: fn({ description: 'Add two numbers.', args: g.obj({ a: g.field(g.num(), { docs: 'The first number.' }), b: g.num() }), returns: g.num() }),
    secret: fn({ description: 'Only for people.', args: g.obj({}), returns: g.text(), visibility: 'user' }),
  },
});

let running: RunningSystem<'calc'> | undefined;
let asking: RunningSystem<'ask'> | undefined;
afterEach(async () => {
  await running?.stop();
  running = undefined;
  await asking?.stop();
  asking = undefined;
});

async function start(): Promise<void> {
  const hub = new FakeHub();
  running = await serve(calc, {
    fns: {
      add: { async run(args, ctx) { return ctx.done(args.a + args.b); } },
      secret: { async run(_a, ctx) { return ctx.done('shh'); } },
    },
  }, { hub: 'ws://hub.test/link', state: 'x', version: '2.0.0', mcp: { http: { port: PORT } } }, hub.host());
  await running.ready();
}

/** An MCP client session: `initialize`, then JSON-RPC calls carrying the session id. */
async function connect() {
  const init = await fetch(URL_, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  });
  const session = init.headers.get('mcp-session-id') ?? '';
  const headers = { 'content-type': 'application/json', 'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18' };
  const answer: unknown = await init.json();
  return {
    init: answer,
    headers,
    async rpc(method: string, params?: unknown): Promise<unknown> {
      const response = await fetch(URL_, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }) });
      return response.json();
    },
  };
}

describe('the MCP face', () => {
  it('lists the fns the LLM may see as tools with documented JSON schema input, and runs them', async () => {
    await start();
    const client = await connect();
    expect(client.init).toMatchObject({
      result: { protocolVersion: '2025-06-18', serverInfo: { name: 'calc', version: '2.0.0' }, capabilities: { tools: { listChanged: true } }, instructions: 'Arithmetic.' },
    });
    expect(await client.rpc('tools/list')).toMatchObject({
      result: { tools: [{ name: 'calc__add', description: 'Add two numbers.', inputSchema: { type: 'object', properties: { a: { type: 'number', description: 'The first number.' } } } }] },
    });
    expect(await client.rpc('tools/call', { name: 'calc__add', arguments: { a: 2, b: 3 } })).toMatchObject({ result: { content: [{ type: 'text', text: '5' }] } });
    const refused = await client.rpc('tools/call', { name: 'calc__add', arguments: { a: 'x' } });
    expect(refused).toMatchObject({ result: { isError: true } });
    // refused input says what was wrong, by field, so the client's model can fix it
    expect(JSON.stringify(refused)).toMatch(/The input was refused: a: /);
    expect(await client.rpc('tools/call', { name: 'calc__secret', arguments: {} })).toMatchObject({ error: { code: -32602 } });
    expect(await client.rpc('nope')).toMatchObject({ error: { code: -32601 } });
  });

  it('follows runtime adds and removes, and tells open event streams the list changed', async () => {
    await start();
    const client = await connect();
    const events = await fetch(URL_, { headers: { ...client.headers, accept: 'text/event-stream' } });
    const reader = events.body?.getReader();
    if (running === undefined || reader === undefined) { throw new Error('not started'); }

    const twice = await running.add('twice', fn({ description: 'Double it.', args: g.obj({ n: g.num() }), returns: g.num() }), { async run(args, ctx) { return ctx.done(args.n * 2); } });
    // the stream opens with a comment, then carries the notification
    let heard = '';
    while (!heard.includes('list_changed')) { heard += new TextDecoder().decode((await reader.read()).value); }
    expect(heard).toContain('notifications/tools/list_changed');
    expect(await client.rpc('tools/call', { name: 'calc__twice', arguments: { n: 4 } })).toMatchObject({ result: { content: [{ text: '8' }] } });

    await running.remove(twice);
    expect(await client.rpc('tools/call', { name: 'calc__twice', arguments: { n: 4 } })).toMatchObject({ error: { code: -32602 } });
    await running.add('twice', fn({ description: 'Triple it, now.', args: g.obj({ n: g.num() }), returns: g.num() }), { async run(args, ctx) { return ctx.done(args.n * 3); } });
    expect(await client.rpc('tools/list')).toMatchObject({ result: { tools: [{ name: 'calc__add' }, { name: 'calc__twice', description: 'Triple it, now.' }] } });
    expect(await client.rpc('tools/call', { name: 'calc__twice', arguments: { n: 4 } })).toMatchObject({ result: { content: [{ text: '12' }] } });
    await reader.cancel();
  });

  it('answers HTTP edge cases: other methods, notifications, no session, bad JSON and bad requests', async () => {
    await start();
    const client = await connect();
    expect((await fetch(URL_, { method: 'PUT' })).status).toBe(405);
    expect((await fetch(URL_)).status).toBe(405);
    expect((await fetch(URL_, { method: 'POST', headers: client.headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status).toBe(202);
    expect((await fetch(URL_, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status).toBe(400);
    expect(await (await fetch(URL_, { method: 'POST', headers: client.headers, body: '{nope' })).json()).toMatchObject({ error: { code: -32700 } });
    expect(await (await fetch(URL_, { method: 'POST', headers: client.headers, body: JSON.stringify({ hello: 1 }) })).json()).toMatchObject({ error: { code: -32600 } });
    expect((await fetch(URL_, { method: 'POST', headers: client.headers, body: 'x'.repeat(2_000_000) })).status).toBe(413);
  });
});

/** A port for the progress and elicitation tests. */
const ASK_PORT = 4388;

const ask = system('ask', { description: 'Asks.' }).with({
  fns: {
    pull: fn({ description: 'Pull in halves.', args: g.obj({}), returns: g.num(), progress: linear }),
    stage: fn({ description: 'Two stages.', args: g.obj({}), returns: g.num(), progress: steps({ one: 'One', two: 'Two' }) }),
    pick: fn({ description: 'Pick a colour.', args: g.obj({}), returns: g.text(), form: g.obj({ colour: g.text(), loud: g.bool() }) }),
  },
});

describe('the MCP face: progress and forms', () => {
  async function connected(elicit: 'accept' | 'decline' | 'bad') {
    const hub = new FakeHub();
    asking = await serve(ask, {
      fns: {
        pull: { async run(_a, ctx) { ctx.progress.set(0.5, 'half'); await new Promise((resolve) => setTimeout(resolve, 300)); ctx.progress.set(1, 'all'); return ctx.done(1); } },
        stage: { async run(_a, ctx) { ctx.progress.step('one', 'done'); ctx.progress.step('two', 'active'); return ctx.done(2); } },
        pick: { async run(_a, ctx) { const form = await ctx.form(); return ctx.done(`${form.colour}${form.loud ? '!' : ''}`); } },
      },
    }, { hub: 'ws://hub.test/link', state: 'x', version: '1.0.0', mcp: { http: { port: ASK_PORT } } }, hub.host());
    await asking.ready();
    return McpClient.connect(new McpHttpClientTransport(`http://127.0.0.1:${ASK_PORT}/`, { events: false }), {
      clientInfo: { name: 't', version: '1' },
      handlers: {
        elicit: async (request) => {
          expect(request).toMatchObject({ message: 'Pick a colour.: fill in the form to go on.', requestedSchema: { type: 'object', properties: { colour: { type: 'string' }, loud: { type: 'boolean' } } } });
          if (elicit === 'accept') { return { action: 'accept', content: { colour: 'teal', loud: true } }; }
          // an answer that isn't MCP: the server's elicit rejects it
          if (elicit === 'bad') { const decline: { action: 'decline' } = { action: 'decline' }; return Object.assign(decline, { action: 'maybe' }); }
          return { action: 'decline' };
        },
      },
    });
  }

  it('reports a run\'s progress to a client that asks, and fills its form by elicitation', async () => {
    const client = await connected('accept');
    const reports: McpProgress[] = [];
    expect(await client.callTool('ask__pull', {}, { onProgress: (report) => { reports.push(report); } })).toMatchObject({ content: [{ text: '1' }] });
    expect(reports).toContainEqual({ progress: 0.5, total: 1, message: 'half' });
    const staged: McpProgress[] = [];
    await client.callTool('ask__stage', {}, { onProgress: (report) => { staged.push(report); } });
    expect(staged).toEqual([{ progress: 1 }, { progress: 1.5, message: 'two' }]);
    expect(await client.callTool('ask__pick', {})).toMatchObject({ content: [{ text: '"teal!"' }] });
    await client.close();
  });

  it('cancels the run when the form is declined or the elicitation fails', async () => {
    const declined = await connected('decline');
    expect(await declined.callTool('ask__pick', {})).toMatchObject({ isError: true, content: [{ text: 'The fn was cancelled.' }] });
    await declined.close();
    await asking?.stop();
    asking = undefined;
    const failed = await connected('bad');
    expect(await failed.callTool('ask__pick', {})).toMatchObject({ isError: true, content: [{ text: 'The fn was cancelled.' }] });
    await failed.close();
  });

  it('offers a form to elicitation only when it is a flat object of plain fields', () => {
    expect(elicitationSchema(g.obj({ name: g.text(), age: g.num(), ok: g.bool() }))).toMatchObject({ type: 'object' });
    expect(elicitationSchema(g.obj({ inner: g.obj({ x: g.num() }) }))).toBeUndefined();
    expect(elicitationSchema(g.text())).toBeUndefined();
    expect(elicitationSchema(g.obj({}))).toMatchObject({ type: 'object' });
  });
});
