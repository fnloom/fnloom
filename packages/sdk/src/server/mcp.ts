/**
 * A system as an MCP server, with no extra code, served by `@ayepi/mcp` over stdio or Streamable HTTP:
 *
 * - its native fns the LLM may see are MCP tools, each named by its model name (`fs__read`, core's `modelFnName`: the
 *   one name a chat model sees too). `McpFace` is the `McpToolSource`: a tool's input
 *   schema is the fn's args as gin's value schema with every field's docs, as JSON schema; fns added or removed at
 *   runtime change the list, and clients hear `notifications/tools/list_changed`.
 * - its resources, when it serves any, are MCP resources (`McpResources`): roots and their children, a URI template
 *   per root, reads, and subscriptions when it can watch.
 * - its `/commands` are MCP prompts (`McpPrompts`), filled exactly as the hub fills them.
 *
 * Tool calls run here, as local runs on behalf of the MCP client: args and results are checked as usual, but nothing
 * goes through the hub's queue, so a fn whose run calls other fns, the hub's LLM or session state needs the hub link.
 * A client that asks for progress hears the run's (`ctx.progress`) as `notifications/progress`; a client that takes
 * elicitation fills a fn's form (`ctx.form()`, when the form is a flat object of plain fields) as an MCP elicitation,
 * and declining it cancels the run.
 */
import { createServer, type Server as HttpServer } from 'node:http';
import { createInterface } from 'node:readline';
import { createRequestListener } from '@ayepi/node';
import {
  errorResult, mcpHttp, mcpSourceServer, serveStdio, textResult,
  type McpCaller, type McpHttpHandler, type McpServer, type McpTool, type McpToolResult, type McpToolSource,
} from '@ayepi/mcp';
import { LENIENT } from '@aeye/schema';
import { ginBundle, Json, MAIN_INSTANCE, mcpProgress, mergeProgress, mintId, modelFnName, qualify, type ProgressWire, type RunRequest } from '@fnloom/core';
import type { AnyFnDef } from '../fn.ts';
import type { GinType } from '../gin.ts';
import type { McpServe } from './index.ts';
import { MCP_ACTOR, mcpAsker } from './mcp-caller.ts';
import { McpPrompts, type ContextTexts } from './mcp-prompts.ts';
import { McpResources } from './mcp-resources.ts';
import { ActiveRun, type RunEnvironment } from './run.ts';
import type { SystemTable } from './table.ts';
import { messageOf, problemsText } from './wire.ts';

/** How long an MCP call may run, and the largest HTTP request body in bytes (from the SDK's env slice). */
export interface McpLimits {
  readonly timeout: number;
  readonly maxBody: number;
}

/** The JSON Schema types an MCP elicitation form may hold in its fields. */
const FORM_FIELD_TYPES: ReadonlySet<unknown> = new Set(['string', 'number', 'integer', 'boolean']);

/**
 * A form type's JSON Schema, when MCP elicitation can carry it: an object whose fields are plain strings, numbers,
 * integers or booleans (enums included). `undefined` for any other form.
 */
export function elicitationSchema(type: GinType): Record<string, unknown> | undefined {
  const schema: unknown = ginBundle(type, { includeDocs: 'all' }).bind(type.registry).render(LENIENT).jsonSchema;
  if (typeof schema !== 'object' || schema === null || !('type' in schema) || schema.type !== 'object') { return undefined; }
  const properties = 'properties' in schema && typeof schema.properties === 'object' && schema.properties !== null ? Object.values(schema.properties) : [];
  const plain = properties.every((field: unknown) => typeof field === 'object' && field !== null && 'type' in field && FORM_FIELD_TYPES.has(field.type));
  return plain ? { ...schema } : undefined;
}

/** A fn offered as a tool. */
interface Offered {
  readonly tool: McpTool;
  readonly local: string;
}

/** The system's native fns as MCP tools, with its resources and commands beside them, and the server and transport that offer them. */
export class McpFace implements McpToolSource {
  readonly #table: SystemTable;
  readonly #env: RunEnvironment;
  /** How long an MCP call may run, and the largest HTTP request body. */
  readonly #limits: McpLimits;
  readonly #server: McpServer;
  #http: { readonly server: HttpServer; readonly handler: McpHttpHandler } | undefined;
  /** The tools for the fns as they were last built, rebuilt when a fn is added, removed or replaced. */
  #offered: { readonly fns: ReadonlyArray<readonly [string, AnyFnDef]>; readonly byTool: ReadonlyMap<string, Offered> } | undefined;

  /** `contexts` fills the system's commands as prompts (the system runtime). */
  constructor(table: SystemTable, env: RunEnvironment, version: string, limits: McpLimits, contexts: ContextTexts) {
    this.#table = table;
    this.#env = env;
    this.#limits = limits;
    const provider = table.impl.resources;
    const prompts = new McpPrompts(table.contract.defs.context, contexts, () => mcpAsker(env.now()));
    this.#server = mcpSourceServer({
      tools: this,
      ...(provider === undefined ? {} : { resources: McpResources.of(provider, env.content) }),
      ...(prompts.empty ? {} : { prompts }),
    }, { serverInfo: { name: table.contract.name, version }, instructions: table.contract.description });
  }

  /** The MCP server (JSON-RPC: `initialize`, `ping`, `tools/*`, and `resources/*` and `prompts/*` when the system has them). */
  get server(): McpServer {
    return this.#server;
  }

  /** The tools offered now. */
  tools(): McpTool[] {
    return [...this.#current().values()].map((offered) => offered.tool);
  }

  /** Run the fn behind a tool; `undefined` when there is no such tool. */
  async call(name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal, caller?: McpCaller): Promise<McpToolResult | undefined> {
    const offered = this.#current().get(name);
    if (offered === undefined) { return undefined; }
    try {
      return textResult(JSON.stringify(await this.#run(offered, args, signal, caller)));
    } catch (error) {
      return errorResult(messageOf(error));
    }
  }

  /** Fns added or removed at runtime change the tool list. */
  onChange(listener: () => void): () => void {
    return this.#table.onChange(listener);
  }

  /** Serve over stdin/stdout or Streamable HTTP. Resolves once listening (stdio serves until stdin ends). */
  async serve(how: McpServe): Promise<void> {
    if ('stdio' in how) {
      const input = createInterface({ input: process.stdin });
      void serveStdio(this.#server, { input, output: { write: (line) => { process.stdout.write(`${line}\n`); } } })
        .catch((error: unknown) => { this.#env.log.error('mcp.stdio-failed', { error: messageOf(error) }); });
      return;
    }
    const handler = mcpHttp(this.#server, { maxBody: this.#limits.maxBody });
    const server = createServer(createRequestListener(handler));
    this.#http = { server, handler };
    await new Promise<void>((resolve) => { server.listen(how.http.port, how.http.host ?? '0.0.0.0', resolve); });
    this.#env.log.info('mcp.listening', { port: how.http.port });
  }

  async close(): Promise<void> {
    const http = this.#http;
    this.#http = undefined;
    this.#server.close();
    if (http === undefined) { return; }
    http.handler.close();
    http.server.closeAllConnections();
    await new Promise<void>((resolve) => { http.server.close(() => { resolve(); }); });
  }

  /** The tools by name for the fns as they are now. */
  #current(): ReadonlyMap<string, Offered> {
    const fns = this.#natives();
    const built = this.#offered;
    const same = built !== undefined && fns.length === built.fns.length && fns.every(([local, def], i) => {
      const was = built.fns[i];
      return was !== undefined && was[0] === local && was[1] === def;
    });
    if (same) { return built.byTool; }
    const byTool = new Map(fns.map(([local, def]): [string, Offered] => {
      // the one fn name: an MCP client sees the name a chat model does
      const name = modelFnName(qualify(this.#table.contract.name, local));
      // the args as code holds them (`LENIENT`): MCP clients send plain JSON, decoded by the fn's own type when called
      const inputSchema = ginBundle(def.args, { includeDocs: 'all' }).bind(def.args.registry).render(LENIENT).jsonSchema;
      return [name, { local, tool: { name, description: def.description, inputSchema } }];
    }));
    this.#offered = { fns, byTool };
    return byTool;
  }

  /** The native fns offered to MCP clients: every one the LLM may see. */
  #natives(): Array<readonly [string, AnyFnDef]> {
    const locals = [...Object.keys(this.#table.contract.defs.fns), ...this.#table.added().keys()];
    return locals.flatMap((local) => {
      const def = this.#table.fnDef(local);
      return def !== undefined && def.kind === 'native' && (def.visibility === 'llm' || def.visibility === 'both') ? [[local, def] as const] : [];
    });
  }

  /** Pass a run's progress to a client that asked for it, and its forms to one that takes elicitation. */
  #observe(run: ActiveRun, tool: McpTool, caller: McpCaller | undefined, signal: AbortSignal): void {
    const progress = caller?.progress;
    const elicit = caller?.elicit;
    let wire: ProgressWire | undefined;
    run.observe({
      ...(progress === undefined ? {} : {
        progress: (report) => {
          wire = mergeProgress(wire, report);
          const now = mcpProgress(wire);
          if (now !== undefined) { progress(now.progress, now.total, now.message); }
        },
      }),
      ...(elicit === undefined ? {} : {
        form: (type) => {
          const requestedSchema = elicitationSchema(type);
          if (requestedSchema === undefined) { return; }
          const message = `${tool.description ?? tool.name}: fill in the form to go on.`;
          void elicit({ message, requestedSchema }, signal).then((answer) => {
            if (answer.action === 'accept') { run.submit(Json.parse(answer.content ?? {})); } else { void run.control('cancel'); }
          }).catch((error: unknown) => {
            this.#env.log.warn('mcp.form-failed', { tool: tool.name, error: messageOf(error) });
            void run.control('cancel');
          });
        },
      }),
    });
  }

  /**
   * Run a fn locally for an MCP client; a client that goes away cancels it. Its progress goes to a client that asked
   * for it, and its form to a client that takes elicitation.
   */
  async #run({ local, tool }: Offered, args: unknown, signal: AbortSignal, caller: McpCaller | undefined): Promise<Json> {
    const target = this.#table.target(local, 'native');
    if (typeof target === 'string') { throw new Error(target); }
    const now = this.#env.now();
    const config = this.#env.currentConfig();
    if (config === undefined) { throw new Error('This system has no valid config yet.'); }
    const { user, time } = mcpAsker(now);
    const request: RunRequest = {
      run: {
        id: mintId('run'),
        fn: qualify(this.#table.contract.name, local),
        turn: mintId('turn'),
        user,
        time,
        system: { name: this.#table.contract.name, instance: MAIN_INSTANCE, boot: 'mcp' },
        caller: MCP_ACTOR,
        attempt: 1,
        priority: 'interactive',
      },
      fn: local,
      kind: 'native',
      args: Json.parse(args),
      budget: { cost: 0, time: this.#limits.timeout, limitedBy: 'mcp' },
      handlers: [],
      deadline: now + this.#limits.timeout,
      configVersion: config,
    };
    const run = new ActiveRun(request, target, this.#env);
    this.#observe(run, tool, caller, signal);
    const cancel = (): void => { void run.control('cancel'); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const outcome = await run.outcome();
      switch (outcome.status) {
        case 'done': return outcome.result;
        case 'invalid-input': throw new Error(`The input was refused: ${problemsText(outcome.invalid)}`);
        case 'failed': throw new Error(outcome.error.message);
        case 'paused': throw new Error('The fn paused; MCP calls cannot be resumed.');
        case 'cancelled': throw new Error('The fn was cancelled.');
      }
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
}
