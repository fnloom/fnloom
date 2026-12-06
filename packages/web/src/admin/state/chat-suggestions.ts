/**
 * Chat suggestions after an agent's turn (Settings › Hub, admins): on or off, at most how many per turn, and how many
 * characters of the end of the conversation the Chat suggestions role's model reads (`core/chat-suggestions.ts`).
 */
import type { ChatSuggestionsSetting, ChatSuggestionsView } from '@fnloom/core';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { AdminApi } from '../api.ts';

/** The callers the card uses. */
export type ChatSuggestionsApi = Pick<AdminApi, 'chatSuggestions' | 'setChatSuggestions'>;

/** The setting, and saving it. */
export class ChatSuggestionsStore {
  readonly #api: ChatSuggestionsApi;
  readonly setting = new Loaded<ChatSuggestionsView>();
  readonly save = new Task();

  constructor(api: ChatSuggestionsApi) {
    this.#api = api;
  }

  /** Fetch it (quietly when shown already). */
  load(): Promise<void> {
    return this.setting.load(() => this.#api.chatSuggestions.call({}), 'Couldn’t load the chat suggestions setting.', this.setting.value.value !== undefined);
  }

  /** Save it. */
  async set(value: ChatSuggestionsSetting): Promise<Outcome<ChatSuggestionsView>> {
    const done = await this.save.run(() => this.#api.setChatSuggestions.call({ value }), 'Couldn’t save the chat suggestions setting.');
    if (done.ok) { this.setting.set(done.value); }
    return done;
  }
}
