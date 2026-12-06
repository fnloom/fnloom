/**
 * Chat suggestions (`core/chat-suggestions.ts`): the admin's setting, kept as the hub option `chatSuggestions`.
 * Everyone signed in reads it; admins set it. Nothing stored means off.
 */
import { plugin } from '@ayepi/plugin';
import { chatSuggestionsSlice } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { readChatSuggestions, setChatSuggestions } from '../../chat/chat-suggestions.ts';
import type { FullHandlers } from './access.ts';
import type { systemsPlugin } from './systems.ts';

/** The chat suggestions plugin. Requires the systems plugin, which binds `adminOnly`. */
export function chatSuggestionsPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  return plugin({ name: 'web.chatSuggestions', spec: chatSuggestionsSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof chatSuggestionsSlice> => ({
      chatSuggestions: () => readChatSuggestions(hub.store),
      setChatSuggestions: ({ data, user }) => setChatSuggestions(hub.store, data.value, user.id, hub.clock()),
    }));
}
