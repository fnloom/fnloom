/**
 * Trying a hub MCP from the browser with an MCP client (`@ayepi/mcp`'s, which is web-standard): open a session over
 * streamable HTTP with the MCP's secret, list its tools and close it, so an admin sees the rules work before handing
 * the secret to anyone. The client loads on the first probe, so the chat's first page doesn't carry it. `McpProbe` is
 * the interface; tests use a fake.
 */
import type { McpClient } from '@ayepi/mcp';
import { z } from 'zod';

/** What a probe found: the server's name and version, and each tool it offers. */
export const ProbeResult = z.object({
  server: z.object({ name: z.string(), version: z.string() }),
  instructions: z.string().optional(),
  tools: z.array(z.object({ name: z.string(), description: z.string().optional() })),
});
export type ProbeResult = z.infer<typeof ProbeResult>;

/** Tries an MCP endpoint. */
export interface McpProbe {
  /** Initialize at `url` with `secret` and list the tools; rejects with a plain sentence when it can't. */
  tools(url: string, secret: string): Promise<ProbeResult>;
}

/** The MCP protocol version the probe speaks. */
export const PROBE_PROTOCOL = '2025-06-18';

/** `fetch`, turning a `POST` the MCP didn't answer with a success (but a refusal, which the client reads) into words. */
function checked(fetcher: (url: string, init: RequestInit) => Promise<Response>): typeof fetch {
  return async (input, init) => {
    const response = await fetcher(input instanceof Request ? input.url : String(input), init ?? {});
    if (init?.method === 'POST' && !response.ok && response.status !== 401 && response.status !== 403) {
      await response.body?.cancel();
      throw new Error(`The MCP answered ${String(response.status)}.`);
    }
    return response;
  };
}

/** Probes with the browser's `fetch`, on `@ayepi/mcp`'s client. */
export class HttpMcpProbe implements McpProbe {
  readonly #fetch: (url: string, init: RequestInit) => Promise<Response>;

  constructor(fetcher: (url: string, init: RequestInit) => Promise<Response>) {
    this.#fetch = fetcher;
  }

  async tools(url: string, secret: string): Promise<ProbeResult> {
    const { McpClient, McpHttpClientTransport, McpHttpError } = await import('@ayepi/mcp');
    const transport = new McpHttpClientTransport(url, { fetch: checked(this.#fetch), headers: { authorization: `Bearer ${secret}` }, events: false });
    let client: McpClient;
    try {
      client = await McpClient.connect(transport, { clientInfo: { name: 'harness-admin', version: '1' }, protocolVersion: PROBE_PROTOCOL });
    } catch (error) {
      await transport.close();
      throw error instanceof McpHttpError ? new Error('The MCP refused that secret.') : error;
    }
    try {
      const tools = await client.listTools();
      const { serverInfo, instructions } = client.server;
      return ProbeResult.parse({
        server: { name: serverInfo.name, version: serverInfo.version }, ...(instructions === undefined ? {} : { instructions }),
        tools: tools.map((tool) => ({ name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }) })),
      });
    } finally {
      await client.close();
    }
  }
}
