/**
 * Which instances of a fleet a chat uses. A system can run several instances at once (`fs` on a laptop and in a
 * sandbox); each chat chooses among them in its settings, under the system's switch. A system the chat hasn't chosen
 * for uses whichever instance is the only one connected; with several, the agent asks the person and never picks one
 * itself (`hub/chat_instances` asks on a card). An instance turned off in a chat is not offered there, its calls are
 * refused, and its resources are not read for the chat's agent (`hub/resources/chat-instances.ts`).
 *
 * What the agent and the person read about each instance: its description (an admin's, else the machine it runs on and
 * its roots) and, for a system that serves files, its roots: names, absolute paths and whether they can be written.
 */
import { z } from 'zod';
import { InstanceName, SystemName } from '../primitives.ts';

/**
 * A chat's instance choice, per system: the instances turned on in this chat (at least one). A system not listed has
 * no choice: every instance is on, and with several connected the agent asks which one to use.
 */
export const SessionInstances = z.record(SystemName, z.array(InstanceName).min(1));
export type SessionInstances = z.infer<typeof SessionInstances>;

/** A change to a chat's instance choice: the instances on for a system, or `null` to clear its choice. */
export const SessionInstancesPatch = z.record(SystemName, z.array(InstanceName).min(1).nullable());
export type SessionInstancesPatch = z.infer<typeof SessionInstancesPatch>;

/** The longest instance description an admin can write. */
export const INSTANCE_DESCRIPTION_MAX = 500;
/** The longest machine name an instance's hello may carry. */
export const MACHINE_NAME_MAX = 120;

/** A folder an instance serves (a root), as people and the agent read it. */
export const InstanceRoot = z.object({
  name: z.string(),
  /** Where it is on the instance's machine: an absolute path (or the root's URI when the system gave no path). */
  path: z.string(),
  /** Whether fns may change files under it; absent when the system didn't say. */
  writable: z.boolean().optional(),
});
export type InstanceRoot = z.infer<typeof InstanceRoot>;

/** One instance of a fleet, as a chat's settings and its agent see it. */
export const ChatInstance = z.object({
  name: InstanceName,
  /** Its admin's description, else the machine it runs on and its roots (`instanceDescription`). */
  description: z.string(),
  /** The machine it runs on, as its hello said. */
  machine: z.string().optional(),
  roots: z.array(InstanceRoot),
  connected: z.boolean(),
  /** Whether this chat uses it. */
  on: z.boolean(),
});
export type ChatInstance = z.infer<typeof ChatInstance>;

/** One root as a line: `"harness" E:/GitHub/x (read-only)`. */
export function rootLine(root: InstanceRoot): string {
  return `"${root.name}" ${root.path}${root.writable === false ? ' (read-only)' : root.writable === true ? ' (writable)' : ''}`;
}

/**
 * What an instance is, in words: its admin's description when there is one, else the machine it runs on and the roots it
 * serves (`on BagEnd, roots: "harness" E:/x (writable)`).
 */
export function instanceDescription(instance: { readonly description?: string | undefined; readonly machine?: string | undefined; readonly roots?: readonly InstanceRoot[] | undefined }): string {
  const own = instance.description?.trim() ?? '';
  if (own !== '') return own;
  const roots = instance.roots ?? [];
  const where = instance.machine === undefined || instance.machine === '' ? 'On an unnamed machine' : `On ${instance.machine}`;
  return roots.length === 0 ? `${where}.` : `${where}, roots: ${roots.map(rootLine).join(', ')}.`;
}

/**
 * The instances a chat uses of a system, among `all`: those its choice turns on, or every one when it has no choice for
 * the system. Undefined `choice` (no choice at all) is the same as no choice for the system.
 */
export function chatInstancesOn(choice: SessionInstances | undefined, system: SystemName, all: readonly InstanceName[]): readonly InstanceName[] {
  const chosen = choice?.[system];
  return chosen === undefined ? all : all.filter((name) => chosen.includes(name));
}

/** A chat's choice with a patch applied: a system set to its instances, `null` clearing it; undefined when none is left. */
export function patchInstances(choice: SessionInstances | undefined, patch: SessionInstancesPatch): SessionInstances | undefined {
  const kept = Object.entries(choice ?? {}).filter(([system]) => !(system in patch));
  const set = Object.entries(patch).flatMap(([system, instances]) => (instances === null ? [] : [[system, [...new Set(instances)]] as const]));
  const next = Object.fromEntries([...kept, ...set]);
  return Object.keys(next).length === 0 ? undefined : SessionInstances.parse(next);
}

/**
 * `hub/chat_instances`: the agent asks the person which instances of a fleet this chat should use. The person answers on
 * a card listing every instance (its description and roots), the ones the agent proposes ticked; what they tick becomes
 * the chat's choice for the system.
 */
export const ChatInstancesArgs = z.object({
  system: SystemName,
  /** The instances to propose, ticked on the card (the person may tick others). */
  instances: z.array(InstanceName).min(1),
  /** Why, in a sentence the person reads on the card. */
  why: z.string().max(300).optional(),
});
export type ChatInstancesArgs = z.infer<typeof ChatInstancesArgs>;

/** What the chat uses of the system now, as the person chose it. */
export const ChatInstancesResult = z.object({ system: SystemName, instances: z.array(InstanceName) });
export type ChatInstancesResult = z.infer<typeof ChatInstancesResult>;
