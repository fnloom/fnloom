/**
 * The chat settings policy's stored shape (`chat-settings.ts` has the settings and the rules for using it): the
 * setting keys, an admin's rule per setting, the policy for everyone and per person or group, and a person's resolved
 * view. Kept apart, with nothing but primitives, so the hub option list (`suggestions.ts`) can name it without loading
 * the chat modes.
 */
import { z } from 'zod';
import { ActorId, Json, Timestamp } from './primitives.ts';

/** Every chat setting an admin's policy covers. */
export const CHAT_SETTING_KEYS = [
  'detail', 'diffs', 'agent', 'model', 'reasoningEffort', 'reasoningKeep', 'mode', 'fnMode', 'instructions', 'contextor', 'citations',
  'systems', 'priority', 'cost', 'compaction', 'notify', 'people',
] as const;
export const ChatSettingKey = z.enum(CHAT_SETTING_KEYS);
export type ChatSettingKey = z.infer<typeof ChatSettingKey>;

/** The hub option the policy is kept under. */
export const CHAT_SETTINGS_POLICY_OPTION = 'chatSettingsPolicy';

/** An admin's rule for one setting; each left out says nothing (a later rule, or the hub's own, decides). */
export const ChatSettingRule = z.object({ default: Json.optional(), lock: z.boolean().optional(), hide: z.boolean().optional() });
export type ChatSettingRule = z.infer<typeof ChatSettingRule>;

/** Rules by setting. */
export const ChatSettingRules = z.partialRecord(ChatSettingKey, ChatSettingRule);
export type ChatSettingRules = z.infer<typeof ChatSettingRules>;

/** The policy: the rules for everyone, then rules for people and groups (a person's own win over their groups'). */
export const ChatSettingsPolicy = z.object({
  everyone: ChatSettingRules,
  actors: z.array(z.object({ actor: ActorId, rules: ChatSettingRules })).max(500),
});
export type ChatSettingsPolicy = z.infer<typeof ChatSettingsPolicy>;

/** No rules: every setting as the hub has it. */
export const EMPTY_CHAT_POLICY: ChatSettingsPolicy = { everyone: {}, actors: [] };

/** The policy as stored, with who set it. */
export const ChatSettingsPolicyView = z.object({ value: ChatSettingsPolicy, setBy: ActorId.optional(), updatedAt: Timestamp.optional() });
export type ChatSettingsPolicyView = z.infer<typeof ChatSettingsPolicyView>;

/** One setting for one person: its admin default (if any), and whether it is locked or hidden for them. */
export const ChatSettingState = z.object({ default: Json.optional(), locked: z.boolean(), hidden: z.boolean() });
export type ChatSettingState = z.infer<typeof ChatSettingState>;

/** A person's resolved rules: only the settings an admin said something about. */
export const ChatPolicyView = z.object({ settings: z.partialRecord(ChatSettingKey, ChatSettingState) });
export type ChatPolicyView = z.infer<typeof ChatPolicyView>;
