/**
 * Chat notices (`hub/notify_me`) on the mock hub: three in the Inbox (an urgent one with two buttons, one that takes a
 * reply, a quiet low one), the reply page's view of each, answering one (marked answered and resolved, as the hub
 * does), and the person's and admin's settings.
 */
import {
  MessageId, NOTIFY_ME_DEFAULT, Notification, SessionId, type ActorId, type AnswerNotice, type NoticeAnswered, type NoticeReplyView, type NotificationId, type NotifyMePerson,
  type NotifyMePersonView, type NotifyMeSettings, type NotifyMeSettingsView,
} from '@fnloom/core';

/** The chat the mock's notices come from. */
const CHAT = { session: SessionId.parse('ses_refactor'), title: 'Release 2.4' };

/** The mock's notices, by id, with how long they take an answer. */
export class MockNotices {
  readonly #owner: () => ActorId;
  readonly #now: number;
  readonly #answered = new Map<NotificationId, string>();
  person: NotifyMePerson = { allow: 'on', quiet: { from: '22:00', to: '07:00' } };
  settings: NotifyMeSettings = NOTIFY_ME_DEFAULT;

  constructor(owner: () => ActorId, now: number) {
    this.#owner = owner;
    this.#now = now;
  }

  /** The notices as Inbox items, newest first. */
  items(): Notification[] {
    const user = this.#owner();
    const base = { user, reason: 'chat-notice' as const, read: false, pushed: true, link: { session: CHAT.session } };
    return [
      Notification.parse({
        ...base, id: 'ntf_notice_deploy', title: 'Deploy is waiting on you', body: 'Staging passed all 412 checks. Deploy version 2.4 to production now?', urgency: 'high',
        actions: [{ id: 'deploy', title: 'Deploy' }, { id: 'hold', title: 'Hold' }], createdAt: this.#now - 60_000,
      }),
      Notification.parse({
        ...base, id: 'ntf_notice_venue', title: 'Which venue?', body: 'Both venues are free on the 14th. Which should I book, and for how many people?', reply: true,
        actions: [{ id: 'first', title: 'The first' }], createdAt: this.#now - 2 * 60_000,
      }),
      Notification.parse({ ...base, id: 'ntf_notice_backup', title: 'Backup finished', body: 'The nightly backup copied 3.1 GB to the archive.', urgency: 'low', read: true, createdAt: this.#now - 3 * 60_000 }),
    ];
  }

  /** The reply page's view of one. */
  view(notification: NotificationId): NoticeReplyView {
    const item = this.items().find((n) => n.id === notification);
    if (item === undefined) throw new Error(`no notice ${notification}`);
    const closed = this.#answered.get(notification);
    return {
      notification, title: item.title, body: item.body, chat: CHAT, actions: item.actions ?? [], reply: item.reply === true, expiresAt: this.#now + 24 * 60 * 60_000,
      ...(closed === undefined ? {} : { closed }),
    };
  }

  /** Answer one: it goes in as the person's message (the mock keeps only that it was answered). */
  answer(input: AnswerNotice): NoticeAnswered {
    if (this.#answered.has(input.notification)) throw new Error('It was answered already.');
    this.#answered.set(input.notification, 'It was answered already.');
    return { session: CHAT.session, message: MessageId.parse(`msg_notice_${String(this.#answered.size)}`) };
  }

  /** Whether one was answered, and how, for its Inbox item. */
  resolved(notification: Notification, input: AnswerNotice): Notification {
    const action = notification.actions?.find((a) => a.id === input.action);
    return { ...notification, read: true, resolved: action === undefined ? 'Replied' : `Answered: ${action.title}`, answered: { at: Date.now(), ...(action === undefined ? { reply: true as const } : { action: action.title }) } };
  }

  personView(): NotifyMePersonView {
    return { value: this.person, hub: { enabled: this.settings.enabled, device: this.settings.device, answers: this.settings.answers } };
  }

  settingsView(): NotifyMeSettingsView {
    return { value: this.settings };
  }
}
