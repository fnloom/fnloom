/**
 * `hub/chats_list` and `hub/chat_send`: an agent sees the recent chats its person can see, with their status, whether
 * they are archived and when each was last active, and sends a message to one or more by their keys
 * (`chat/chat-messages.ts`, `core/chat-messages.ts`). Both act as the run's person: the list holds only the chats they
 * may see, and a message goes only where they may send.
 *
 * `hub/chat_send` always asks first (`approval: { preview: true, remember: true }`): its card lists each chat with how it
 * stands and what sending would do there (a `chats` preview part), each ticked, and the person picks which get the
 * message (the approval's `ask` fills `to` with the ticked keys). No chat mode or classifier skips that card; only the
 * person's own "Always" for the fn does (`policies.ownAllow`).
 */
import { ChatsListArgs, ChatSendArgs, PreviewPart, type ApprovalPreview, type ChatSendTarget, type ClientInfo, type GinTypeDef, type ProposalAsk, type Run, type UserInfo } from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import { ChatSendRefused, listChats, sendTargets, sendToChats, type ChatSendDeps, type ChatSender } from '../chat/chat-messages.ts';
import { ChatError } from '../chat/errors.ts';
import { fnError, RunRefused } from '../execution/errors.ts';
import type { HubFns } from '../execution/executors.ts';
import type { HubPreview } from '../execution/ports.ts';
import type { HubStore } from '../store/index.ts';

/** What the two fns read, each looked up when one runs. */
export interface ChatMessageFnDeps {
  readonly store: () => HubStore;
  readonly turns: () => ChatSendDeps['turns'];
  readonly clock: () => number;
  /** `FNLOOM_CHAT_SEND_CHAIN_MAX`. */
  readonly chainMax: () => number;
  /** `FNLOOM_CHAT_SEND_IDLE_UNTICK`: a chat idle longer starts unticked on the card (0: only archived ones). */
  readonly idleUntick?: () => number;
}

/** Who sends, for a `hub/chat_send` run: its person, the chat it is in, the agent fn calling it, and the turn's time and language. */
async function senderFor(store: HubStore, run: Pick<Run, 'id' | 'turn' | 'parent' | 'session'>, user: UserInfo, now: number): Promise<ChatSender> {
  const [chat, turn, parent] = await Promise.all([
    run.session === undefined ? undefined : store.table('sessions').get(run.session),
    store.table('turns').get(run.turn),
    run.parent === undefined ? undefined : store.table('runs').get(run.parent),
  ]);
  // the message goes in as the sending turn's person, with their time and language
  const client: ClientInfo = turn?.client ?? { timeZone: user.timeZone, locale: user.locale, now };
  return { run: { id: run.id, turn: run.turn, ...(run.parent === undefined ? {} : { parent: run.parent }) }, person: user.id, chat, agent: parent?.fn, client };
}

/** The card's form: the chats that may take the message, each a choice, at least one ticked; its value becomes `to`. */
function pickOf(targets: readonly ChatSendTarget[]): ProposalAsk {
  const text: GinTypeDef = { name: 'text' };
  const values = Object.fromEntries(targets.filter((one) => one.cantSend === undefined).map((one) => [one.key, one.key]));
  return {
    type: { name: 'list', generic: { V: { name: 'enum', generic: { V: text }, options: { values } } }, options: { minLength: 1 } },
    into: 'to', label: 'Send to', remember: true,
  };
}

/** A run's approval card: who gets the message, what it says, each chat ticked to pick from. */
export async function chatSendPreview(deps: ChatMessageFnDeps, run: Run, user: UserInfo): Promise<HubPreview> {
  const store = deps.store();
  const args = ChatSendArgs.safeParse(run.args);
  if (!args.success) return { refused: { status: 'failed', error: fnError('caller', 'The message names no chats.', 'chat-send-not-found') } };
  const targets = await sendTargets({ store, chainMax: deps.chainMax(), clock: deps.clock, idleUntick: deps.idleUntick?.() ?? 0 }, await senderFor(store, run, user, deps.clock()), args.data);
  const sendable = targets.filter((one) => one.cantSend === undefined);
  if (sendable.length === 0) {
    const why = targets.map((one) => `${one.name}: ${one.cantSend ?? ''}`).join(' ');
    return { refused: { status: 'failed', error: fnError('caller', `None of these chats can take a message. ${why}`, 'chat-send-refused') } };
  }
  const unticked = sendable.filter((one) => one.unticked !== undefined).length;
  const parts: PreviewPart[] = [
    PreviewPart.parse({ type: 'chats', chats: targets }),
    { type: 'text', text: `**Message**\n\n${args.data.text.split('\n').map((line) => `> ${line}`).join('\n')}` },
    ...(unticked === 0 ? [] : [{ type: 'text' as const, text: `${unticked === 1 ? 'One chat starts' : `${String(unticked)} chats start`} unticked (archived or idle a while): sending wakes it with a paid turn, so tick it only if it needs the message.` }]),
  ];
  const preview: ApprovalPreview = {
    title: sendable.length === 1 ? `Send a message to "${sendable[0]?.name ?? ''}"?` : `Send a message to ${String(sendable.length)} chats?`,
    parts, irreversible: false,
  };
  return { preview, ask: pickOf(targets) };
}

/** Register `hub/chats_list` and `hub/chat_send`. */
export function registerChatMessageFns(fns: HubFns, deps: ChatMessageFnDeps): void {
  fns.register(hub.fns.chats_list, async (args, ctx) => {
    const info = ctx.request.run;
    return listChats(deps.store(), { viewer: info.user.id, self: info.session, now: deps.clock() }, ChatsListArgs.parse(args));
  });
  fns.registerPreview(hub.fns.chat_send, (run, user) => chatSendPreview(deps, run, user));
  fns.register(hub.fns.chat_send, async (args, ctx) => {
    const store = deps.store();
    const info = ctx.request.run;
    const sender = await senderFor(store, { id: info.id, turn: info.turn, parent: info.parent, session: info.session }, info.user, deps.clock());
    // the card the person answered, when one asked: the chats it listed (those left unticked are skipped)
    const card = ctx.request.approved?.preview.parts.find((part) => part.type === 'chats');
    try {
      return await sendToChats(
        { store, turns: deps.turns(), clock: deps.clock, chainMax: deps.chainMax() }, sender, ChatSendArgs.parse(args), card?.type === 'chats' ? card.chats : undefined,
      );
    } catch (error) {
      // the model reads why, and picks another chat or tells the person
      if (error instanceof ChatSendRefused) throw new RunRefused(fnError('caller', error.message, `chat-send-${error.code}`));
      if (error instanceof ChatError) throw new RunRefused(fnError('caller', error.message, `chat-send-${error.code}`));
      throw error;
    }
  });
}
