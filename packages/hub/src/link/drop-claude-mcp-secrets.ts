/**
 * Removing the hub MCP secrets the claude system's config no longer uses. Before 0.12.0 an admin pasted a hub MCP's
 * address and secret into the claude config; the keeper sealed the secret into the hub's secrets under its default name
 * (`config claude@<instance> hubMcp.secret`, `config-secrets.ts`) and the config held `{ $secret: id }`. 0.12.0's
 * `link.claude-hub-mcp` step (`migrate-claude-mcp.ts`) took `hubMcp` off the config but left the secret, recording
 * nothing of it: that name is the only mark it leaves.
 *
 * Once, after that step (a data step, before systems connect), each secret with that name goes when it is provably the
 * leftover:
 *
 * - no instance's config (any system's) holds a `{ $secret }` reference to it; and
 * - the claude instance it was made for has no pasted hub MCP (`hubMcp.url`) in its config any more (a config not
 *   moved yet, such as one an older hub wrote again, keeps every secret of that instance).
 *
 * Not destructive: since 0.12.0 nothing reads these secrets, so a hub that goes back to 0.12.0 works the same; only
 * 0.11.0 read them, and going back to 0.11.0 already means Restore backup of the copy made before 0.12.0, which holds
 * them. Running it again finds nothing left to remove.
 */
import type { Logger } from '@ayepi/log';
import { isJsonObject, SealedConfigSecret, type Json, type SecretId } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';

/** What the step uses. */
export interface ClaudeMcpSecretsDeps {
  readonly store: HubStore;
  readonly log: Logger;
}

/** The claude instance a secret's name says it was sealed for as a pasted hub MCP secret, if the name says so. */
export function pastedHubMcpSecretOf(name: string): string | undefined {
  const match = /^config claude@(\S+) hubMcp\.secret$/u.exec(name);
  return match?.[1];
}

/** Every secret id a config value references (`{ $secret }`, anywhere in it). */
function referencedSecrets(value: Json | undefined, into: Set<SecretId>): void {
  const sealed = SealedConfigSecret.safeParse(value);
  if (sealed.success) { into.add(sealed.data.$secret); return; }
  if (Array.isArray(value)) { for (const item of value) referencedSecrets(item, into); return; }
  if (isJsonObject(value)) { for (const item of Object.values(value)) referencedSecrets(item, into); }
}

/** Remove the pasted hub MCP secrets no claude config uses any more; answers how many went. */
export async function dropClaudeHubMcpSecrets(deps: ClaudeMcpSecretsDeps): Promise<number> {
  const { store, log } = deps;
  const leftovers = (await allRows(store.table('secrets'))).flatMap((row) => {
    const instance = pastedHubMcpSecretOf(row.name);
    return instance === undefined ? [] : [{ id: row.id, instance }];
  });
  if (leftovers.length === 0) return 0;
  const referenced = new Set<SecretId>();
  const stillPasted = new Set<string>();
  for (const row of await allRows(store.table('instances'))) {
    const value = row.config?.value;
    referencedSecrets(value, referenced);
    const hubMcp = isJsonObject(value) ? value['hubMcp'] : undefined;
    if (row.system === 'claude' && isJsonObject(hubMcp) && hubMcp['url'] !== undefined) stillPasted.add(row.instance);
  }
  let removed = 0;
  for (const { id, instance } of leftovers) {
    if (referenced.has(id) || stillPasted.has(instance)) continue;
    if (await store.table('secrets').remove(id)) removed += 1;
    log.info('link.claude_hub_mcp.secret_removed', { instance, secret: id });
  }
  return removed;
}
