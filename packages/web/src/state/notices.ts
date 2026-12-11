/**
 * Chat notices (`hub/notify_me`) in the app: answering one from the Inbox (a button) or the reply page (a button or a
 * reply), what the reply page shows of one, the person's own setting (Settings › Notifications: let chats notify me on,
 * Inbox only or off, and quiet hours) and the admin's (Settings › Hub: on or off and for which groups, how often,
 * devices, answers and how long they are taken, body length).
 */
import type { AnswerNotice, NoticeAnswered, NoticeReplyView, NotificationId, NotifyMePerson, NotifyMePersonView, NotifyMeSettings, NotifyMeSettingsView } from '@fnloom/core';
import { ref } from 'vue';
import type { NotificationsApi } from '../api/notifications.ts';
import { Loaded, Task, type Outcome } from './loaded.ts';

/** The callers it uses. */
export type NoticesApi = Pick<NotificationsApi, 'noticeReply' | 'answerNotification' | 'myNotifyMe' | 'setMyNotifyMe' | 'notifyMeSettings' | 'setNotifyMeSettings'>;

/** Chat notices: answers, the reply page, and both settings. */
export class NoticesStore {
  readonly #api: NoticesApi;
  /** The notice the reply page shows. */
  readonly reply = new Loaded<NoticeReplyView>();
  /** Answering one (a button or a reply). */
  readonly answering = new Task();
  /** The notice being answered now, so only its buttons show busy. */
  readonly answeringId = ref<NotificationId | undefined>(undefined);
  /** The person's own setting, with what the admin allows. */
  readonly mine = new Loaded<NotifyMePersonView>();
  readonly savingMine = new Task();
  /** The admin's settings. */
  readonly hub = new Loaded<NotifyMeSettingsView>();
  readonly savingHub = new Task();

  constructor(api: NoticesApi) {
    this.#api = api;
  }

  /** Fetch a notice for the reply page. */
  loadReply(notification: NotificationId): Promise<void> {
    return this.reply.load(() => this.#api.noticeReply.call({ notification }), 'Couldn’t load this notification.');
  }

  /** Answer a notice with a button or a reply: it goes into its chat as your message. */
  async answer(input: AnswerNotice): Promise<Outcome<NoticeAnswered>> {
    this.answeringId.value = input.notification;
    try {
      const done = await this.answering.run(() => this.#api.answerNotification.call(input), 'Couldn’t send your answer.');
      // the page shows it answered
      if (done.ok && this.reply.value.value?.notification === input.notification) { this.reply.set({ ...this.reply.value.value, closed: 'It was answered already.' }); }
      return done;
    } finally {
      this.answeringId.value = undefined;
    }
  }

  loadMine(): Promise<void> {
    return this.mine.load(() => this.#api.myNotifyMe.call({}), 'Couldn’t load your notification settings.', this.mine.value.value !== undefined);
  }

  async setMine(value: NotifyMePerson): Promise<Outcome<NotifyMePersonView>> {
    const done = await this.savingMine.run(() => this.#api.setMyNotifyMe.call({ value }), 'Couldn’t save your notification settings.');
    if (done.ok) { this.mine.set(done.value); }
    return done;
  }

  loadHub(): Promise<void> {
    return this.hub.load(() => this.#api.notifyMeSettings.call({}), 'Couldn’t load the chat notification settings.', this.hub.value.value !== undefined);
  }

  async setHub(value: NotifyMeSettings): Promise<Outcome<NotifyMeSettingsView>> {
    const done = await this.savingHub.run(() => this.#api.setNotifyMeSettings.call({ value }), 'Couldn’t save the chat notification settings.');
    if (done.ok) { this.hub.set(done.value); }
    return done;
  }
}
