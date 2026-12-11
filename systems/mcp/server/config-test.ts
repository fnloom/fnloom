/**
 * The config page's Test connection (`test_server`): connect to a server with a config that isn't saved yet, list
 * what it offers, and close, saying in words how it went. Kept secrets (`SECRET_KEPT`) are filled from the saved
 * config first; a server people sign in to one by one is tried without credentials, so a refusal there is expected.
 */
import { McpError, type McpClient } from '@ayepi/mcp';
import { SECRET_KEPT, messageOf, type Json } from '@fnloom/core';
import { sharedHeaders, usesConnections } from '@fnloom/sdk';
import { MCP_CONFIG_SECRETS, McpServerConfig } from '../shared/servers.ts';
import type { ServerTest } from '../shared/shapes.ts';
import type { DialerFactory, Signer } from './dial.ts';
import { LinkDown, ServerLink } from './server-link.ts';

/** The most tools a test lists. */
export const TEST_TOOLS = 50;

/** What a test needs. */
export interface TestParts {
  readonly dialers: DialerFactory;
  readonly version: string;
  readonly connectTimeout: number;
}

/** The value at a dot path. */
function at(value: Json | undefined, path: string): Json | undefined {
  return path.split('.').reduce<Json | undefined>((found, key) => (typeof found === 'object' && found !== null && !Array.isArray(found) ? found[key] : undefined), value);
}

/** The value with `path` set (objects copied on the way). */
function withAt(value: Json, path: string, next: Json | undefined): Json {
  const [key, ...rest] = path.split('.');
  if (key === undefined || typeof value !== 'object' || value === null || Array.isArray(value)) { return value; }
  const copy: Record<string, Json> = { ...value };
  const inner = rest.length === 0 ? next : withAt(copy[key] ?? {}, rest.join('.'), next);
  if (inner === undefined) { Reflect.deleteProperty(copy, key); } else { copy[key] = inner; }
  return copy;
}

/** A config with each kept secret filled from the saved one (left out when there is none). */
export function withKeptSecrets(config: Json, saved: Json | undefined): Json {
  return MCP_CONFIG_SECRETS.reduce<Json>((value, path) => (at(value, path) === SECRET_KEPT ? withAt(value, path, at(saved, path)) : value), config);
}

/** Why a candidate config can't be tried, in words. */
function invalid(config: Json): string | undefined {
  const read = McpServerConfig.safeParse(config);
  if (read.success) { return undefined; }
  const issue = read.error.issues[0];
  return `Fix the settings first${issue === undefined ? '' : ` (${issue.path.join('.') || 'config'}: ${issue.message})`}.`;
}

/** Try a server config: connect, list its tools (and count its prompts and resources), close. */
export async function testServer(candidate: Json, saved: Json | undefined, parts: TestParts): Promise<ServerTest> {
  const filled = withKeptSecrets(candidate, saved);
  const problem = invalid(filled);
  if (problem !== undefined) { return { state: 'invalid', tools: [], toolCount: 0, problem }; }
  const config = McpServerConfig.parse(filled);
  const perPerson = usesConnections(config.auth);
  const headers = perPerson ? {} : sharedHeaders(config.auth);
  const signer: Signer = { headers: () => Promise.resolve(headers), refresh: () => Promise.resolve(false), refused: () => undefined };
  const link = new ServerLink(parts.dialers.dialer(config.transport, signer), {
    clientInfo: { name: 'harness', version: parts.version }, connectTimeout: parts.connectTimeout, pingEvery: 0,
    // a test answers no questions
    elicit: () => Promise.resolve({ action: 'decline' }),
  });
  try {
    return await link.use(async (client: McpClient): Promise<ServerTest> => {
      const offers = client.server.capabilities;
      const tools = offers.tools === undefined ? [] : await client.listTools();
      const prompts = offers.prompts === undefined ? undefined : (await client.listPrompts().catch(() => [])).length;
      const resources = offers.resources === undefined ? undefined : (await client.listResources().catch(() => [])).length;
      return {
        state: 'connected',
        server: { name: client.server.serverInfo.name, version: client.server.serverInfo.version, protocol: client.server.protocolVersion },
        tools: tools.slice(0, TEST_TOOLS).map((tool) => ({
          name: tool.name, ...(tool.title === undefined ? {} : { title: tool.title }), ...(tool.description === undefined ? {} : { description: tool.description.slice(0, 300) }),
          ...(tool.annotations?.readOnlyHint === undefined ? {} : { readOnly: tool.annotations.readOnlyHint }),
        })),
        toolCount: tools.length,
        ...(prompts === undefined ? {} : { prompts }), ...(resources === undefined ? {} : { resources }),
      };
    });
  } catch (error) {
    if (error instanceof LinkDown) {
      if (error.state === 'needs-auth' && perPerson) {
        return { state: 'needs-auth', tools: [], toolCount: 0, problem: 'It answers, and asks for a sign-in: each person signs in to it on the MCP sign-ins page. That is as it should be.' };
      }
      return { state: error.state === 'needs-auth' ? 'needs-auth' : error.state === 'failed' ? 'failed' : 'unreachable', tools: [], toolCount: 0, problem: error.message };
    }
    if (error instanceof McpError) { return { state: 'failed', tools: [], toolCount: 0, problem: `The server answered with an error: ${error.message}` }; }
    return { state: 'failed', tools: [], toolCount: 0, problem: messageOf(error) };
  } finally {
    await link.close();
  }
}
