/**
 * `harness mcp <slug>`: bridge a hub MCP to stdin and stdout, for MCP clients that only speak stdio. Its secret is
 * `FNLOOM_MCP_SECRET` in the environment the MCP client starts it with (`--secret <secret>` works, with a warning: other
 * programs can see it; stdin is the MCP stream, so it can't come from there).
 * The bridge is `@ayepi/mcp`'s proxy (`mcpProxy`, in the @ayepi/mcp release after 0.11.1): it connects to the hub MCP's
 * Streamable HTTP endpoint (`<hub>/mcp/<slug>`) and offers it again as a local server that says it is the hub, which
 * `serveStdio` drives over the stdio lines, answering calls side by side. Lists stay current, a
 * `notifications/cancelled` from the stdio client reaches the hub run, the hub's progress reports reach a client that
 * asked for them, and the hub's elicitations reach a client that takes them.
 */
import { mcpProxy, serveStdio, McpHttpClientTransport, type LineReader, type LineWriter, type McpClientTransport, type McpImplementation } from '@ayepi/mcp';
import { McpSlug } from '@fnloom/core';
import { z } from 'zod';
import { HUB_OPTIONS, command } from '../command.ts';
import { hubTarget, secretOption } from '../hub.ts';

/** Who the bridge says it is to the hub. */
export const BRIDGE_CLIENT: McpImplementation = { name: 'harness-cli', version: '0.0.0' };

/** Bridge a hub MCP reached over `transport` to a stdio pair, until the input ends. */
export async function bridge(transport: McpClientTransport, input: LineReader, output: LineWriter): Promise<void> {
  const proxy = await mcpProxy(transport, { clientInfo: BRIDGE_CLIENT });
  try {
    await serveStdio(proxy.server, { input, output });
  } finally {
    await proxy.close();
  }
}

/** Lines of a readable stream (stdin). */
export async function* linesOf(stream: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffered = '';
  for await (const chunk of stream) {
    buffered += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? '';
    yield* lines;
  }
  if (buffered !== '') { yield buffered; }
}

export const mcpCommand = command({
  path: ['mcp'],
  summary: 'Bridge a hub MCP to stdin and stdout, for MCP clients that speak stdio only.',
  usage: '<slug> [--hub <url>] (the secret in FNLOOM_MCP_SECRET)',
  args: z.object({ positionals: z.tuple([McpSlug]), values: z.object({ hub: HUB_OPTIONS.hub, secret: z.string().min(1).optional() }) }),
  async run({ positionals: [slug], values }, io) {
    // stdin is the MCP stream: the secret comes from the environment, or (with a warning) the command line
    const given = await secretOption(values.secret, io, { flag: '--secret', env: 'FNLOOM_MCP_SECRET', stdin: false });
    const secret = given ?? io.settings.FNLOOM_MCP_SECRET;
    if (secret === undefined) { throw new Error('Set FNLOOM_MCP_SECRET to the secret of the hub MCP, in the environment the MCP client starts this with.'); }
    const target = hubTarget(io.settings, values, { fromFile: given === undefined && io.settings.fromFile.has('FNLOOM_MCP_SECRET') });
    const transport = new McpHttpClientTransport(`${target.url}/mcp/${slug}`, { headers: { authorization: `Bearer ${secret}` } });
    await bridge(transport, io.stdin(), { write: (line) => { io.out.line(line); } });
    return 0;
  },
});
