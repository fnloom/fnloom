/**
 * Executors on other hubs (fnloom Enterprise, `TaskEdition.remoteExecutors`): the smallest MCP client that calls one
 * tool of another hub's MCP endpoint (`https://…/mcp/<slug>`, streamable HTTP) with a bearer secret from the vault.
 * It initializes a session, calls the tool, and gives back the tool's text (or structured content); an answer the
 * endpoint marks `isError` is a failure.
 */
import { z } from 'zod';

const Rpc = z.object({ result: z.unknown().optional(), error: z.object({ message: z.string() }).optional() });
const ToolResult = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});

/** The host of an endpoint, as a vault secret's hosts name it. */
export function hostOf(url: string): string | undefined {
  try { return new URL(url).host; } catch { return undefined; }
}

/** A JSON-RPC answer from a JSON or event-stream body. */
async function rpcOf(response: Response): Promise<z.infer<typeof Rpc>> {
  const text = await response.text();
  const type = response.headers.get('content-type') ?? '';
  const json = type.includes('text/event-stream')
    ? text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).filter((line) => line !== '').at(-1) ?? '{}'
    : text;
  return Rpc.parse(JSON.parse(json));
}

/** Call `tool` on the endpoint with `args`; the tool's answer, or a thrown error with why. */
export async function callRemoteTool(fetcher: typeof fetch, input: { url: string; secret: string; tool: string; args: Record<string, unknown>; signal?: AbortSignal }): Promise<unknown> {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${input.secret}` };
  const post = async (body: unknown, session?: string): Promise<Response> => {
    const response = await fetcher(input.url, { method: 'POST', headers: { ...headers, ...(session === undefined ? {} : { 'mcp-session-id': session }) }, body: JSON.stringify(body), ...(input.signal === undefined ? {} : { signal: input.signal }) });
    if (!response.ok) { throw new Error(`The other hub answered ${String(response.status)} ${response.statusText}.`); }
    return response;
  };
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fnloom-tasks', version: '1' } } });
  const session = init.headers.get('mcp-session-id') ?? undefined;
  const hello = await rpcOf(init);
  if (hello.error !== undefined) { throw new Error(`The other hub refused: ${hello.error.message}`); }
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session).catch(() => undefined);
  const answer = await rpcOf(await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: input.tool, arguments: input.args } }, session));
  if (answer.error !== undefined) { throw new Error(`${input.tool} on the other hub failed: ${answer.error.message}`); }
  const result = ToolResult.parse(answer.result ?? {});
  const text = (result.content ?? []).flatMap((part) => (part.text === undefined ? [] : [part.text])).join('\n');
  if (result.isError === true) { throw new Error(text === '' ? `${input.tool} on the other hub failed.` : text); }
  return result.structuredContent ?? text;
}
