/**
 * The mcp module (hub-platform lane): hub MCPs, admin-made MCP endpoints served at `/mcp/<slug>` on the hub's HTTP
 * front with `@ayepi/mcp` (`McpRouter`, one `mcpSourceServer` per MCP, `BearerAuth`-style secrets looked up by
 * digest). Every tool call is a real run through `RunService`: the MCP's person's permissions, budgets and approvals,
 * attributed to its `mcp` actor, recorded and metered like any run.
 *
 * - `McpRegistry` keeps the records and secrets (shown once at create and rotate; only the digest is stored).
 * - `McpScopes` resolves rules live, on every list and every call: a fn is exposed when available, selected by
 *   `include`, not by `exclude`, and not tagged `admin`; a type when selected or needed by an exposed fn's signature;
 *   context only bringing exposed fns; resources by prefix. A hidden tool is a refused tool.
 * - `McpEndpoints` mounts the servers and answers HTTP; tool sources are `each` (one tool per fn, `<system>_<local>`)
 *   or `static` (the chat's static toolset, scoped to the MCP). Outcomes map to MCP results: done → structured
 *   content, invalid input → `isError` with the problems (the model can correct them), failed or cancelled →
 *   `isError`; an approval wait keeps the call open until `FNLOOM_HUB_MCP_ASK_TIMEOUT`.
 * - `McpTokens` mints short-lived session tokens for grantee systems (`hub/mint_mcp_token`, and `mcpConnect` on the
 *   link outside a run), so a Claude system can give each Claude Code session its own labelled credential, with the
 *   MCP's address, without the secret leaving the hub; `McpGrants` lists a grantee's MCPs for its config page.
 * - MCP sign-ins (`sign-ins.ts`, `HubExtension.mcpSignIns`): an extension's way for a person to connect an outside app
 *   as themselves (OAuth); their calls run as that person, the app's label on the runs.
 * - Session secrets: extra secrets an admin makes for one remote session each (shown once, kept as digests), each
 *   revoked on its own; their label, like a session token's, shows on the runs their calls make (`Run.via`).
 *
 * Tunables are the `mcpEnv` slice (`env.ts`).
 */
import type {
  ActorId, GrantedHubMcp, HubMcp, HubMcpId, HubMcpInput, HubMcpView, McpConnectAnswer, McpSecretId, McpSessionSecret, McpSessionSecretView, McpSlug, McpRules, McpScopePreview, McpSessionView, McpTokenClaims,
  MintMcpTokenArgs, QualifiedName, SystemName,
} from '@fnloom/core';
import type { McpSignIns } from './sign-ins.ts';

/** Hub MCP records and their secrets. */
export interface McpRegistry {
  list(): Promise<HubMcpView[]>;
  get(mcp: HubMcpId): Promise<HubMcpView | undefined>;
  /** The stored record (with its secret's digest), for the hub's own use. */
  record(mcp: HubMcpId): Promise<HubMcp | undefined>;
  /** An MCP's full address: the hub's public URL and its route, so a client elsewhere connects with it as shown. */
  urlOf(mcp: Pick<HubMcp, 'slug'>): string;
  /** The record at a route. */
  bySlug(slug: McpSlug): Promise<HubMcp | undefined>;
  /** Make an MCP (and its `mcp` actor); the secret is returned this once. */
  create(input: HubMcpInput, by: ActorId): Promise<{ mcp: HubMcpView; secret: string }>;
  update(mcp: HubMcpId, change: Partial<HubMcpInput>, by: ActorId): Promise<HubMcpView>;
  /** A new secret; every open session of the MCP ends. */
  rotate(mcp: HubMcpId, by: ActorId): Promise<{ secret: string }>;
  remove(mcp: HubMcpId, by: ActorId): Promise<boolean>;
  /** An MCP's session secrets (extra secrets, one per remote session), newest first. */
  sessionSecrets(mcp: HubMcpId): Promise<McpSessionSecretView[]>;
  /** A new session secret with its label; the secret is returned this once, only its digest is kept. */
  addSessionSecret(mcp: HubMcpId, label: string, by: ActorId): Promise<{ item: McpSessionSecretView; secret: string }>;
  /** Revoke a session secret: calls with it are refused from now on. False when there was none. */
  revokeSessionSecret(mcp: HubMcpId, secret: McpSecretId, by: ActorId): Promise<boolean>;
  /** The session secret of an MCP with this digest (a bearer being checked), its last use kept (to the minute). */
  sessionSecretByDigest(mcp: HubMcpId, digest: string): Promise<McpSessionSecret | undefined>;
}

/** What an MCP exposes now. */
export interface McpScope {
  readonly fns: ReadonlySet<QualifiedName>;
  readonly types: ReadonlySet<QualifiedName>;
  readonly context: ReadonlySet<QualifiedName>;
  /** Whether a resource URI is inside the exposed prefixes. */
  allowsResource(uri: string): boolean;
}

/** Rules into scopes, resolved live from the catalog (cached by MCP update time and catalog version). */
export interface McpScopes {
  scope(mcp: HubMcpId): Promise<McpScope>;
  /** What draft rules would expose, with the closure and warnings, for the admin page. */
  preview(rules: McpRules): Promise<McpScopePreview>;
}

/** The `/mcp/<slug>` endpoints. */
export interface McpEndpoints {
  /** Answer one HTTP request under `/mcp` (Streamable HTTP: JSON or SSE). Unknown slug, disabled MCP and bad bearer look alike. */
  handle(request: Request): Promise<Response>;
  sessions(mcp: HubMcpId): Promise<McpSessionView[]>;
  /** Mount every enabled MCP (on start); later changes remount each as it changes. Returns the stop. */
  start(): Promise<() => void>;
  /** The extensions' MCP sign-ins (`HubExtension.mcpSignIns`), handed over once they are made; none until then. */
  useSignIns(signIns: McpSignIns): void;
}

/** Short-lived session tokens minted from an MCP for its grantee systems. */
export interface McpTokens {
  /**
   * Refused unless the system is one of the MCP's grantees and `person`, when given, is the MCP's own person. `ttl` is
   * capped at `FNLOOM_HUB_MCP_TOKEN_TTL`. Answers with the MCP's full address too.
   */
  mint(input: { mcp: HubMcpId; label: string; ttl: number; system: SystemName; person?: ActorId | undefined }): Promise<{ url: string; token: string; expiresAt: number }>;
  verify(token: string): Promise<McpTokenClaims | undefined>;
}

/**
 * What a grantee system may ask of the hub MCPs over the link (`grants.ts`): the MCPs that name it, for its config
 * page, and a token with the MCP's address for a session it starts or keeps running.
 */
export interface McpGrants {
  granted(system: SystemName): Promise<GrantedHubMcp[]>;
  connect(system: SystemName, args: MintMcpTokenArgs): Promise<McpConnectAnswer>;
}

/** The mcp module's services (`HubServices.mcp`). */
export interface McpServices {
  readonly registry: McpRegistry;
  readonly scopes: McpScopes;
  readonly endpoints: McpEndpoints;
  readonly tokens: McpTokens;
  readonly grants: McpGrants;
}
