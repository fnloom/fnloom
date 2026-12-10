/**
 * `hub/chats_list` and `hub/chat_send`: an agent sees the recent chats its person can see, with their status, and
 * sends one a message by its key (`chat/chat-messages.ts`, `core/chat-messages.ts`). Both act as the run's person:
 * the list holds only the chats they may see, and a message goes only where they may send.
 */
import { ChatsListArgs, ChatSendArgs, type ClientInfo } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import { ChatSendRefused, listChats, sendToChat, type ChatSendDeps } from '../chat/chat-messages.ts';
import { ChatError } from '../chat/errors.ts';
import { fnError, RunRefused } from '../execution/errors.ts';
import type { HubFns } from '../execution/executors.ts';
import type { HubStore } from '../store/index.ts';

/** What the two fns read, each looked up when one runs. */
export interface ChatMessageFnDeps {
  readonly store: () => HubStore;
  readonly turns: () => ChatSendDeps['turns'];
  readonly runs: () => ChatSendDeps['runs'];
  readonly clock: () => number;
  /** `FNLOOM_CHAT_SEND_CHAIN_MAX`. */
  readonly chainMax: () => number;
}

/** Register `hub/chats_list` and `hub/chat_send`. */
export function registerChatMessageFns(fns: HubFns, deps: ChatMessageFnDeps): void {
  fns.register(hub.fns.chats_list, async (args, ctx) => {
    const info = ctx.request.run;
    return listChats(deps.store(), { viewer: info.user.id, self: info.session, now: deps.clock() }, ChatsListArgs.parse(args));
  });
  fns.register(hub.fns.chat_send, async (args, ctx) => {
    const store = deps.store();
    const info = ctx.request.run;
    const [chat, turn, parent] = await Promise.all([
      info.session === undefined ? undefined : store.table('sessions').get(info.session),
      store.table('turns').get(info.turn),
      info.parent === undefined ? undefined : store.table('runs').get(info.parent),
    ]);
    const now = deps.clock();
    // the message goes in as the sending turn's person, with their time and language
    const client: ClientInfo = turn?.client ?? { timeZone: info.user.timeZone, locale: info.user.locale, now };
    try {
      return await sendToChat(
        { store, turns: deps.turns(), runs: deps.runs(), clock: deps.clock, chainMax: deps.chainMax() },
        { run: { id: info.id, turn: info.turn, ...(info.parent === undefined ? {} : { parent: info.parent }) }, person: info.user.id, chat, agent: parent?.fn, client },
        ChatSendArgs.parse(args),
      );
    } catch (error) {
      // the model reads why, and picks another chat or tells the person
      if (error instanceof ChatSendRefused) throw new RunRefused(fnError('caller', error.message, `chat-send-${error.code}`));
      if (error instanceof ChatError) throw new RunRefused(fnError('caller', error.message, `chat-send-${error.code}`));
      throw error;
    }
  });
}
