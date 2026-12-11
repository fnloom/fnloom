/**
 * A person's chat view preferences (which kinds of card start collapsed, how diffs show, the Detail level, which chat
 * settings sections are open): kept as their actor setting `hub/chat_view`, so they follow the person to every chat
 * and device. Each person reads and sets only their own; a setting their admin locked can't change. And the chat
 * settings policy (`chat/setting-policy.ts`): each person reads their own rules, admins read and set the policy.
 */
import { plugin } from '@ayepi/plugin';
import { CHAT_VIEW_SETTING, ChatViewPrefs, chatViewSlice, Json, type ActorId } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import type { HubStore } from '../../store/index.ts';
import type { FullHandlers } from './access.ts';
import type { systemsPlugin } from './systems.ts';
import { chatPolicyFor, readChatPolicy, refuseLockedView, setChatPolicy } from '../../chat/setting-policy.ts';

/** A person's preferences as stored; a stored value that no longer fits reads as none. */
export async function readChatView(store: HubStore, actor: ActorId): Promise<ChatViewPrefs> {
  const row = await store.table('actorSettings').get({ setting: CHAT_VIEW_SETTING, actor });
  const parsed = ChatViewPrefs.safeParse(row?.value);
  return parsed.success ? parsed.data : {};
}

/** Store a person's preferences, replacing what they had. */
export async function setChatView(store: HubStore, actor: ActorId, value: ChatViewPrefs, now: number): Promise<ChatViewPrefs> {
  const clean = ChatViewPrefs.parse(value);
  await store.table('actorSettings').put({ setting: CHAT_VIEW_SETTING, actor, value: Json.parse(JSON.parse(JSON.stringify(clean))), setBy: actor, updatedAt: now });
  return readChatView(store, actor);
}

/** The chat view plugin. Requires the systems plugin, which binds the auth it uses. */
export function chatViewPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  return plugin({ name: 'web.chatView', spec: chatViewSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof chatViewSlice> => ({
      myChatView: ({ user }) => readChatView(hub.store, user.id),
      setMyChatView: async ({ data, user }) => {
        await refuseLockedView(hub.store, user.id, await readChatView(hub.store, user.id), data);
        return setChatView(hub.store, user.id, data, hub.clock());
      },
      myChatPolicy: ({ user }) => chatPolicyFor(hub.store, user.id),
      chatSettingsPolicy: () => readChatPolicy(hub.store),
      setChatSettingsPolicy: ({ data, user }) => setChatPolicy(hub.store, data.value, user.id, hub.clock()),
    }));
}
