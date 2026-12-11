/**
 * Reads in a chat keep to the chat's instance choice (`Session.instances`, `core/records/chat-instances.ts`): a
 * resource served by an instance turned off in the chat is not read for its agent, however the read comes (a hub fn
 * such as `hub/resource_read`, a shown resource expanded for the model, another system's fn reading through the hub
 * link for a run in the chat). The read is refused naming the instance and how to turn it on. Only instances the chat
 * turned off are refused: a system it hasn't chosen for is read as before. Reads outside a chat (the person's own views
 * in the browser, the indexer) don't carry a session and are never refused here.
 */
import { reject } from '@ayepi/core';
import { InstanceName, type InstanceRef, type ResourceUri, type SessionId } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import type { HubStore } from '../store/index.ts';
import type { Asking } from './index.ts';
import { isHubUri } from './rules.ts';

/** The error code of a read refused because its instance is turned off in the chat. */
export const INSTANCE_OFF = 'INSTANCE_OFF';

/** What telling a resource's instance needs. */
export interface ChatInstanceReadsDeps {
  readonly store: () => HubStore;
  /** The connected instance serving a URI (`ResourceRouter.route`). */
  readonly route: (uri: ResourceUri) => InstanceRef | undefined;
}

/** Refuses a read in a chat of a resource whose instance the chat turned off; resolves otherwise. */
export type ChatInstanceReads = (uri: ResourceUri, who: Pick<Asking, 'session'>) => Promise<void>;

/** The host a URI names (`laptop` of `file://laptop/x`), lowercased; undefined when it names none. */
function hostOf(uri: string): string | undefined {
  const host = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(uri)?.[1]?.toLowerCase();
  return host === undefined || host === '' ? undefined : host;
}

/**
 * The instance a system resource belongs to: the connected one serving it, else (its instance away) the one of its
 * system its URI's authority names (`file://laptop/…`). Undefined for hub resources and when it can't be told.
 */
export async function resourceInstance(deps: ChatInstanceReadsDeps, uri: ResourceUri): Promise<InstanceRef | undefined> {
  if (isHubUri(uri)) return undefined;
  const routed = deps.route(uri);
  if (routed !== undefined) return { system: routed.system, instance: routed.instance };
  const name = InstanceName.safeParse(hostOf(uri));
  if (!name.success) return undefined;
  const record = await deps.store().table('resources').get(uri);
  if (record === undefined) return undefined;
  const row = await deps.store().table('instances').get({ system: record.system, instance: name.data });
  return row === undefined ? undefined : { system: record.system, instance: name.data };
}

/** The refusal's words: which instance is off, and how the person turns it on. */
export function readTurnedOff(uri: ResourceUri, owner: InstanceRef): string {
  return `${uri} is on ${owner.system} ${owner.instance}, which is turned off in this chat, so it can't be read here: don't read it unless the person turns ${owner.instance} on in the chat's settings or picks it with ${hub.fns.chat_instances.name}.`;
}

/** The instance turned off in a chat that a resource belongs to, or undefined when the chat may read it. */
export async function offInChat(deps: ChatInstanceReadsDeps, uri: ResourceUri, session: SessionId | undefined): Promise<InstanceRef | undefined> {
  if (session === undefined || isHubUri(uri)) return undefined;
  const choice = (await deps.store().table('sessions').get(session))?.instances;
  if (choice === undefined) return undefined;
  const owner = await resourceInstance(deps, uri);
  if (owner === undefined) return undefined;
  const chosen = choice[owner.system];
  return chosen === undefined || chosen.includes(owner.instance) ? undefined : owner;
}

/** The check every read for a chat passes (`ChatInstanceReads`): a 403 `INSTANCE_OFF` naming the instance. */
export function chatInstanceReads(deps: ChatInstanceReadsDeps): ChatInstanceReads {
  return async (uri, who) => {
    const owner = await offInChat(deps, uri, who.session);
    if (owner !== undefined) throw reject(403, INSTANCE_OFF, readTurnedOff(uri, owner));
  };
}
