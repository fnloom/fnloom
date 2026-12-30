/**
 * Calling a tool on another hub's MCP endpoint: a real `@ayepi/mcp` streamable HTTP endpoint with a bearer secret,
 * reached through a `fetch` that hands it each request. The tool's structured content or text comes back; a tool that
 * fails, a refused secret and an endpoint that answers an error status are thrown in words.
 */
import { BearerAuth, McpToolSet, mcpHttp, mcpToolServer } from '@ayepi/mcp';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { callRemoteTool, hostOf } from './remote.ts';

const URL_ = 'https://other.example/mcp/tasks';

/** An endpoint with three tools, behind the secret `s3cret`; every request's method and session are kept. */
function endpoint() {
  const tools = new McpToolSet()
    .define({ name: 'echo', args: z.object({ text: z.string() }), run: ({ text }) => ({ content: [{ type: 'text', text: `you said ${text}` }] }) })
    .define({ name: 'count', args: z.object({}), run: () => ({ content: [{ type: 'text', text: '{"n":3}' }], structuredContent: { n: 3 } }) })
    .define({ name: 'broken', args: z.object({}), run: () => ({ content: [{ type: 'text', text: 'it broke' }], isError: true }) });
  const http = mcpHttp(mcpToolServer(tools), { authorize: new BearerAuth([{ secret: 's3cret', subject: 'hub' }]) });
  const seen: string[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    seen.push(request.method);
    return http.fetch(request);
  };
  return { fetcher, seen };
}

describe('executors on other hubs', () => {
  it('names the host of an endpoint', () => {
    expect(hostOf(URL_)).toBe('other.example');
    expect(hostOf('not a url')).toBeUndefined();
  });

  it('calls a tool with the secret and gives back its text or structured content, closing the session', async () => {
    const { fetcher, seen } = endpoint();
    expect(await callRemoteTool(fetcher, { url: URL_, secret: 's3cret', tool: 'echo', args: { text: 'hi' } })).toBe('you said hi');
    expect(seen).toEqual(['POST', 'POST', 'POST', 'DELETE']);
    expect(await callRemoteTool(fetcher, { url: URL_, secret: 's3cret', tool: 'count', args: {} })).toEqual({ n: 3 });
  });

  it('throws a failed tool’s text, an unknown tool, a refused secret and an error status', async () => {
    const { fetcher } = endpoint();
    await expect(callRemoteTool(fetcher, { url: URL_, secret: 's3cret', tool: 'broken', args: {} })).rejects.toThrow('it broke');
    await expect(callRemoteTool(fetcher, { url: URL_, secret: 's3cret', tool: 'missing', args: {} })).rejects.toThrow('missing on the other hub failed');
    await expect(callRemoteTool(fetcher, { url: URL_, secret: 'wrong', tool: 'echo', args: { text: 'x' } })).rejects.toThrow('The other hub answered 401');
    const down: typeof fetch = () => Promise.resolve(new Response('down', { status: 503, statusText: 'Service Unavailable' }));
    await expect(callRemoteTool(down, { url: URL_, secret: 's3cret', tool: 'echo', args: {} })).rejects.toThrow('The other hub answered 503 Service Unavailable.');
  });

  it('says when the other hub refuses the handshake', async () => {
    const refusing: typeof fetch = (_input, init) => {
      const id: unknown = Reflect.get(Object(JSON.parse(typeof init?.body === 'string' ? init.body : '{}')), 'id');
      return Promise.resolve(Response.json({ jsonrpc: '2.0', id, error: { code: -32600, message: 'not today' } }));
    };
    await expect(callRemoteTool(refusing, { url: URL_, secret: 's3cret', tool: 'echo', args: {} })).rejects.toThrow('The other hub refused: not today');
  });
});
