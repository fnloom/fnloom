/**
 * The actions a system's config component may send (`ConfigComponentDecl.actions`): an admin on a config page lists
 * folders, checks a path or tests a connection before the config is saved. Unlike a chat's actions they are not stored
 * as deliveries: the hub checks the input with the action's type, calls the connected instance at once (before it has
 * a valid config, which is when a config page needs them most) and checks what comes back.
 */
import { reject } from '@ayepi/core';
import type { ActorId, InstanceName, Json, SystemName } from '@fnloom/core';
import type { Logger } from '@ayepi/log';
import type { HubServices } from '../boot/index.ts';
import type { Catalog } from '../catalog/index.ts';

/** How long a config action may take before the page is told it didn't answer. */
export const CONFIG_ACTION_TIMEOUT = 30_000;

/** What `configAction` needs of the hub. */
export interface ConfigActionHub {
  readonly catalog: Pick<Catalog, 'manifest' | 'check'>;
  readonly link: { readonly connections: Pick<HubServices['link']['connections'], 'connection'> };
  readonly log: Pick<Logger, 'info'>;
}

/** Send one of a system's config actions to its instance (its default one when none is named) and answer its result. */
export async function configAction(
  hub: ConfigActionHub, data: { readonly system: SystemName; readonly action: string; readonly input: Json; readonly instance?: InstanceName | undefined }, actor: ActorId,
  timeout = CONFIG_ACTION_TIMEOUT,
): Promise<{ result: Json }> {
  const manifest = await hub.catalog.manifest(data.system);
  if (manifest === undefined) { throw reject(404, 'SYSTEM_NOT_FOUND', `No system ${data.system}.`); }
  if (!(manifest.configComponent?.actions ?? []).includes(data.action)) {
    throw reject(403, 'NOT_A_CONFIG_ACTION', `${data.action} is not one of the actions ${data.system}'s config page may send.`);
  }
  const decl = manifest.actions.find((action) => action.name === data.action);
  if (decl === undefined) { throw reject(404, 'ACTION_NOT_FOUND', `${data.system} has no action ${data.action}.`); }
  const problems = await hub.catalog.check(data.system, decl.input, data.input);
  if (problems.length > 0) { throw reject(400, 'INVALID_INPUT', `The input of ${data.system}/${data.action} doesn't fit its type: ${problems.join('; ')}`); }
  const connection = hub.link.connections.connection(data.system, data.instance);
  if (connection === undefined) {
    throw reject(409, 'SYSTEM_OFFLINE', `${data.system}${data.instance === undefined ? '' : `@${data.instance}`} isn't connected, so it can't check this now.`);
  }
  const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(timeout)]);
  const { result } = await connection.peer.call('configAction', { action: data.action, input: data.input, actor }, { signal });
  const wrong = await hub.catalog.check(data.system, decl.returns, result);
  if (wrong.length > 0) { throw reject(502, 'INVALID_RESULT', `${data.system}/${data.action} answered something that doesn't fit its type: ${wrong.join('; ')}`); }
  hub.log.info('link.config_action', { system: data.system, instance: connection.instance, action: data.action, by: actor });
  return { result };
}
