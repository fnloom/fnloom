/**
 * MCP sign-ins: how an extension lets a person connect an outside AI app to a hub MCP as themselves
 * (`HubExtension.mcpSignIns`), rather than with the MCP's one secret, such as the MCP authorization spec's OAuth.
 *
 * A request to `/mcp/<slug>` whose `Authorization: Bearer <token>` starts with an MCP sign-in's `prefix` goes to that
 * sign-in only (never read as a secret or a session token), and only while its capability is on (off, the token is
 * refused). The sign-in answers who the token is for on that MCP, or nothing (refused, 401). The hub then runs each
 * tool call as that person: their visibility, budgets, approvals and records, with the MCP's actor as the caller and
 * the sign-in's label (the app they signed in with) as the run's `via`. The MCP's rules still bound what it offers.
 *
 * What the hub promises: the person is read again from the hub's records on every call (one turned off, or kept out
 * on a hub for one person, is refused); a token goes only to the sign-in whose prefix it has; a refused or missing
 * bearer is challenged with the sign-in's `resource_metadata` (RFC 9728), so an MCP client finds where to sign in.
 * How tokens are issued, kept (hashed), refreshed and revoked, and the pages that serve the OAuth metadata, are the
 * extension's.
 */
import type { ActorId, CapabilityName, HubMcp } from '@fnloom/core';
import { KEY_PREFIX } from '../api/key-sign-ins.ts';

/** Who a token signs in as on one MCP. */
export interface McpSignedIn {
  /** The person its calls run as. */
  readonly person: ActorId;
  /** What it is, in a few words (the app the person signed in with): shown on the runs and the MCP's sessions. */
  readonly label: string;
}

/** One way people sign in to MCPs themselves. */
export interface McpSignIn {
  /** Its name, for logs. */
  readonly name: string;
  /** The tokens it checks start with this (`flm_`): letters and digits ending in `_`, never starting with `ey`. */
  readonly prefix: string;
  /** Tokens are taken, and its challenge given, only while this capability is on. */
  readonly capability: CapabilityName;
  /** Check a token for one MCP: who it is for, or undefined to refuse it. */
  verify(token: string, mcp: HubMcp): Promise<McpSignedIn | undefined>;
  /**
   * Where an MCP's protected-resource metadata is (RFC 9728, `/.well-known/oauth-protected-resource/mcp/<slug>`), for
   * the `resource_metadata` of a 401's challenge; undefined when this MCP takes no sign-in of its.
   */
  resourceMetadata?(mcp: HubMcp): Promise<string | undefined>;
}

/** The MCP sign-ins extensions added, with their prefixes checked. */
export class McpSignIns {
  readonly #all: readonly McpSignIn[];
  readonly #has: (name: CapabilityName) => boolean;

  constructor(all: readonly McpSignIn[], has: (name: CapabilityName) => boolean) {
    for (const one of all) {
      if (!KEY_PREFIX.test(one.prefix)) throw new Error(`MCP sign-in ${one.name}: its prefix ${one.prefix} must be letters and digits ending in _`);
      // the hub's own bearers: MCP secrets and session secrets (`hmcp_`)
      if ('hmcp_'.startsWith(one.prefix) || one.prefix.startsWith('hmcp_')) throw new Error(`MCP sign-in ${one.name}: the prefix ${one.prefix} is the hub's own`);
    }
    const prefixes = all.map((one) => one.prefix);
    const clash = prefixes.find((prefix, i) => prefixes.some((other, j) => j !== i && (other.startsWith(prefix) || prefix.startsWith(other))));
    if (clash !== undefined) throw new Error(`MCP sign-ins: two use the prefix ${clash}`);
    this.#all = all;
    this.#has = has;
  }

  /** The sign-in a bearer token is for (by its prefix), or undefined for any other token. */
  for(token: string): McpSignIn | undefined {
    return this.#all.find((one) => token.startsWith(one.prefix));
  }

  /** Whether that sign-in may take tokens now. */
  on(one: McpSignIn): boolean {
    return this.#has(one.capability);
  }

  /** The first `resource_metadata` an MCP's challenge names, from the sign-ins that are on. */
  async resourceMetadata(mcp: HubMcp): Promise<string | undefined> {
    for (const one of this.#all) {
      if (!this.on(one) || one.resourceMetadata === undefined) continue;
      const url = await one.resourceMetadata(mcp).catch(() => undefined);
      if (url !== undefined) return url;
    }
    return undefined;
  }

  get size(): number {
    return this.#all.length;
  }
}

/** No MCP sign-ins. */
export const NO_MCP_SIGN_INS = new McpSignIns([], () => false);
