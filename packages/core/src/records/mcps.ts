/**
 * Hub MCPs: MCP endpoints an admin makes on the hub, each at its own route (`/mcp/<slug>`) with its own secret and
 * include/exclude rules over systems, fns, types, context and resources. An MCP client (a Claude Code session the
 * Claude system started, say) reaches the hub through one, and every tool call is a real run: policies, approvals,
 * budgets, the ledger and metrics apply, attributed to the MCP's actor and run for its person.
 */
import { z } from 'zod';
import { ActorId, HubMcpId, InstanceName, McpSecretId, NameGlob, QualifiedName, SYSTEM_NAME_PATTERN, SystemName, Timestamp } from '../primitives.ts';
import { FnMatch } from './fn-match.ts';

/** The longest label a session token or a session secret may have. */
export const MCP_LABEL_MAX = 120;

/** An MCP's route: `/mcp/<slug>`. Lowercase letters, digits and dashes, starting with a letter. */
export const McpSlug = z.string().regex(SYSTEM_NAME_PATTERN).max(64).brand<'McpSlug'>();
export type McpSlug = z.infer<typeof McpSlug>;

/** A resource prefix an MCP selects: a URI prefix, optionally only on one system or instance. */
export const ResourceSelector = z.object({ uri: z.string(), system: SystemName.optional(), instance: InstanceName.optional() });
export type ResourceSelector = z.infer<typeof ResourceSelector>;

/**
 * What a rule selects. Every list is optional; an empty selector selects nothing. `systems` selects whole systems
 * (their fns, types, context and resources); `fns` uses the policies' matcher, so "which fns" has one shape.
 */
export const McpSelector = z.object({
  systems: z.array(SystemName).optional(),
  fns: z.array(FnMatch).optional(),
  types: z.array(NameGlob).optional(),
  context: z.array(NameGlob).optional(),
  resources: z.array(ResourceSelector).optional(),
});
export type McpSelector = z.infer<typeof McpSelector>;

/** What an MCP exposes: what `include` selects and `exclude` doesn't. Fns tagged `admin` are never exposed. */
export const McpRules = z.object({ include: McpSelector, exclude: McpSelector });
export type McpRules = z.infer<typeof McpRules>;

/** How fns are offered: one MCP tool per fn, or the static toolset (`find`, `inspect`, `run`) over the exposed set. */
export const MCP_TOOL_MODES = ['each', 'static'] as const;
export const McpToolMode = z.enum(MCP_TOOL_MODES);
export type McpToolMode = z.infer<typeof McpToolMode>;

/** One hub MCP. The secret itself is shown once, when it is made or rotated; only its digest is kept. */
export const HubMcp = z.object({
  id: HubMcpId,
  slug: McpSlug,
  name: z.string().min(1),
  /** Sent as the MCP `instructions` on initialize. */
  instructions: z.string(),
  rules: McpRules,
  toolMode: McpToolMode,
  /** The person whose permissions, budgets and approvals its runs use. */
  user: ActorId,
  /** The actor its runs are attributed to (an `mcp` actor), so policies can target it. */
  actor: ActorId,
  /** sha-256 of the endpoint secret (`hmcp_…`), hex. */
  secretDigest: z.string(),
  /** Systems allowed to mint short-lived session tokens for it (`hub/mint_mcp_token`): the Claude system. */
  grantees: z.array(SystemName),
  /** Browser origins allowed; none means requests without an `Origin` header only. */
  origins: z.array(z.string()),
  enabled: z.boolean(),
  createdBy: ActorId,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type HubMcp = z.infer<typeof HubMcp>;

/** What an admin sends to make or change an MCP (the hub fills ids, actor, digest and times). */
export const HubMcpInput = HubMcp.pick({ slug: true, name: true, instructions: true, rules: true, toolMode: true, user: true, grantees: true, origins: true, enabled: true });
export type HubMcpInput = z.infer<typeof HubMcpInput>;

/** The claims of a session token minted from an MCP: which MCP, a label for its runs (`Claude session: Fix the checkout test (0b7c3c56)`), and expiry. */
export const McpTokenClaims = z.object({ mcp: HubMcpId, label: z.string().min(1), exp: z.number().int() });

/**
 * `hub/mint_mcp_token` (and a grantee system's `mcpConnect` on the link): which MCP, a label for the session (its runs
 * show it), how long the token lasts (the hub's default when absent), and the person the session is for, when the
 * system knows: refused unless that is the MCP's own person, since every call runs as them.
 */
export const MintMcpTokenArgs = z.object({
  mcp: HubMcpId,
  label: z.string().min(1).max(MCP_LABEL_MAX),
  ttl: z.number().int().min(1_000).optional(),
  person: ActorId.optional(),
});
export type MintMcpTokenArgs = z.infer<typeof MintMcpTokenArgs>;
export type McpTokenClaims = z.infer<typeof McpTokenClaims>;

/** What a minted token connects to: the MCP's full address (the hub's public URL), the token, and when it expires. */
export const McpConnection = z.object({ url: z.string(), token: z.string(), expiresAt: Timestamp });
export type McpConnection = z.infer<typeof McpConnection>;

/** Why a grantee system was refused a token: the MCP is gone or off, the system isn't a grantee, or the session is another person's. */
export const MCP_CONNECT_REFUSALS = ['missing', 'not-granted', 'other-person'] as const;
export const McpConnectRefusal = z.enum(MCP_CONNECT_REFUSALS);
export type McpConnectRefusal = z.infer<typeof McpConnectRefusal>;

/** A grantee system's `mcpConnect` answer: a connection, or why not (in words too). */
export const McpConnectAnswer = z.discriminatedUnion('ok', [
  McpConnection.extend({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: McpConnectRefusal, problem: z.string() }),
]);
export type McpConnectAnswer = z.infer<typeof McpConnectAnswer>;

/**
 * A hub MCP as a grantee system sees it (`hubMcps` on the link): enough to offer it on a config page. Only enabled
 * MCPs that name the system among their grantees; never a secret.
 */
export const GrantedHubMcp = z.object({
  id: HubMcpId,
  name: z.string(),
  slug: McpSlug,
  url: z.string(),
  /** The person its calls run as. */
  runsAs: z.object({ id: ActorId, name: z.string() }),
  /** What it exposes now, in a few words (`14 fns from fs and notes, 2 context items`). */
  exposes: z.string(),
});
export type GrantedHubMcp = z.infer<typeof GrantedHubMcp>;

/**
 * An extra secret of an MCP for one remote session (a laptop, a cloud session): made by an admin, shown once, kept as
 * its digest. Calls made with it run like the main secret's, attributed to the MCP's actor, and its label shows on
 * their runs and in the MCP's activity. Revoking it cuts that session off without rotating the main secret.
 */
export const McpSessionSecret = z.object({
  id: McpSecretId,
  mcp: HubMcpId,
  label: z.string().min(1).max(MCP_LABEL_MAX),
  /** sha-256 of the secret (`hmcp_…`), hex. */
  digest: z.string(),
  createdBy: ActorId,
  createdAt: Timestamp,
  /** When a call last came with it (kept to the minute). */
  lastUsedAt: Timestamp.optional(),
});
export type McpSessionSecret = z.infer<typeof McpSessionSecret>;

/** A session secret as the admin page lists it (no digest). */
export const McpSessionSecretView = McpSessionSecret.omit({ digest: true });
export type McpSessionSecretView = z.infer<typeof McpSessionSecretView>;

/** What an admin sends to make a session secret: its label (`laptop`, `cloud session 12`). */
export const McpSecretLabel = z.string().trim().min(1, 'Give it a label.').max(MCP_LABEL_MAX);

/**
 * Who an MCP session's bearer is, as its open sessions and logs name it: the main secret (`secret`), a session token
 * (`token:<label>`), a session secret (`secret:<label>`), or a person who signed in themselves through an
 * extension's MCP sign-in (`person:<actor>:<label>`, `mcpPersonSubject`).
 */
export function mcpSubjectLabel(subject: string | undefined): string | undefined {
  if (subject === undefined || subject === 'secret') return undefined;
  if (subject.startsWith(PERSON_SUBJECT)) {
    const rest = subject.slice(PERSON_SUBJECT.length);
    const colon = rest.indexOf(':');
    return colon < 0 ? undefined : rest.slice(colon + 1);
  }
  for (const prefix of ['token:', 'secret:']) {
    if (subject.startsWith(prefix)) return subject.slice(prefix.length);
  }
  return undefined;
}

/** The start of a person's MCP subject. */
const PERSON_SUBJECT = 'person:';

/**
 * The subject of a bearer that signed a person in to an MCP themselves (an extension's MCP sign-in, OAuth): their
 * calls run as that person, not the MCP's own, and the label (the app they signed in with) shows on the runs.
 */
export function mcpPersonSubject(person: ActorId, label: string): string {
  return `${PERSON_SUBJECT}${person}:${label.replace(/[\r\n]/g, ' ').slice(0, MCP_LABEL_MAX)}`;
}

/** The person a subject signed in as (`mcpPersonSubject`), or undefined for a secret or a session token (the MCP's own person). */
export function mcpSubjectPerson(subject: string | undefined): ActorId | undefined {
  if (subject?.startsWith(PERSON_SUBJECT) !== true) return undefined;
  const rest = subject.slice(PERSON_SUBJECT.length);
  const colon = rest.indexOf(':');
  const read = ActorId.safeParse(colon < 0 ? rest : rest.slice(0, colon));
  return read.success ? read.data : undefined;
}

/**
 * What an MCP's rules resolve to now: every exposed fn, type, context item and resource root, the types pulled in
 * because an exposed fn needs them, and warnings (an excluded type an exposed fn needs; a context item that would
 * bring a fn that isn't exposed). The admin page shows it before saving.
 */
export const McpScopePreview = z.object({
  fns: z.array(QualifiedName),
  types: z.array(QualifiedName),
  /** Types exposed only because an exposed fn's signature needs them. */
  closure: z.array(QualifiedName),
  context: z.array(QualifiedName),
  resources: z.array(ResourceSelector),
  /** Fns an exposed fn may call (they run under the same grant). */
  reach: z.array(QualifiedName),
  warnings: z.array(z.string()),
});
export type McpScopePreview = z.infer<typeof McpScopePreview>;

/** An open session on an MCP: its label (from a session token, or `secret`), the client it said it was, and use. */
export const McpSessionView = z.object({
  mcp: HubMcpId,
  session: z.string(),
  label: z.string(),
  client: z.object({ name: z.string(), version: z.string() }).optional(),
  since: Timestamp,
  lastCallAt: Timestamp.optional(),
  calls: z.number().int().min(0),
});
export type McpSessionView = z.infer<typeof McpSessionView>;

/** An MCP as the admin list shows it. */
export const HubMcpView = HubMcp.omit({ secretDigest: true }).extend({
  url: z.string(),
  sessions: z.number().int().min(0),
  callsToday: z.number().int().min(0),
});
export type HubMcpView = z.infer<typeof HubMcpView>;
