/**
 * Executors on other hubs (fnloom Enterprise, `TaskEdition.remoteExecutors`): calls one tool of another hub's MCP
 * endpoint (`https://…/mcp/<slug>`, streamable HTTP) with a bearer secret from the vault, on `@ayepi/mcp`'s client. It
 * opens a session, calls the tool, closes the session, and gives back the tool's structured content (or its text); an
 * answer the endpoint marks `isError` is a failure.
 */
import { McpClient, McpError, McpHttpClientTransport } from '@ayepi/mcp';

/** The protocol version the call asks for. */
const PROTOCOL = '2025-06-18';

/** The host of an endpoint, as a vault secret's hosts name it. */
export function hostOf(url: string): string | undefined {
  try { return new URL(url).host; } catch { return undefined; }
}

/** `fetch`, refusing a `POST` the other hub didn't answer with a success, in words (its notification stream may fail quietly). */
function checked(fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetcher(input, init);
    if (!response.ok && init?.method === 'POST') {
      await response.body?.cancel();
      throw new Error(`The other hub answered ${String(response.status)} ${response.statusText}.`);
    }
    return response;
  };
}

/** Call `tool` on the endpoint with `args`; the tool's answer, or a thrown error with why. */
export async function callRemoteTool(fetcher: typeof fetch, input: { url: string; secret: string; tool: string; args: Record<string, unknown>; signal?: AbortSignal }): Promise<unknown> {
  const transport = new McpHttpClientTransport(input.url, { fetch: checked(fetcher), headers: { authorization: `Bearer ${input.secret}` }, events: false });
  const opts = input.signal === undefined ? {} : { signal: input.signal };
  let client: McpClient;
  try {
    client = await McpClient.connect(transport, { clientInfo: { name: 'fnloom-tasks', version: '1' }, protocolVersion: PROTOCOL, ...opts });
  } catch (error) {
    await transport.close();
    throw error instanceof McpError ? new Error(`The other hub refused: ${error.message}`) : error;
  }
  try {
    const result = await client.callTool(input.tool, input.args, opts).catch((error: unknown) => {
      throw error instanceof McpError ? new Error(`${input.tool} on the other hub failed: ${error.message}`) : error;
    });
    const text = result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
    if (result.isError === true) { throw new Error(text === '' ? `${input.tool} on the other hub failed.` : text); }
    return result.structuredContent ?? text;
  } finally {
    await client.close();
  }
}
