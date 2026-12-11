/**
 * The real driver: Claude Code through the Claude Agent SDK. A live session is one `query()` with streaming input (a
 * queue the fleet pushes messages into), so it takes messages, interrupts and mode switches while it runs. The SDK's
 * callbacks become the fleet's requests: `canUseTool` (the `AskUserQuestion` tool is a question, every other tool a
 * permit), `onElicitation` (an MCP server's form or sign-in link) and `onUserDialog` (only the kinds the settings name;
 * any other is answered `cancelled`). Its messages become `DriverEvent`s. Transcripts and the session list are read a
 * page at a time from Claude's own store; importables come from a session opened only to ask what it sees.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  getSessionInfo, getSessionMessages, getSubagentMessages, listSessions, query,
  type AccountInfo, type CanUseTool, type McpHttpServerConfig, type McpServerStatus, type ModelInfo, type McpServerStatusConfig, type OnElicitation, type OnUserDialog, type Options, type PermissionResult, type Query, type SDKMessage, type SDKSessionInfo, type SDKUserMessage, type SessionMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { isJsonObject, jsonOf, type JsonObject } from '@fnloom/core';
import { McpServerConfig } from '@fnloom/system-mcp/servers';
import { z } from 'zod';
import type { ClaudeAccountValue } from '../shared/config.ts';
import { ClaudeSessionId, type ClaudeTask, type ClaudeTaskKind, type ClaudeTranscriptItem } from '../shared/session.ts';
import { g, wireType } from '@fnloom/sdk';
import { sliceOf, type ClaudeDriver, type DriverEvent, type DriverOpen, type DriverPage, type FoundImportable, type HubMcpAccess, type LiveSession, type SessionListener, type StoredSession, type TaskChange, type TranscriptRequest, type TranscriptSlice } from './driver.ts';
import { AskUserQuestionInput, askUserQuestionForm, elicitationForm } from './questions.ts';
import { itemsOf, toolLine } from './transcript.ts';

/** How Claude Code signs in, in words, from what its account says. */
function signInWords(account: AccountInfo): string | undefined {
  const provider = account.apiProvider;
  if (provider !== undefined && provider !== 'firstParty') {
    const names: Record<string, string> = { bedrock: 'Amazon Bedrock', vertex: 'Google Vertex AI', foundry: 'Microsoft Foundry', gateway: 'a company gateway', anthropicAws: 'Anthropic on AWS', anthropicGoogleCloud: 'Anthropic on Google Cloud', mantle: 'Mantle' };
    return names[provider] ?? provider;
  }
  if (account.apiKeySource !== undefined && account.apiKeySource !== 'none') { return `an API key (${account.apiKeySource})`; }
  if (account.subscriptionType !== undefined) { return `claude.ai (${account.subscriptionType})`; }
  if (account.tokenSource !== undefined && account.tokenSource !== 'none') { return 'claude.ai'; }
  return undefined;
}

/** Claude Code's account and models as the config page's check says them. */
export function accountOf(account: AccountInfo, models: readonly ModelInfo[]): ClaudeAccountValue {
  const how = signInWords(account);
  const signedIn = how !== undefined || account.email !== undefined;
  return {
    runs: true, signedIn,
    ...(account.email === undefined ? {} : { email: account.email }),
    ...(account.organization === undefined ? {} : { organization: account.organization }),
    ...(how === undefined ? {} : { how }),
    models: models.map((model) => ({ value: model.value, name: model.displayName, ...(model.description === '' ? {} : { about: model.description }) })),
    ...(signedIn ? {} : { problem: 'Claude Code runs, but isn’t signed in: run `claude` once on this machine and sign in, or give it an ANTHROPIC_API_KEY.' }),
  };
}

/** The driver's tunables. */
export interface AgentSdkOptions {
  /** The Claude Code executable; absent, the SDK's bundled one. */
  readonly executable?: string | undefined;
  /** The dialog kinds answered with a form. */
  readonly dialogKinds: readonly string[];
  /** The longest text a transcript item carries. */
  readonly textMax: number;
  /** The environment Claude Code runs with (`sessionEnv`): never all of this process's, which holds the harness's keys. */
  readonly env: Readonly<Record<string, string>>;
}

/** A queue of user messages the SDK reads as its streaming input; `end` finishes it. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  readonly #items: SDKUserMessage[] = [];
  #wake: (() => void) | undefined;
  #ended = false;

  push(text: string): void {
    this.#items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
    this.#wake?.();
  }

  end(): void {
    this.#ended = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const next = this.#items.shift();
      if (next !== undefined) { yield next; continue; }
      if (this.#ended) { return; }
      await new Promise<void>((resolve) => { this.#wake = resolve; });
      this.#wake = undefined;
    }
  }
}

/** A task type the SDK names, as the harness's kind. */
function taskKind(type: string | undefined, subagent: string | undefined): ClaudeTaskKind {
  const t = type ?? '';
  if (t.includes('workflow')) { return 'workflow'; }
  if (t.includes('monitor')) { return 'monitor'; }
  if (t.includes('bash') || t.includes('shell')) { return 'shell'; }
  if (t.includes('agent') || subagent !== undefined) { return 'agent'; }
  return 'other';
}

/** A finished task's status, as the harness says it. */
function endedStatus(status: string): ClaudeTask['status'] {
  return status === 'completed' ? 'done' : status === 'failed' ? 'failed' : status === 'killed' || status === 'stopped' ? 'stopped' : 'running';
}

/** A task message as a change to one of the session's tasks; other system messages say nothing the fleet keeps. */
function taskChangeOf(message: Extract<SDKMessage, { type: 'system' }>): TaskChange | undefined {
  if (message.subtype === 'task_started') {
    const name = message.workflow_name ?? message.subagent_type;
    return {
      id: message.task_id, kind: taskKind(message.task_type, message.subagent_type), description: message.description, status: 'running',
      ...(name === undefined ? {} : { name }), ...(message.parent_task_id === undefined ? {} : { parent: message.parent_task_id }),
    };
  }
  if (message.subtype === 'task_progress') {
    return { id: message.task_id, description: message.description, progress: message.summary ?? (message.last_tool_name === undefined ? message.description : `${message.last_tool_name}…`) };
  }
  if (message.subtype === 'task_updated') {
    return {
      id: message.task_id,
      ...(message.patch.status === undefined ? {} : { status: endedStatus(message.patch.status) }),
      ...(message.patch.description === undefined ? {} : { description: message.patch.description }),
      ...(message.patch.error === undefined ? {} : { progress: message.patch.error }),
    };
  }
  if (message.subtype === 'task_notification') { return { id: message.task_id, status: endedStatus(message.status), progress: message.summary }; }
  return undefined;
}

/** An SDK message as the fleet's events (most messages say nothing the fleet keeps). */
export function eventsOf(message: SDKMessage): DriverEvent[] {
  if (message.type === 'assistant') {
    return message.message.content.flatMap((block): DriverEvent[] => {
      if (block.type === 'text' && message.parent_tool_use_id === null) { return [{ type: 'text', text: block.text }]; }
      if (block.type === 'tool_use') { return [{ type: 'tool', tool: block.name, line: toolLine(block.name, block.input) }]; }
      return [];
    });
  }
  if (message.type === 'result') {
    return [message.subtype === 'success'
      ? { type: 'result', ok: !message.is_error, text: message.result, costUsd: message.total_cost_usd, turns: message.num_turns }
      : { type: 'result', ok: false, text: message.errors.join('\n') || message.subtype, costUsd: message.total_cost_usd, turns: message.num_turns }];
  }
  if (message.type === 'system') {
    const change = taskChangeOf(message);
    return change === undefined ? [] : [{ type: 'task', change }];
  }
  return [];
}

/** A tool input as JSON (the SDK gives a plain object). */
function inputOf(input: Record<string, unknown>): JsonObject {
  const json = jsonOf(input);
  return isJsonObject(json) ? json : {};
}

/** The callbacks of one session, answering through the fleet's listener. */
function callbacks(listener: SessionListener, dialogKinds: readonly string[]): Pick<Options, 'canUseTool' | 'onElicitation' | 'onUserDialog' | 'supportedDialogKinds'> {
  const canUseTool: CanUseTool = async (tool, input, options): Promise<PermissionResult> => {
    const asked = tool === 'AskUserQuestion' ? AskUserQuestionInput.safeParse(input) : undefined;
    if (asked?.success === true) {
      const form = askUserQuestionForm(asked.data);
      const reply = await listener.question({ from: 'question', title: form.title, text: form.text, form: form.form }, options.signal);
      const answers = 'answer' in reply ? form.answer(reply.answer) : undefined;
      if (answers === undefined) { return { behavior: 'deny', message: 'declined' in reply ? `The person did not answer: ${reply.declined}` : 'The answer did not fit the question.' }; }
      return { behavior: 'allow', updatedInput: { ...input, answers } };
    }
    const suggestions = options.suggestions ?? [];
    const decision = await listener.permit({ tool, input: inputOf(input), reason: options.decisionReason, canAlways: suggestions.length > 0 }, options.signal);
    return decision.allow
      ? { behavior: 'allow', updatedInput: input, ...(decision.always ? { updatedPermissions: suggestions } : {}) }
      : { behavior: 'deny', message: decision.reason };
  };
  const onElicitation: OnElicitation = async (request, options) => {
    if (request.mode === 'url') {
      const text = `${request.message}\n\nOpen ${request.url ?? 'the link'} to continue, then approve.`;
      const reply = await listener.question({ from: 'elicitation', title: `${request.serverName} asks you to sign in`, text }, options.signal);
      return 'answer' in reply ? { action: 'accept' } : { action: 'decline' };
    }
    const form = elicitationForm(request.serverName, request.message, request.requestedSchema);
    const reply = await listener.question({ from: 'elicitation', title: form.title, text: form.text, form: form.form }, options.signal);
    const content = 'answer' in reply ? form.answer(reply.answer) : undefined;
    return content === undefined ? { action: 'decline' } : { action: 'accept', content };
  };
  const onUserDialog: OnUserDialog = async (request, options) => {
    if (!dialogKinds.includes(request.dialogKind)) { return { behavior: 'cancelled' }; }
    const reply = await listener.question({
      from: 'dialog', title: `Claude asks (${request.dialogKind})`, text: `\`\`\`json\n${JSON.stringify(request.payload, null, 2)}\n\`\`\``, form: wireType(g.any()),
    }, options.signal);
    return 'answer' in reply ? { behavior: 'completed', result: reply.answer } : { behavior: 'cancelled' };
  };
  return { canUseTool, onElicitation, ...(dialogKinds.length === 0 ? {} : { onUserDialog, supportedDialogKinds: [...dialogKinds] }) };
}

/** A stored session as the driver gives it; one with a malformed id is skipped. */
function storedOf(info: SDKSessionInfo): StoredSession[] {
  const id = ClaudeSessionId.safeParse(info.sessionId);
  if (!id.success) { return []; }
  return [{ session: id.data, folder: info.cwd, title: info.customTitle ?? info.summary, updatedAt: info.lastModified, branch: info.gitBranch }];
}

/** Where a file of a skill, command or agent is, project first, then the person's own. */
function found(folder: string, ...parts: string[]): { scope: 'project' | 'user'; path: string } | undefined {
  const project = join(folder, '.claude', ...parts);
  if (existsSync(project)) { return { scope: 'project', path: project }; }
  const user = join(homedir(), '.claude', ...parts);
  return existsSync(user) ? { scope: 'user', path: user } : undefined;
}

/** A Markdown file's body, without its YAML header. */
export function bodyOf(text: string): string {
  const header = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return (header === null ? text : text.slice(header[0].length)).trim();
}

/** An MCP server Claude has configured, as an `mcp` instance's config; `undefined` for one only Claude can reach. */
export function mcpConfigOf(status: McpServerStatus): McpServerConfig | undefined {
  const config = status.config;
  if (config === undefined) { return undefined; }
  if (config.type === undefined || config.type === 'stdio') {
    return McpServerConfig.parse({ label: status.name, transport: { type: 'stdio', command: config.command, args: config.args ?? [], ...(config.env === undefined ? {} : { env: config.env }) } });
  }
  if (config.type === 'http' || config.type === 'sse') {
    const headers = config.headers ?? {};
    const names = Object.keys(headers);
    return McpServerConfig.parse({
      label: status.name, transport: { type: config.type, url: config.url },
      auth: names.length === 0 ? { kind: 'none' } : { kind: 'headers', per: 'shared', names, values: headers },
    });
  }
  return undefined;
}

/** A Markdown file's `description:` in its YAML header, or empty. */
function descriptionOf(text: string): string {
  const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  return (/^description:\s*(.*)$/m.exec(header)?.[1] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
}

/** A folder's `.mcp.json`, as far as an import reads it: each server's command or address (never started). */
const ProjectMcpFile = z.object({
  mcpServers: z.record(z.string(), z.union([
    z.object({ type: z.literal('stdio').optional(), command: z.string().min(1), args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional() }),
    z.object({ type: z.literal('http'), url: z.string(), headers: z.record(z.string(), z.string()).optional() }),
    z.object({ type: z.literal('sse'), url: z.string(), headers: z.record(z.string(), z.string()).optional() }),
  ])).default({}),
});

/** The `.md` files (or, `nested`, the folders holding `file`) under a folder, by name; none when it is missing. */
async function namedFiles(dir: string, nested?: string): Promise<{ readonly name: string; readonly path: string }[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.flatMap((entry) => {
    if (nested !== undefined) { return entry.isDirectory() && existsSync(join(dir, entry.name, nested)) ? [{ name: entry.name, path: join(dir, entry.name, nested) }] : []; }
    return entry.isFile() && entry.name.endsWith('.md') ? [{ name: entry.name.slice(0, -3), path: join(dir, entry.name) }] : [];
  });
}

/**
 * A folder's own agents, skills, commands and MCP servers (its `.claude/` and `.mcp.json`), read as files: the probe
 * session loads the person's own settings only, so a folder's settings, hooks and MCP servers never run to list them.
 */
export async function projectImportables(folder: string): Promise<FoundImportable[]> {
  const claudeDir = join(folder, '.claude');
  const described = async (files: readonly { readonly name: string; readonly path: string }[]) => Promise.all(files.map(async (file) => ({ name: file.name, description: descriptionOf(await readFile(file.path, 'utf8')) })));
  const agents = await described(await namedFiles(join(claudeDir, 'agents')));
  const skills = await described([...await namedFiles(join(claudeDir, 'skills'), 'SKILL.md'), ...await namedFiles(join(claudeDir, 'commands'))]);
  const mcpText = await readFile(join(folder, '.mcp.json'), 'utf8').catch(() => undefined);
  const mcp = mcpText === undefined ? undefined : ProjectMcpFile.safeParse(parsedJson(mcpText));
  const servers = mcp?.success === true ? Object.entries(mcp.data.mcpServers) : [];
  return [
    ...agents.map((agent): FoundImportable => ({ kind: 'agent', name: agent.name, description: agent.description, scope: 'project', folder })),
    ...skills.map((skill): FoundImportable => ({ kind: 'skill', name: skill.name, description: skill.description, scope: 'project', folder })),
    ...servers.flatMap(([name, given]): FoundImportable[] => {
      const config: McpServerStatusConfig = given.type === 'http' || given.type === 'sse'
        ? { type: given.type, url: given.url, ...(given.headers === undefined ? {} : { headers: given.headers }) }
        : { type: 'stdio', command: given.command, args: given.args ?? [], ...(given.env === undefined ? {} : { env: given.env }) };
      const server = mcpConfigOf({ name, status: 'pending', config, scope: 'project' });
      return server === undefined ? [] : [{ kind: 'mcp-server', name, description: name, scope: 'project', server, folder }];
    }),
  ];
}

/** A file's JSON, or `undefined` when it isn't JSON. */
function parsedJson(text: string): unknown {
  try { const value: unknown = JSON.parse(text); return value; } catch { return undefined; }
}

/** Claude's scope words, as an importable MCP server's. */
function mcpScope(scope: string | undefined): 'user' | 'project' | 'local' | 'plugin' {
  return scope === 'user' || scope === 'project' || scope === 'local' ? scope : 'plugin';
}

/** Claude Code through the Agent SDK. */
/** The name a session knows the hub MCP by (its tools are `mcp__harness__…`). */
export const HUB_MCP_SERVER = 'harness';

/** The hub MCP as a session's HTTP MCP server: its address, with the session's token as a bearer token. */
export function hubMcpServer(access: HubMcpAccess): McpHttpServerConfig {
  return { type: 'http', url: access.url, headers: { Authorization: `Bearer ${access.token}` } };
}

export class AgentSdkDriver implements ClaudeDriver {
  readonly #options: AgentSdkOptions;

  constructor(options: AgentSdkOptions) {
    this.#options = options;
  }

  #base(folder: string): Options {
    return {
      cwd: folder,
      // the SDK gives Claude Code all of process.env unless told: a session's Bash would see every key the harness holds
      env: { ...this.#options.env },
      settingSources: ['user', 'project', 'local'],
      ...(this.#options.executable === undefined ? {} : { pathToClaudeCodeExecutable: this.#options.executable }),
    };
  }

  open(open: DriverOpen, listener: SessionListener): LiveSession {
    const input = new InputQueue();
    const live: Query = query({
      prompt: input,
      options: {
        ...this.#base(open.folder),
        ...(open.resume ? { resume: open.session } : { sessionId: open.session }),
        permissionMode: open.permissionMode,
        ...(open.model === undefined ? {} : { model: open.model }),
        ...(open.agent === undefined ? {} : { agent: open.agent }),
        ...(open.hubMcp === undefined ? {} : { mcpServers: { [HUB_MCP_SERVER]: hubMcpServer(open.hubMcp) } }),
        ...callbacks(listener, this.#options.dialogKinds),
      },
    });
    void (async () => {
      try {
        for await (const message of live) {
          for (const event of eventsOf(message)) { listener.event(event); }
        }
        listener.event({ type: 'ended' });
      } catch (error) {
        listener.event({ type: 'ended', problem: error instanceof Error ? error.message : String(error) });
      }
    })();
    return {
      send: (text) => { input.push(text); },
      interrupt: async () => { await live.interrupt(); },
      setMode: (mode) => live.setPermissionMode(mode),
      // naming the server replaces it: it reconnects with the fresh token
      setHubMcp: async (access) => {
        const result = await live.setMcpServers({ [HUB_MCP_SERVER]: hubMcpServer(access) });
        const problem = result.errors[HUB_MCP_SERVER];
        if (problem !== undefined) { throw new Error(`The hub MCP didn't reconnect: ${problem}`); }
      },
      close: () => { input.end(); live.close(); },
    };
  }

  async sessions(request: { readonly folder?: string | undefined; readonly offset: number; readonly limit: number }): Promise<DriverPage<StoredSession>> {
    const infos = await listSessions({ ...(request.folder === undefined ? {} : { dir: request.folder }), offset: request.offset, limit: request.limit + 1 });
    return { items: infos.slice(0, request.limit).flatMap(storedOf), more: infos.length > request.limit };
  }

  async session(session: ClaudeSessionId): Promise<StoredSession | undefined> {
    const info = await getSessionInfo(session);
    return info === undefined ? undefined : storedOf(info)[0];
  }

  async transcript(request: TranscriptRequest): Promise<TranscriptSlice> {
    const dir = request.folder === undefined ? {} : { dir: request.folder };
    const read = (options: { dir?: string; offset?: number; limit?: number }): Promise<SessionMessage[]> => (
      request.agent === undefined ? getSessionMessages(request.session, options) : getSubagentMessages(request.session, request.agent, options)
    );
    const itemsOfAll = (messages: readonly SessionMessage[]): ClaudeTranscriptItem[] => messages.flatMap((message) => itemsOf(message, this.#options.textMax));
    if (!request.fromEnd) {
      const messages = await read({ ...dir, offset: request.offset, limit: request.limit + 1 });
      const page = messages.slice(0, request.limit);
      return { items: itemsOfAll(page), offset: request.offset, end: request.offset + page.length, more: messages.length > request.limit };
    }
    // the SDK has no count and pages only from the start (it parses the whole file for any page): read it all, then slice
    const messages = await read(dir);
    const { start, end } = sliceOf(messages.length, request);
    return { items: itemsOfAll(messages.slice(start, end)), offset: start, end, more: end < messages.length };
  }

  async importables(folder: string): Promise<FoundImportable[]> {
    // a session that is never sent a message: it starts, says what it sees, and is closed without a model call
    const input = new InputQueue();
    // the person's own settings only: a folder's settings, hooks and .mcp.json are its files to read, never to run
    const probe = query({ prompt: input, options: { ...this.#base(folder), settingSources: ['user'], persistSession: false } });
    try {
      const [agents, commands, servers] = await Promise.all([probe.supportedAgents(), probe.supportedCommands(), probe.mcpServerStatus()]);
      const scoped = (name: string, ...parts: string[]) => (name.includes(':') ? { scope: 'plugin' as const } : found(folder, ...parts));
      const project = await projectImportables(folder);
      const listed = new Set(project.map((item) => `${item.kind}:${item.name}`));
      const fromProbe: FoundImportable[] = [
        ...agents.flatMap((agent): FoundImportable[] => {
          const where = scoped(agent.name, 'agents', `${agent.name}.md`);
          return where === undefined ? [] : [{ kind: 'agent', name: agent.name, description: agent.description, scope: where.scope, ...(where.scope === 'project' ? { folder } : {}) }];
        }),
        ...commands.filter((command) => command.builtin !== true).flatMap((command): FoundImportable[] => {
          const where = scoped(command.name, 'skills', command.name, 'SKILL.md') ?? found(folder, 'commands', `${command.name}.md`);
          return where === undefined ? [] : [{ kind: 'skill', name: command.name, description: command.description, scope: where.scope, ...(where.scope === 'project' ? { folder } : {}) }];
        }),
        ...servers.flatMap((status): FoundImportable[] => {
          const server = mcpConfigOf(status);
          const scope = mcpScope(status.scope);
          return server === undefined ? [] : [{ kind: 'mcp-server', name: status.name, description: status.serverInfo === undefined ? status.name : `${status.serverInfo.name} ${status.serverInfo.version}`, scope, server, ...(scope === 'project' || scope === 'local' ? { folder } : {}) }];
        }),
      ];
      return [...project, ...fromProbe.filter((item) => !listed.has(`${item.kind}:${item.name}`))];
    } finally {
      input.end();
      probe.close();
    }
  }

  async account(): Promise<ClaudeAccountValue> {
    // like the importables probe: a session never sent a message, in the home folder, with the person's own settings
    const input = new InputQueue();
    const probe = query({ prompt: input, options: { ...this.#base(homedir()), settingSources: ['user'], persistSession: false } });
    try {
      const [account, models] = await Promise.all([probe.accountInfo(), probe.supportedModels()]);
      return accountOf(account, models);
    } finally {
      input.end();
      probe.close();
    }
  }

  async skillText(name: string, folder: string): Promise<string | undefined> {
    const where = found(folder, 'skills', name, 'SKILL.md') ?? found(folder, 'commands', `${name}.md`);
    return where === undefined ? undefined : bodyOf(await readFile(where.path, 'utf8'));
  }
}
