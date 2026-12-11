/**
 * The chat settings policy on the hub (`core/chat-settings.ts`): kept as the hub option `chatSettingsPolicy`, read per
 * person (their groups from `memberships`), and enforced: a change to a locked setting is refused, whether it comes
 * from the chat settings panel, the `hub/session_update` fn, an A/B compare variant or the person's own view settings;
 * a new chat starts with the admin's defaults; and a chat's turns use the locked values whatever the chat holds, a chat
 * made before the lock too (`runningChat`, applied wherever a turn or run reads its chat; a locked priority where a
 * turn's limits are resolved, `execution/limits.ts`; locked compaction where the compactor reads its settings).
 */
import { reject } from '@ayepi/core';
import {
  CHAT_SETTINGS_POLICY_OPTION, changedSettings, EMPTY_CHAT_POLICY, lockedChat, lockedNotify, lockedAmong, lockedText, policyProblems, resolveChatPolicy,
  type ActorId, type ChatPolicyView, type ChatSettingKey, type ChatSettingsPatch, type ChatSettingsPolicy, type ChatSettingsPolicyView, type ChatViewPrefs, type Session,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';

/** The error code a change to a locked setting is refused with. */
export const SETTING_LOCKED = 'SETTING_LOCKED';

/** The policy as stored (none set: no rules). */
export async function readChatPolicy(store: HubStore): Promise<ChatSettingsPolicyView> {
  const row = await store.table('hubOptions').get(CHAT_SETTINGS_POLICY_OPTION);
  return row?.key === CHAT_SETTINGS_POLICY_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: EMPTY_CHAT_POLICY };
}

/** Store an admin's policy; one with a default that doesn't fit its setting (or a lock on a view) is refused. */
export async function setChatPolicy(store: HubStore, value: ChatSettingsPolicy, by: ActorId, now: number): Promise<ChatSettingsPolicyView> {
  const problems = policyProblems(value);
  if (problems.length > 0) throw reject(400, 'CHAT_POLICY_INVALID', problems.join(' '));
  await store.table('hubOptions').put({ key: CHAT_SETTINGS_POLICY_OPTION, value, setBy: by, updatedAt: now });
  return readChatPolicy(store);
}

/** A person's rules: everyone's, their groups', their own. */
export async function chatPolicyFor(store: HubStore, actor: ActorId): Promise<ChatPolicyView> {
  return resolvedFor(store, (await readChatPolicy(store)).value, actor);
}

/** Refuse a change to any of `keys` the person's rules lock (403, saying which). */
export function refuseLocked(view: ChatPolicyView, keys: readonly ChatSettingKey[]): void {
  const locked = lockedAmong(view, keys);
  if (locked.length > 0) throw reject(403, SETTING_LOCKED, lockedText(locked));
}

/** Refuse a change to a chat that touches a setting the person's rules lock. */
export async function refuseLockedPatch(store: HubStore, actor: ActorId, session: Session, patch: ChatSettingsPatch): Promise<void> {
  const keys = changedSettings(session, patch);
  if (keys.length === 0) return;
  refuseLocked(await chatPolicyFor(store, actor), keys);
}

/** Refuse a change to the person's own view settings (Detail, diffs) that their rules lock. */
export async function refuseLockedView(store: HubStore, actor: ActorId, before: ChatViewPrefs, after: ChatViewPrefs): Promise<void> {
  const keys: Array<'detail' | 'diffs'> = [];
  if (after.detail !== undefined && after.detail !== before.detail) keys.push('detail');
  if (after.diffs !== undefined && after.diffs !== before.diffs) keys.push('diffs');
  if (keys.length === 0) return;
  const view = await chatPolicyFor(store, actor);
  // keeping the admin's own value is no change
  refuseLocked(view, keys.filter((key) => after[key] !== view.settings[key]?.default));
}

/** A person's rules from the stored policy (their groups read only when the policy has rules for some). */
async function resolvedFor(store: HubStore, value: ChatSettingsPolicy, actor: ActorId): Promise<ChatPolicyView> {
  if (value.actors.length === 0) return resolveChatPolicy(value, { id: actor });
  const groups = new Set((await allRows(store.table('memberships'), { where: { user: actor } })).map((m) => m.group));
  return resolveChatPolicy(value, { id: actor, groups });
}

/**
 * A chat as its turns and runs use it: the settings its owner's admin locked are the admin's (`lockedChat`), and each
 * person hears about it as their own rules say (`lockedNotify`). Only read: the chat row keeps its own values.
 */
export async function runningChat(store: HubStore, session: Session): Promise<Session> {
  const { value } = await readChatPolicy(store);
  if (Object.keys(value.everyone).length === 0 && value.actors.length === 0) return session;
  const owner = await resolvedFor(store, value, session.owner);
  const participants = await Promise.all(session.participants.map(async (p) => {
    if (p.role === 'agent') return p;
    const notify = lockedNotify(p.notify, p.actor === session.owner ? owner : await resolvedFor(store, value, p.actor));
    return notify === p.notify ? p : { ...p, notify };
  }));
  return { ...lockedChat(session, owner), participants };
}
