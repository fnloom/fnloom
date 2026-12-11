/**
 * One MCP server's config page's logic (`McpConfig.vue`), over the servers page's draft (`McpServerDraft`, in
 * `logic.ts`): the value the page hands back (its kept secrets as `SECRET_KEPT`), a kept secret as the config kit's
 * secret field sees it and back, the problems people must fix before saving (in their words, by config path), and
 * what Test connection found, in words.
 */
import { SECRET_KEPT, type Json, type JsonObject } from '@fnloom/core';
import { withValueAt, type AuthDraft, type AuthSecret, type PairRow } from '@fnloom/sdk/client-ui/state';
import type { CheckOutcome, ConfigOption, ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { ServerTest } from '../shared/shapes.ts';
import { mcpServerCandidate, mcpServerConfig, mcpServerDraft, readMcpServer, type McpServerDraft } from './logic.ts';

/** The value a draft hands to the page: its config, each kept secret as `SECRET_KEPT` (which keeps it). */
export function draftValue(draft: McpServerDraft): JsonObject {
  const { candidate, kept } = mcpServerCandidate(draft);
  return kept.reduce((config, path) => withValueAt(config, path, SECRET_KEPT), candidate);
}

/** A sign-in secret as the secret field shows it: `SECRET_KEPT` while kept and nothing new typed. */
export function secretOf(auth: AuthDraft, field: 'token' | 'clientSecret'): string {
  const typed = auth[field];
  return typed === '' && auth.kept.includes(field) ? SECRET_KEPT : typed;
}

/** A sign-in with a secret field's new value: `SECRET_KEPT` keeps the saved one; anything else (blank too) is typed. */
export function withSecret(auth: AuthDraft, field: 'token' | 'clientSecret', value: string | undefined): AuthDraft {
  const others = auth.kept.filter((kept) => kept !== field);
  if (value === SECRET_KEPT) { return { ...auth, [field]: '', kept: [...others, field] }; }
  return { ...auth, [field]: value ?? '', kept: others };
}

/** How the hub reaches the server, in words. */
export const TRANSPORT_OPTIONS: readonly ConfigOption[] = [
  { value: 'http', label: 'A web address', about: 'The server answers at a URL (Streamable HTTP). Most hosted MCP servers: Linear, Notion, GitHub’s own.' },
  { value: 'stdio', label: 'A command on this machine', about: 'fnloom starts a program on the machine the MCP system runs on, such as npx @modelcontextprotocol/server-github.' },
  { value: 'sse', label: 'An older web address (SSE)', about: 'For servers that still use HTTP + SSE (the 2024 transport). Use “A web address” unless its docs say SSE.' },
];

/** How it signs in, in words. */
export const AUTH_OPTIONS: readonly ConfigOption[] = [
  { value: 'none', label: 'No sign-in', about: 'Anyone who can reach it may use it.' },
  { value: 'oauth', label: 'Sign in with a browser', about: 'OAuth: people sign in on the service’s own page; fnloom keeps and renews the tokens. Most hosted servers.' },
  { value: 'bearer', label: 'A token', about: 'An API token or key, sent as “Authorization: Bearer …”.' },
  { value: 'headers', label: 'Headers', about: 'Values sent in named headers, such as an API key in X-Api-Key.' },
];

/** Whose sign-in calls use, in words. */
export const PER_OPTIONS: readonly ConfigOption[] = [
  { value: 'shared', label: 'One for everyone', about: 'One sign-in that every chat uses.' },
  { value: 'person', label: 'Each person their own', about: 'Each person signs in on the MCP sign-ins page; tools act as them.' },
];

/** Which calls wait for approval, in words. */
export const APPROVAL_OPTIONS: readonly ConfigOption[] = [
  { value: 'writes', label: 'Ask before changes', about: 'Tools that change things wait for a yes; reading runs at once (only when you trust its read-only marks, below).' },
  { value: 'always', label: 'Ask before every call', about: 'Every tool call waits for a yes. The safest for a server you don’t know.' },
  { value: 'never', label: 'Never ask', about: 'Every call runs at once. Only for a server you trust completely.' },
];

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u;

/** Whether text is an http(s) URL. */
function isUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Rows' names that aren't allowed, and values typed with no name. */
function rowProblem(rows: readonly PairRow[], valid: RegExp, what: string): string | undefined {
  const bad = rows.find((row) => row.name.trim() !== '' && !valid.test(row.name.trim()));
  if (bad !== undefined) { return `“${bad.name}” can’t be ${what}: letters, digits and _ only${what === 'a header name' ? ', or -' : ''}.`; }
  if (rows.some((row) => row.name.trim() === '' && row.value !== '')) { return `Give every value its ${what}.`; }
  return undefined;
}

/**
 * The problems to fix before saving, by config path, in words: a name, a web address or a command, the sign-in's
 * secret when it is shared and not kept, rows with names that can be used, and limits in range. The config type's own
 * problems are added for anything else.
 */
export function mcpProblems(draft: McpServerDraft): ConfigProblems {
  const out: Record<string, string[]> = {};
  const add = (path: string, line: string): void => { (out[path] ??= []).push(line); };
  if (draft.label.trim() === '') { add('label', 'Give it a name people will recognise (Linear, GitHub).'); }
  if (draft.transport === 'stdio') {
    if (draft.command.trim() === '') { add('transport.command', 'Type the command that starts it (npx, uvx, docker, or a program’s full path).'); }
    const env = draft.envKept ? undefined : rowProblem(draft.env, ENV_NAME, 'a variable name');
    if (env !== undefined) { add('transport.env', env); }
  } else if (draft.url.trim() === '') {
    add('transport.url', 'Type the address its docs give (https://mcp.example.com/mcp).');
  } else if (!isUrl(draft.url.trim())) {
    add('transport.url', 'An address starts with https:// (or http://), then the server.');
  }
  const auth = draft.auth;
  if (draft.transport !== 'stdio' && auth.per === 'shared') {
    if (auth.kind === 'bearer' && auth.token.trim() === '' && !auth.kept.includes('token')) { add('auth.token', 'Paste the token, or choose “Each person their own”.'); }
    if (auth.kind === 'headers' && !auth.kept.includes('values') && auth.headers.some((row) => row.name.trim() !== '' && row.value === '')) { add('auth.values', 'Give each header its value.'); }
  }
  if (draft.transport !== 'stdio' && auth.kind === 'headers') {
    if (auth.headers.every((row) => row.name.trim() === '')) { add('auth.names', 'Name at least one header.'); }
    const bad = rowProblem(auth.headers, HEADER_NAME, 'a header name');
    if (bad !== undefined) { add('auth.names', bad); }
  }
  if (draft.transport !== 'stdio' && auth.kind === 'oauth' && auth.clientId.trim() === '' && auth.clientSecret.trim() !== '') { add('auth.clientId', 'A client secret goes with its client ID.'); }
  const maxTools = Number(draft.maxTools);
  if (draft.maxTools.trim() !== '' && (!Number.isInteger(maxTools) || maxTools < 1 || maxTools > 1000)) { add('maxTools', 'From 1 to 1000 tools.'); }
  const timeout = Number(draft.timeout);
  if (draft.timeout.trim() !== '' && (!Number.isFinite(timeout) || timeout < 1)) { add('timeout', 'At least one second.'); }
  // the config type's word on anything left
  const checked = mcpServerConfig(draft);
  if (!checked.ok) {
    for (const [path, line] of Object.entries(checked.problems)) {
      const covered = Object.keys(out).some((known) => known === path || known.startsWith(`${path}.`) || path.startsWith(`${known}.`));
      if (!covered) { add(path === '' ? 'config' : path, line); }
    }
  }
  return out;
}

/** What Test connection found, for its Check row. */
export function testOutcome(found: ServerTest): CheckOutcome {
  if (found.state === 'connected') {
    const extra = [
      found.prompts === undefined || found.prompts === 0 ? '' : `${String(found.prompts)} ${found.prompts === 1 ? 'prompt' : 'prompts'}`,
      found.resources === undefined || found.resources === 0 ? '' : `${String(found.resources)} ${found.resources === 1 ? 'resource' : 'resources'}`,
    ].filter((part) => part !== '');
    const about = found.server === undefined ? '' : `${found.server.name} ${found.server.version}`;
    return {
      ok: true, status: 'connected',
      title: `Connected: ${String(found.toolCount)} ${found.toolCount === 1 ? 'tool' : 'tools'}${extra.length === 0 ? '' : `, ${extra.join(' and ')}`}`,
      detail: [about, found.server === undefined ? '' : `MCP ${found.server.protocol}`].filter((part) => part !== '').join(' · '),
    };
  }
  if (found.state === 'needs-auth') { return { ok: false, status: 'needs-sign-in', title: 'It wants a sign-in', detail: found.problem }; }
  if (found.state === 'invalid') { return { ok: false, title: 'Not ready to test', detail: found.problem }; }
  return { ok: false, title: found.state === 'unreachable' ? 'It couldn’t be reached' : 'It didn’t connect', detail: found.problem };
}

/** A secret the hub keeps, by its sign-in field: for the header values' "kept" line. */
export function keeps(auth: AuthDraft, field: AuthSecret): boolean {
  return auth.kept.includes(field);
}

/** A string field of a JSON object, if it is one. */
function textAt(value: unknown, key: string): string | undefined {
  const found: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  return typeof found === 'string' ? found : undefined;
}

/**
 * The draft of a saved config, even one that doesn't fit its type (saved before a check, or by hand): the servers
 * page's draft when it reads, else each field that is there as it is, so the page shows what was saved and its
 * problems rather than an empty form.
 */
export function draftOf(value: Json | undefined): McpServerDraft {
  const read = mcpServerDraft(value);
  if (value === undefined || readMcpServer(value) !== undefined || typeof value !== 'object' || value === null || Array.isArray(value)) { return read; }
  const transport = value['transport'];
  const type = textAt(transport, 'type');
  const auth = value['auth'];
  const kind = textAt(auth, 'kind');
  const per = textAt(auth, 'per');
  const args: unknown = typeof transport === 'object' && transport !== null ? Reflect.get(transport, 'args') : undefined;
  const number = (key: string, scale = 1): string | undefined => (typeof value[key] === 'number' ? String(value[key] / scale) : undefined);
  const flag = (key: string): boolean | undefined => (typeof value[key] === 'boolean' ? value[key] : undefined);
  const approval = textAt(value, 'approval');
  return {
    ...read,
    label: textAt(value, 'label') ?? read.label,
    description: textAt(value, 'description') ?? read.description,
    transport: type === 'http' || type === 'sse' || type === 'stdio' ? type : read.transport,
    url: textAt(transport, 'url') ?? read.url,
    command: textAt(transport, 'command') ?? read.command,
    args: Array.isArray(args) ? args.filter((arg): arg is string => typeof arg === 'string') : read.args,
    cwd: textAt(transport, 'cwd') ?? read.cwd,
    envKept: textAt(transport, 'env') === SECRET_KEPT || read.envKept,
    auth: {
      ...read.auth,
      ...(kind === 'none' || kind === 'bearer' || kind === 'headers' || kind === 'oauth' ? { kind } : {}),
      ...(per === 'shared' || per === 'person' ? { per } : {}),
      ...(textAt(auth, 'token') === SECRET_KEPT ? { kept: [...read.auth.kept.filter((field) => field !== 'token'), 'token' as const] } : {}),
    },
    approval: approval === 'writes' || approval === 'always' || approval === 'never' ? approval : read.approval,
    trusted: flag('trusted') ?? read.trusted,
    prompts: flag('prompts') ?? read.prompts,
    resources: flag('resources') ?? read.resources,
    maxTools: number('maxTools') ?? read.maxTools,
    timeout: number('timeout', 1000) ?? read.timeout,
  };
}
