/**
 * What the claude config page's checks answer (`configComponent.actions`): a folder listing for the folder picker (the
 * kit's `FolderList`), what a path is (`PathCheck`), Claude Code on this machine (`ClaudeAccount`: does it run, who it
 * is signed in as, the models it offers), the hub MCPs the hub lets it give its sessions (`HubMcpChoices`), and whether
 * one mints a session token and answers with it (`HubMcpCheck`).
 */
import { action, g, type Infer } from '@fnloom/sdk';

/** A folder's subfolders, for the config page's folder picker (the kit's `FolderList`). */
export const FolderList = g.obj({
  path: g.field(g.nullable(g.text()), { docs: 'The folder listed; null for the top (the drives on Windows, / and the home folder elsewhere).' }),
  parent: g.field(g.nullable(g.text()), { docs: 'The folder above it; null at the top.' }),
  folders: g.list(g.obj({ name: g.text(), path: g.text() })),
  problem: g.optional(g.text()),
});

/** What a path is on this machine (the kit's `PathCheck`). */
export const PathCheck = g.obj({ exists: g.bool(), folder: g.bool(), writable: g.bool(), note: g.optional(g.text()) });

/** Claude Code on this machine, as it says of itself. */
export const ClaudeAccount = g.obj({
  runs: g.field(g.bool(), { docs: 'Whether Claude Code started here.' }),
  signedIn: g.field(g.bool(), { docs: 'Whether it is signed in (an account, or an API key it was given).' }),
  email: g.optional(g.text()),
  organization: g.optional(g.text()),
  /** How it signs in, in its words (`claude.ai`, an API key, Bedrock). */
  how: g.optional(g.text()),
  models: g.field(g.list(g.obj({ value: g.text(), name: g.text(), about: g.optional(g.text()) })), { docs: 'The models it offers new sessions.' }),
  problem: g.optional(g.text()),
});

/** One hub MCP the Claude system may give its sessions, as its config page offers it. */
export const HubMcpChoice = g.obj({
  id: g.text(),
  name: g.text(),
  slug: g.text(),
  url: g.field(g.text(), { docs: 'Its address, the hub\'s own.' }),
  runsAs: g.field(g.obj({ id: g.text(), name: g.text() }), { docs: 'The person its calls run as: only their sessions get its tools.' }),
  exposes: g.field(g.text(), { docs: 'What it exposes now, in a few words.' }),
});

/** The hub MCPs that let the Claude system give its sessions their tools: enabled, with `claude` among their grantees. */
export const HubMcpChoices = g.obj({ items: g.list(HubMcpChoice) });

/** Whether the hub minted a session token for a hub MCP, and the MCP answered with it. */
export const HubMcpCheck = g.obj({
  minted: g.field(g.bool(), { docs: 'Whether the hub gave a session token for it.' }),
  reached: g.bool(),
  accepted: g.bool(),
  status: g.optional(g.num({ whole: true })),
  problem: g.optional(g.text()),
});

/** The config page's actions, sent by an admin before claude has a valid config. */
export const CONFIG_ACTIONS = {
  browse_folders: action({
    description: 'List the folders in a folder on this machine (the drives, / and the home folder at the top), for the config page\'s folder picker.',
    input: g.obj({ path: g.nullable(g.text()) }),
    returns: FolderList,
  }),
  check_folder: action({
    description: 'Say whether a path on this machine is a folder Claude sessions can start in, for the config page.',
    input: g.obj({ path: g.text({ minLength: 1 }) }),
    returns: PathCheck,
  }),
  check_claude: action({
    description: 'Start Claude Code here without sending it anything: whether it runs, who it is signed in as, and the models it offers.',
    input: g.obj({}),
    returns: ClaudeAccount,
  }),
  hub_mcps: action({
    description: 'The hub MCPs the hub lets the Claude system give its sessions (enabled, with claude among their grantees), each with who it runs as and what it exposes.',
    input: g.obj({}),
    returns: HubMcpChoices,
  }),
  check_hub_mcp: action({
    description: 'Ask the hub for a short session token for a hub MCP, and say whether the MCP answers with it.',
    input: g.obj({ mcp: g.text({ minLength: 1 }) }),
    returns: HubMcpCheck,
  }),
};

export type FolderListValue = Infer<typeof FolderList>;
export type PathCheckValue = Infer<typeof PathCheck>;
export type ClaudeAccountValue = Infer<typeof ClaudeAccount>;
export type HubMcpCheckValue = Infer<typeof HubMcpCheck>;
export type HubMcpChoiceValue = Infer<typeof HubMcpChoice>;
