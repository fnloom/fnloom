/**
 * The MCP system's contract (`shared/`): the harness as an MCP client. Every MCP server a person adds is an instance
 * of this system (config `McpServerConfig`, in `servers.ts`: stdio, HTTP or SSE; auth none, bearer, headers or OAuth, shared or
 * per person). The instance mirrors the server into the hub while it runs: each tool is a fn of kind `mcp/tool`
 * (`<instance>_<tool>`, run on that instance), each prompt a context item with a `/command`, each resource a hub
 * resource under `mcp://<instance>/`. Lists are mirrored again when the server says they changed; nothing is removed
 * when a server is down, so its fns stay and fail plainly until it is back. A question the server asks during a call
 * (an MCP elicitation) becomes a form on an approval card (`answer_elicitation`).
 *
 * Its client draws the MCP servers admin page (`/admin/s/mcp/servers`: the list, adding one, and one server's
 * overview, tools, prompts and settings), in the admin nav's Systems group while the system is live.
 */
import { ConnectDecl } from '@fnloom/core';
import { MCP_CONFIG_SECRETS, MCP_SYSTEM, McpServerConfig, McpServerStatus, McpToolSpec } from './servers.ts';
import { action, fn, g, ginAs, kind, system, wireType } from '@fnloom/sdk';
import { ElicitationReply, ElicitationSent, ServerOp, ServerTarget, ServerTest, ServerTestArgs, ToolOutput } from './shapes.ts';
import { mcpEvents } from './events.ts';

export * from './shapes.ts';
export * from './servers.ts';

/** The admin page's segment: the servers at its root, one server under it (`servers/<instance>/<tab>`). */
export const MCP_SERVERS_PAGE = 'servers';

/** A tool result's gin type when the tool declares no output schema. */
export const ToolOutputType = ginAs(ToolOutput);

/** How a status is worded on the run card. */
const status = (active: string, done: string, failed: string) => ({
  active: { one: active, many: active },
  retry: { one: `${active} (again)`, many: `${active} (again)` },
  done: { one: done, many: done },
  failed: { one: failed, many: failed },
});

/**
 * The system's `connect`: connections are per instance (each server says how people sign in to it with
 * `instanceConnect`), and every tool fn acts as the person's connection to its server. Tools are on and act without
 * asking by default; the server's own approval policy (`McpServerConfig.approval`) still asks where it says to.
 */
export const MCP_CONNECT: ConnectDecl = ConnectDecl.parse({
  title: 'MCP sign-ins',
  description: 'Sign in to the MCP servers that need your own account, so the chat can use their tools as you.',
  icon: 'key',
  how: { flow: 'oauth' },
  settings: wireType(g.obj({})),
  fns: {},
  scope: 'instance',
  defaults: { on: true, ask: false },
});

const declared = system(MCP_SYSTEM, {
  description: 'Use the tools, prompts and resources of MCP servers: each server added is an instance, its tools are fns, its prompts are /commands and its resources are browsable.',
  about: [
    'Outside services an admin connected through MCP (Model Context Protocol) servers, such as an issue tracker or a document store. Each server is one instance of this system, named for it (`linear`).',
    'Its fn kind is mcp/tool: every tool a server offers becomes a fn of that kind, named after the server and the tool; nobody writes them by hand. Find them with hub/fns_search like any fn, by what they do; a server\'s prompts are /commands the person types, and its files are resources.',
    'Its own fns say where a server is (mcp/server_status: connected, needs a sign-in, unreachable) and list its tools again (mcp/refresh). Some servers need the person to sign in with their own account first, on the MCP sign-ins page in the app\'s menu.',
    'Reach for it when the person\'s request is about one of the connected services; when a server\'s tool fails, call mcp/server_status to say why.',
  ].join(' '),
  groups: [
    { name: 'servers', title: 'Servers', description: 'Where each MCP server is (connected, needs sign-in, unreachable) and listing its tools again.' },
    { name: 'instances', title: 'Instances', description: 'Work forwarded to the instance that holds a server; called by this system\'s own fns only.' },
  ],
  // the hub seals each: the token and client secret as text, the environment and header values whole
  configSecrets: [...MCP_CONFIG_SECRETS],
  // tool calls may ask a person (elicitations) and act as their connection; each server is wherever its URL says; it
  // tells the hub where its server is, what it mirrored and which calls failed (events)
  grants: { hub: ['approvals', 'connections', 'resources', 'events'], network: ['*'] },
  // the servers' admin page (client/ draws it): in the admin area, for admins, in its nav while the system is live
  pages: [{
    segment: MCP_SERVERS_PAGE, title: 'MCP servers', description: 'The MCP servers the hub connects to: adding one, where each is and how it signs in, and what it mirrors.',
    icon: 'layers', nav: 'main', access: 'admin', area: 'admin', component: 'ServersPage',
  }],
  // one server's config page (client/McpConfig.vue): how to reach it and sign in, with a Test connection that lists its tools
  configComponent: { component: 'McpConfig', mode: 'replace', actions: ['test_server'] },
})
  .with({
    config: ginAs(McpServerConfig),
    events: mcpEvents,
    // the config page's check (`configComponent.actions`): sent by an admin, before the instance has a config
    actions: {
      test_server: action({
        description: 'Connect to an MCP server with a config that isn\'t saved yet, list its tools (and count its prompts and resources), and close.',
        input: ginAs(ServerTestArgs),
        returns: ginAs(ServerTest),
      }),
    },
    kinds: {
      tool: kind({
        description: 'One tool of an MCP server (an outside service an admin connected), mirrored into the hub as a fn: its args and result are the server\'s own, and running it calls the tool on the server.',
        applicability: 'Made by an MCP server instance from its server\'s tool list; never written by hand. Use one like any fn when the request is about that service.',
        payload: ginAs(McpToolSpec),
        // the instance adds and changes its tools as the server lists them; calls still ask by the server's policy
        approveChanges: false,
        // the generic words; with action messages on, a model writes each tool's own (the hub's `action-messages.ts`)
        status: status('Calling {fn}…', 'Called {fn}', '{fn} failed'),
        outside: true,
      }),
    },
    fns: {
      at_server: fn({
        group: 'instances',
        description: 'Do a server fn\'s work on the instance that holds the server (the fns forward here with `on`).',
        instructions: 'Called by this system\'s own fns only.',
        args: ginAs(ServerOp),
        returns: ginAs(McpServerStatus),
        examples: [{ args: { op: 'status' }, note: 'Where this instance\'s server is.' }],
        visibility: 'none',
        display: 'hidden',
        effects: { mode: 'read', free: true },
      }),
      answer_elicitation: fn({
        group: 'instances',
        description: 'Send a person\'s answer to a question an MCP server asked during a tool call.',
        instructions: 'Proposed by the instance when a server asks; the approval card\'s form fills `content`. Never called by a model.',
        args: ginAs(ElicitationReply),
        returns: ginAs(ElicitationSent),
        examples: [{ args: { request: 'e1', content: { project: 'Website' } }, result: { sent: true }, note: 'The person picked a project.' }],
        visibility: 'user',
        display: 'hidden',
        effects: { mode: 'read', free: true },
      }),
    },
  })
  .with(({ fns }) => ({
    fns: {
      server_status: fn({
        group: 'servers',
        description: 'Where an MCP server is: connected, needs sign-in, unreachable or failed, what it said about itself, and how many tools, prompts and resources it offers.',
        instructions: 'Call it when a server\'s tools fail or seem missing, to tell the person why in plain words (it needs them to sign in, it is unreachable, it failed). Give the server\'s instance name.',
        args: ginAs(ServerTarget),
        returns: ginAs(McpServerStatus),
        deps: { at: fns.at_server },
        examples: [{ args: { instance: 'linear' }, note: 'The Linear server\'s status.' }],
        routing: { to: 'any' },
        effects: { mode: 'read', free: true },
        tags: ['mcp', 'read'],
      }),
      refresh: fn({
        group: 'servers',
        description: 'List an MCP server\'s tools, prompts and resources again and mirror them into the hub, then say where it is.',
        instructions: 'Servers say when their lists change, so call it only when a person asks or a tool you expected is missing; then search again with hub/fns_search.',
        args: ginAs(ServerTarget),
        returns: ginAs(McpServerStatus),
        deps: { at: fns.at_server },
        examples: [{ args: { instance: 'linear' }, note: 'Mirror the Linear server again.' }],
        routing: { to: 'any' },
        effects: { mode: 'read', free: true },
        tags: ['mcp'],
      }),
    },
  }));

/** The MCP system's contract: its fns, its tool kind and the per-instance `connect` the tools act through. */
export const mcp = declared.with({ connect: MCP_CONNECT });

/** The contract's type. */
export type McpContract = typeof mcp;
