/**
 * What the claude config page's checks answer (`configComponent.actions`): a folder listing for the folder picker (the
 * kit's `FolderList`), what a path is (`PathCheck`), Claude Code on this machine (`ClaudeAccount`: does it run, who it
 * is signed in as, the models it offers) and whether a hub MCP lets its secret in (`HubMcpCheck`).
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

/** Whether a hub MCP answered, and let its secret in. */
export const HubMcpCheck = g.obj({ reached: g.bool(), accepted: g.bool(), status: g.optional(g.num({ whole: true })), problem: g.optional(g.text()) });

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
  check_hub_mcp: action({
    description: 'Say whether a hub MCP answers at its address and lets its secret in (a kept secret is the saved one).',
    input: g.obj({ url: g.text(), secret: g.text() }),
    returns: HubMcpCheck,
  }),
};

export type FolderListValue = Infer<typeof FolderList>;
export type PathCheckValue = Infer<typeof PathCheck>;
export type ClaudeAccountValue = Infer<typeof ClaudeAccount>;
export type HubMcpCheckValue = Infer<typeof HubMcpCheck>;
