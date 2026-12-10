/**
 * A person's chat view preferences (which kinds of card start collapsed, how diffs show, hiding reasoning): kept as
 * their actor setting `hub/chat_view`, so they follow the person to every chat and device. Each person reads and sets
 * only their own.
 */
import { plugin } from '@ayepi/plugin';
import { CHAT_VIEW_SETTING, ChatViewPrefs, chatViewSlice, Json, type ActorId } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import type { HubStore } from '../../store/index.ts';
import type { FullHandlers } from './access.ts';
import type { systemsPlugin } from './systems.ts';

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
      setMyChatView: ({ data, user }) => setChatView(hub.store, user.id, data, hub.clock()),
    }));
}
