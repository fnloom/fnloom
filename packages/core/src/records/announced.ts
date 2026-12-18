/** What a chat's model has been told about the systems (`Session.announcedSystems`, `TurnStart.announcedSystems`). */
import { z } from 'zod';
import { InstanceName, SystemName } from '../primitives.ts';
import { InstanceRoot } from './chat-instances.ts';

/**
 * Why a system the model was told about can't be used in a chat now: switched off in this chat, switched off by an
 * admin, not connected, waiting for a config, waiting for an admin's review, or removed (or no longer shared).
 */
export const SystemOffReason = z.enum(['chat', 'admin', 'disconnected', 'needs-config', 'held', 'removed']);
export type SystemOffReason = z.infer<typeof SystemOffReason>;

/**
 * A system as the model is told about it: its name, its label for people, and what it does (its contract's `about`
 * when it has one); `summary`, its one-line description, when that differs, for an agent that takes summaries.
 */
/**
 * One instance of a fleet as the model is told about it: its name (what `on` takes), what it is (an admin's
 * description, else its machine and roots), its roots, and whether this chat uses it.
 */
export const AnnouncedInstance = z.object({ name: InstanceName, description: z.string(), roots: z.array(InstanceRoot), on: z.boolean() });
export type AnnouncedInstance = z.infer<typeof AnnouncedInstance>;

export const AnnouncedSystem = z.object({
  name: SystemName, label: z.string(), description: z.string(), summary: z.string().optional(),
  /** A fleet's instances (a system with more than one), so the model knows which to use, or that it must ask. */
  instances: z.array(AnnouncedInstance).optional(),
});
export type AnnouncedSystem = z.infer<typeof AnnouncedSystem>;

/**
 * What a chat's model has been told about the systems. `prompt` is the set available at the chat's first turn, which
 * the system prompt lists as it was, so the prompt stays the same (and caches). `on` and `off` are the state as of the
 * last message: each later message that finds them changed says so in `<systems_changed>` and they are updated.
 */
export const AnnouncedSystems = z.object({
  prompt: z.array(AnnouncedSystem),
  on: z.array(SystemName),
  off: z.array(z.object({ name: SystemName, why: SystemOffReason })),
  /**
   * Each system's instances as of the last message (a system with one keeps that one, which the model isn't told, so a
   * fleet growing from it or shrinking to it is told by what changed); absent on snapshots kept before it was recorded.
   */
  instances: z.record(SystemName, z.array(AnnouncedInstance)).optional(),
});
export type AnnouncedSystems = z.infer<typeof AnnouncedSystems>;

/** One system that went on or off since the model was last told, with why in plain words. */
export const SystemChange = z.object({
  name: SystemName,
  reason: z.string(),
  /** For a system turned on that the system prompt doesn't list: what the model needs to know about it. */
  label: z.string().optional(),
  description: z.string().optional(),
});
export type SystemChange = z.infer<typeof SystemChange>;

/**
 * How one instance of a fleet changed since the model was last told: added (with what it is and its roots), gone,
 * turned on or off in this chat, described anew (its new description), or its roots changed (its roots now).
 */
export const InstanceChangeKind = z.enum(['added', 'removed', 'on', 'off', 'described', 'roots']);
export type InstanceChangeKind = z.infer<typeof InstanceChangeKind>;
export const InstanceChange = z.object({
  instance: InstanceName,
  change: InstanceChangeKind,
  description: z.string().optional(),
  roots: z.array(InstanceRoot).optional(),
});
export type InstanceChange = z.infer<typeof InstanceChange>;

/**
 * A fleet whose instances changed for the chat (one added or removed, described anew, its roots changed, turned on or
 * off here): the list now (empty: one instance is left, so it is no fleet), and what changed in it (`changes`; absent on
 * parts kept before it was recorded). `whole`: it just became a fleet, so the model, which never heard of its
 * instances, is told the whole list.
 */
export const SystemInstancesChange = z.object({
  name: SystemName, instances: z.array(AnnouncedInstance), changes: z.array(InstanceChange).optional(), whole: z.boolean().optional(),
});
export type SystemInstancesChange = z.infer<typeof SystemInstancesChange>;
