/**
 * `hub/notify_me` (`core/notify-me.ts`): a chat's agent tells the chat's people something, in their Inbox, on their
 * devices, or both; and their answer (a button, a reply) comes back into the chat as their message.
 *
 * Who is told: the people of the chat (a subagent's: the chat it came from) whose notify choice for it takes this:
 * `all`, or `replies` for the person whose turn it is; never anyone outside the chat. The admin's setting (the hub
 * option `notifyMe`) can switch it off, keep it to some groups, keep it to the Inbox, and limit how often: per chat per
 * hour and per person per day, counted from `agentNotices` (a person's day also counts systems' notices to them,
 * `noticesToday`). Each person's own setting (`hub/notify_me`) can say Inbox only or off, and set quiet hours in which
 * their devices stay quiet (the Inbox still gets it). Systems' notices to people they name (`notifyPeople`) follow the
 * same choices and the same daily limit (`deviceHeld`, `noticesToday`).
 *
 * Answers: a notice with buttons or a reply, to a person who may send in the chat, takes one answer until it expires
 * (`tokenHours`). Its push carries a token made for it alone: 32 random bytes, kept only as its SHA-256 on the notice's
 * row, compared in constant time, dropped once used. The service worker posts a button press with it, no sign-in
 * needed (`respondNotification`); the Inbox and the reply page answer with the person's own sign-in
 * (`answerNotification`). Either way the notice is marked answered before the message goes in, so a replay, a second
 * button or a late reply is refused. The answer goes into the chat whose agent sent it; a subagent that has stopped
 * meanwhile hands it to the chat it came from.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ApiError } from '@ayepi/core';
import {
  ACTIVE_RUN_STATUSES, clamp, inQuietHours, NOTIFY_ME_ACTIONS_MAX, NOTIFY_ME_DEFAULT, NOTIFY_ME_OPTION, NOTIFY_ME_PERSON_DEFAULT, NOTIFY_ME_SETTING, NotifyMeArgs, NotifyMePerson, NotifyMeSettings, SUBAGENT_KEY,
  type ActorId, type AgentNotice, type AnswerNotice, type ClientInfo, type ContentRef, type Json, type NoticeAnswered, type NoticePush, type NoticeReplyView, type NotificationId, type NotificationLink,
  type NotifiedVia, type NotifyAction, type NotifyMeDelivery, type NotifyMePersonView, type NotifyMeResult, type NotifyMeSettingsView, type ResourceUri, type RespondNotice, type RunId, type Session,
  type SessionId, type UserInfo,
} from '@fnloom/core';
import type { Logger } from '@ayepi/log';
import type { EventBus } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import type { NotificationService, TurnService } from './index.ts';
import { runningChat } from './setting-policy.ts';
import { peopleOf } from './support.ts';

/** An hour and a day, in ms. */
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** How far up a subagent's chats are followed to the chat it came from. */
const MAX_DEPTH = 16;

/** Why `hub/notify_me` refused: the agent reads the message and tells the person in the chat instead. */
export class NotifyMeRefused extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'NotifyMeRefused';
    this.code = code;
  }
}

/** What the service reads. */
export interface NotifyMeDeps {
  readonly store: () => HubStore;
  readonly clock: () => number;
  readonly notifications: () => Pick<NotificationService, 'deliver'>;
  readonly turns: () => Pick<TurnService, 'send'>;
  /** Whether a person may open a resource. */
  readonly seesUri: (user: ActorId, uri: ResourceUri) => Promise<boolean>;
  /** A link to a file of the hub's, for a notice's picture, good for `ttl` ms (the notice's answer window). */
  readonly presign: (ref: ContentRef, name: string, ttl: number) => Promise<string>;
  readonly bus: () => Pick<EventBus, 'publish'>;
  readonly log: Pick<Logger, 'info' | 'warn'>;
  /** A token's bytes (tests give fixed ones). */
  readonly token?: () => string;
}

/** The run that calls the fn: its id, chat, turn and person. */
export interface NotifyMeCaller {
  readonly id: RunId;
  readonly session: SessionId | undefined;
  readonly user: UserInfo;
}

/**
 * Why a person's devices stay quiet for a notice, by the admin's settings and their own choice: `inbox-only` (the admin
 * keeps notices to the Inbox, or they chose Inbox only), `quiet` (their quiet hours, in their time zone), or undefined
 * when their devices may be reached. `hub/notify_me` and systems' notices to people (`notifyPeople`) both ask this.
 */
export function deviceHeld(settings: Pick<NotifyMeSettings, 'device'>, choice: NotifyMePerson, now: number, timeZone: string | undefined): 'inbox-only' | 'quiet' | undefined {
  if (!settings.device || choice.allow === 'inbox') return 'inbox-only';
  return inQuietHours(choice.quiet, now, timeZone) ? 'quiet' : undefined;
}

/**
 * How many notices a person has had in the last day, toward the admin's `perPersonDay`: chats' notices
 * (`hub/notify_me`) and systems' notices to them (`system-message`: `ctx.notify`, `ctx.runs.notify`,
 * `ctx.notifyPeople`), so neither gets round the limit through the other.
 */
export async function noticesToday(store: HubStore, user: ActorId, now: number): Promise<number> {
  const since = now - DAY;
  const chats = (await allRows(store.table('agentNotices'), { where: { user, createdAt: { gte: since } } })).length;
  const systems = (await allRows(store.table('notifications'), { where: { user, reason: 'system-message', createdAt: { gte: since } } })).length;
  return chats + systems;
}

/** A token's SHA-256, hex. */
function hashOf(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Whether a token matches a stored hash, compared in constant time. */
function matches(token: string, hash: string): boolean {
  const a = Buffer.from(hashOf(token), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A person's words in plain text: one line breaks kept, nothing else. */
function plain(text: string): string {
  // control characters (U+0000 to U+001F but the line break, and U+007F) become spaces
  return Array.from(text, (char) => { const code = char.charCodeAt(0); return (code <= 0x1f && code !== 0x0a) || code === 0x7f ? ' ' : char; }).join('').trim();
}

/** The admin's settings and each person's own, notices sent, and their answers. */
export class NotifyMeService {
  readonly #deps: NotifyMeDeps;

  constructor(deps: NotifyMeDeps) {
    this.#deps = deps;
  }

  // ─── Settings ──────────────────────────────────────────────────────────────

  /** The admin's settings in force (the defaults when none were saved). */
  async settings(): Promise<NotifyMeSettingsView> {
    const row = await this.#deps.store().table('hubOptions').get(NOTIFY_ME_OPTION);
    return row?.key === NOTIFY_ME_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: NOTIFY_ME_DEFAULT };
  }

  async setSettings(value: NotifyMeSettings, by: ActorId): Promise<NotifyMeSettingsView> {
    await this.#deps.store().table('hubOptions').put({ key: NOTIFY_ME_OPTION, value: NotifyMeSettings.parse(value), setBy: by, updatedAt: this.#deps.clock() });
    this.#deps.log.info('notify-me.settings', { by });
    return this.settings();
  }

  /** A person's own setting (on, with no quiet hours, until they choose). */
  async person(user: ActorId): Promise<NotifyMePerson> {
    const row = await this.#deps.store().table('actorSettings').get({ setting: NOTIFY_ME_SETTING, actor: user });
    const parsed = NotifyMePerson.safeParse(row?.value);
    return parsed.success ? parsed.data : NOTIFY_ME_PERSON_DEFAULT;
  }

  async personView(user: ActorId): Promise<NotifyMePersonView> {
    const { value } = await this.settings();
    return { value: await this.person(user), hub: { enabled: value.enabled, device: value.device, answers: value.answers } };
  }

  async setPerson(user: ActorId, value: NotifyMePerson): Promise<NotifyMePersonView> {
    const parsed = NotifyMePerson.parse(value);
    const json: Json = parsed.quiet === undefined ? { allow: parsed.allow } : { allow: parsed.allow, quiet: { from: parsed.quiet.from, to: parsed.quiet.to } };
    await this.#deps.store().table('actorSettings').put({ setting: NOTIFY_ME_SETTING, actor: user, value: json, setBy: user, updatedAt: this.#deps.clock() });
    return this.personView(user);
  }

  // ─── Sending ───────────────────────────────────────────────────────────────

  /** Notify the people of the caller's chat. Throws `NotifyMeRefused` with what the agent should know. */
  async send(caller: NotifyMeCaller, raw: unknown): Promise<NotifyMeResult> {
    const args = NotifyMeArgs.parse(raw);
    // a device shows two buttons at most, and Reply is one of them
    if ((args.actions?.length ?? 0) + (args.reply === true ? 1 : 0) > NOTIFY_ME_ACTIONS_MAX) {
      throw new NotifyMeRefused('buttons', 'A notification shows two buttons at most, and `reply` takes one of them: give one action with reply, or two without.');
    }
    const store = this.#deps.store();
    const now = this.#deps.clock();
    const { value: settings } = await this.settings();
    if (!settings.enabled) throw new NotifyMeRefused('off', 'An admin has turned off chat notifications on this hub. Tell the person here in the chat instead.');
    if (caller.session === undefined) throw new NotifyMeRefused('no-chat', 'hub/notify_me notifies the people of a chat, and this run is in no chat.');
    const chat = await store.table('sessions').get(caller.session);
    if (chat === undefined) throw new NotifyMeRefused('no-chat', 'This chat is gone.');
    const root = await this.#rootOf(chat);
    const link = await this.#link(args, root, caller.user.id);
    // the people of the chat who get its notifications: everyone who chose all, and the turn's person unless they chose none
    const people = peopleOf(await runningChat(store, root)).filter((p) => p.notify === 'all' || (p.notify === 'replies' && p.actor === caller.user.id));
    if (people.length === 0) throw new NotifyMeRefused('nobody', 'Nobody in this chat takes its notifications (their notification setting for this chat is off). Tell them here in the chat instead.');
    // the admin may keep it to some groups
    const allowed = settings.groups.length === 0 ? people : await this.#inGroups(people.map((p) => p.actor), settings.groups).then((set) => people.filter((p) => set.has(p.actor)));
    if (allowed.length === 0) throw new NotifyMeRefused('not-allowed', 'An admin allows chat notifications only for some groups, and the people of this chat are in none of them. Tell them here in the chat instead.');
    // the chat's limit, counted in calls (one call may reach several people)
    if (settings.perChatHour > 0) {
      const sent = await allRows(store.table('agentNotices'), { where: { session: root.id, createdAt: { gte: now - HOUR } } });
      const calls = new Set(sent.map((row) => row.run)).size;
      if (calls >= settings.perChatHour) throw new NotifyMeRefused('rate-chat', `This chat has sent ${String(calls)} notifications in the last hour, the most this hub allows. Don't try again for a while; tell the person here in the chat instead.`);
    }
    const choices = new Map<ActorId, NotifyMePerson>();
    for (const person of allowed) choices.set(person.actor, await this.person(person.actor));
    const willing = allowed.filter((p) => choices.get(p.actor)?.allow !== 'off');
    if (willing.length === 0) {
      throw new NotifyMeRefused('person-off', allowed.length === 1 ? 'The person has turned off notifications from chats. Tell them here in the chat instead.' : 'The people of this chat have turned off notifications from chats. Tell them here in the chat instead.');
    }
    const under: typeof willing = [];
    for (const person of willing) {
      if (settings.perPersonDay === 0 || await noticesToday(store, person.actor, now) < settings.perPersonDay) under.push(person);
    }
    if (under.length === 0) throw new NotifyMeRefused('rate-person', 'The person has had as many notifications from chats today as this hub allows. Tell them here in the chat instead.');
    const channels = new Set(args.channels ?? ['inbox', 'device']);
    const answerable = settings.answers && ((args.actions?.length ?? 0) > 0 || args.reply === true);
    const expiresAt = now + settings.tokenHours * HOUR;
    // its pictures' links last as long as its answer window, and no longer
    const pictures = await this.#pictures(args, caller.user.id, under.map((p) => p.actor), expiresAt - now);
    const delivered: NotifyMeDelivery[] = [];
    for (const person of under) {
      const choice = choices.get(person.actor) ?? NOTIFY_ME_PERSON_DEFAULT;
      const actor = await store.table('actors').get(person.actor);
      const name = actor?.name ?? 'Someone';
      const timeZone = actor?.kind === 'user' ? actor.timeZone : undefined;
      // why their devices aren't reached, if they aren't
      const held: NotifyMeDelivery['device'] | undefined = !channels.has('device') ? 'not-asked'
        : deviceHeld(settings, choice, now, timeZone ?? (person.actor === caller.user.id ? caller.user.timeZone : undefined));
      // a notice their devices can't take goes to the Inbox, whatever the agent asked: it is never lost
      const inbox = channels.has('inbox') || held !== undefined;
      const answers = answerable && (person.role === 'owner' || person.role === 'member');
      const notice = { actions: answers ? args.actions ?? [] : [], reply: answers && args.reply === true };
      let row: AgentNotice | undefined;
      const record = async (id: NotificationId, tokenHash: string | undefined): Promise<void> => {
        row = {
          id, user: person.actor, session: root.id, chat: chat.id, run: caller.id, title: args.title, body: clamp(plain(args.body), settings.bodyMax), inbox, actions: notice.actions, reply: notice.reply,
          ...(answers ? { expiresAt } : {}), ...(tokenHash === undefined ? {} : { tokenHash }), createdAt: now,
        };
        await store.table('agentNotices').put(row);
      };
      const result = await this.#deps.notifications().deliver({
        user: person.actor, reason: 'chat-notice', title: args.title, body: clamp(plain(args.body), settings.bodyMax), link,
        ...(args.urgency === undefined || args.urgency === 'normal' ? {} : { urgency: args.urgency }),
        ...(notice.actions.length === 0 ? {} : { actions: notice.actions }),
        ...(notice.reply ? { reply: true as const } : {}),
        // a tag replaces this chat's earlier notice of the tag (in the Inbox while unread, and on the device)
        ...(args.tag === undefined ? {} : { key: `notify:${root.id}:${args.tag}` }),
      }, {
        inbox, device: held === undefined, evenIfLooking: !channels.has('inbox'),
        extras: async (notification) => {
          const token = answers ? (this.#deps.token?.() ?? randomBytes(32).toString('base64url')) : undefined;
          // kept before the push leaves, so an answer can never arrive before its record
          await record(notification.id, token === undefined ? undefined : hashOf(token));
          const push: NoticePush = {
            ...notice, inbox, ...(token === undefined ? {} : { token }),
            ...(args.requireInteraction === true ? { requireInteraction: true } : {}),
            ...(args.silent === true ? { silent: true } : {}),
            ...(args.renotify === true ? { renotify: true } : {}),
            ...(pictures.image === undefined ? {} : { image: pictures.image }),
            ...(pictures.icon === undefined ? {} : { icon: pictures.icon }),
          };
          return { urgency: args.urgency ?? 'normal', notice: push };
        },
      });
      if (row === undefined) await record(result.notification.id, undefined);
      const device: NotifyMeDelivery['device'] = held ?? (result.device === 'sent' ? 'sent' : result.device === 'looking' ? 'looking' : 'no-device');
      delivered.push({ name, inbox, device });
      this.#deps.log.info('notify-me.sent', { run: caller.id, session: root.id, user: person.actor, notification: result.notification.id, inbox, device });
    }
    const skipped = willing.length - under.length;
    const offs = allowed.length - willing.length;
    const notes = [
      ...(offs > 0 ? [`${String(offs)} of the chat's people turned off notifications from chats and were not told.`] : []),
      ...(skipped > 0 ? [`${String(skipped)} had had as many notifications today as the hub allows and were not told.`] : []),
      ...(answerable && !settings.answers ? ['Answers are turned off on this hub, so no buttons or reply were offered.'] : []),
    ];
    return {
      people: delivered,
      ...(answerable ? { answers: { buttons: (args.actions ?? []).map((a) => a.id), reply: args.reply === true, until: expiresAt } } : {}),
      ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
    };
  }

  /** The chat a subagent's chat came from (the chat itself when it is no subagent's). */
  async #rootOf(chat: Session): Promise<Session> {
    let at = chat;
    for (let depth = 0; at.subagent?.chat !== undefined && depth < MAX_DEPTH; depth++) {
      const up = await this.#deps.store().table('sessions').get(at.subagent.chat);
      if (up === undefined) break;
      at = up;
    }
    return at;
  }

  /** Where the notice leads: the chat, or a run, resource or message in it, each checked. */
  async #link(args: NotifyMeArgs, root: Session, by: ActorId): Promise<NotificationLink> {
    const given = args.link ?? {};
    const keys = (['run', 'resource', 'message'] as const).filter((key) => given[key] !== undefined);
    if (keys.length > 1) throw new NotifyMeRefused('link', 'Give `link` at most one of run, resource or message.');
    const store = this.#deps.store();
    if (given.run !== undefined) {
      const run = await store.table('runs').get(given.run);
      const where = run?.session === undefined ? undefined : await store.table('sessions').get(run.session);
      if (where === undefined || (await this.#rootOf(where)).id !== root.id) throw new NotifyMeRefused('link', `Run ${given.run} is not a run of this chat: a notice may lead only to this chat's own runs.`);
      return { session: root.id, open: { run: given.run } };
    }
    if (given.message !== undefined) {
      const message = await store.table('messages').get(given.message);
      if (message?.session !== root.id) throw new NotifyMeRefused('link', `Message ${given.message} is not a message of this chat.`);
      return { session: root.id, open: { message: given.message } };
    }
    if (given.resource !== undefined) {
      const known = await store.table('resources').get(given.resource);
      // one the run's own person may not open reads as one that isn't there
      if (known === undefined || !(await this.#deps.seesUri(by, given.resource))) throw new NotifyMeRefused('link', `There is no resource ${given.resource}.`);
      // every person told must be able to open it: checked with the people below (`#pictures` checks pictures the same way)
      for (const person of peopleOf(root)) {
        if (!(await this.#deps.seesUri(person.actor, given.resource))) throw new NotifyMeRefused('link', `Not everyone in this chat may open ${given.resource}, so a notice can't lead there.`);
      }
      return { session: root.id, open: { resource: given.resource } };
    }
    return { session: root.id };
  }

  /**
   * Links to the notice's pictures, good for `ttl` ms (its answer window, `tokenHours`, and no longer): image resources
   * of the hub every person told may open; never a web address.
   */
  async #pictures(args: NotifyMeArgs, by: ActorId, people: readonly ActorId[], ttl: number): Promise<{ image?: string; icon?: string }> {
    const out: { image?: string; icon?: string } = {};
    for (const which of ['image', 'icon'] as const) {
      const uri = args[which];
      if (uri === undefined) continue;
      const row = await this.#deps.store().table('resources').get(uri);
      // one the run's own person may not open reads as one that isn't there
      const raw = row !== undefined && (await this.#deps.seesUri(by, uri)) ? row.raw : undefined;
      if (raw === undefined || !raw.mime.startsWith('image/')) throw new NotifyMeRefused('picture', `${which}: ${uri} is not an image resource of this hub. Give the uri of an image the person may open, never a web address.`);
      for (const person of people) {
        if (!(await this.#deps.seesUri(person, uri))) throw new NotifyMeRefused('picture', `${which}: not everyone told may open ${uri}.`);
      }
      out[which] = await this.#deps.presign(raw, `${which}.${raw.mime.slice('image/'.length).replace(/[^a-z0-9]/gi, '') || 'png'}`, ttl);
    }
    return out;
  }

  /** Which of some people are in one of some groups. */
  async #inGroups(people: readonly ActorId[], groups: readonly ActorId[]): Promise<Set<ActorId>> {
    const found = new Set<ActorId>();
    for (const group of groups) {
      for (const membership of await allRows(this.#deps.store().table('memberships'), { where: { group } })) {
        if (people.includes(membership.user)) found.add(membership.user);
      }
    }
    return found;
  }

  // ─── Answers ───────────────────────────────────────────────────────────────

  /** A notice of the person's as the reply page shows it. */
  async view(notification: NotificationId, user: ActorId): Promise<NoticeReplyView> {
    const notice = await this.#own(notification, user);
    const chat = await this.#deps.store().table('sessions').get(notice.session);
    const closed = await this.#closed(notice);
    return {
      notification: notice.id, title: notice.title, body: notice.body, chat: { session: notice.session, title: chat?.title ?? 'Chat' }, actions: notice.actions, reply: notice.reply,
      ...(closed === undefined ? {} : { closed }), ...(notice.expiresAt === undefined ? {} : { expiresAt: notice.expiresAt }),
    };
  }

  /** Answer a notice of the person's, signed in (the Inbox, the reply page). */
  async answer(input: AnswerNotice, user: ActorId): Promise<NoticeAnswered> {
    const notice = await this.#own(input.notification, user);
    const closed = await this.#closed(notice);
    if (closed !== undefined) throw new ApiError(409, 'NOTICE_CLOSED', closed);
    return this.#take(notice, input);
  }

  /**
   * Answer a notice with its token, from the service worker: the token must be the notice's own, unused and not
   * expired. Every refusal says the same and changes nothing, so a guess learns nothing.
   */
  async respond(input: RespondNotice): Promise<NoticeAnswered> {
    const refused = new ApiError(401, 'NOTICE_TOKEN', 'This notification can no longer be answered. Open the chat to answer there.');
    const notice = await this.#deps.store().table('agentNotices').get(input.notification);
    if (notice?.tokenHash === undefined || !matches(input.token, notice.tokenHash)) {
      this.#deps.log.warn('notify-me.token.refused', { notification: input.notification });
      throw refused;
    }
    if ((await this.#closed(notice)) !== undefined) throw refused;
    // a button press only: a reply is written on the reply page, signed in
    if (input.reply !== undefined) throw new ApiError(422, 'NOTICE_REPLY', 'A reply is sent from the reply page.');
    return this.#take(notice, input);
  }

  /** The person's own notice, or not found (another's reads as none). */
  async #own(notification: NotificationId, user: ActorId): Promise<AgentNotice> {
    const notice = await this.#deps.store().table('agentNotices').get(notification);
    if (notice?.user !== user) throw new ApiError(404, 'NO_NOTICE', 'There is no such notification.');
    return notice;
  }

  /** Why a notice takes no answer now, or undefined when it does. */
  async #closed(notice: AgentNotice): Promise<string | undefined> {
    if (notice.answered !== undefined) return 'It was answered already.';
    if (notice.expiresAt === undefined || (notice.actions.length === 0 && !notice.reply)) return 'It takes no answer.';
    if (this.#deps.clock() >= notice.expiresAt) return 'It expired. Answer in the chat instead.';
    if (!(await this.settings()).value.answers) return 'Answers to notifications are turned off on this hub. Answer in the chat instead.';
    return undefined;
  }

  /** Take one answer: mark the notice answered (once, in a transaction), then send it into its chat as the person's message. */
  async #take(notice: AgentNotice, input: AnswerNotice): Promise<NoticeAnswered> {
    const action: NotifyAction | undefined = input.action === undefined ? undefined : notice.actions.find((a) => a.id === input.action);
    if ((input.action === undefined) === (input.reply === undefined)) throw new ApiError(422, 'NOTICE_ANSWER', 'Answer with one button or a reply.');
    if (input.action !== undefined && action === undefined) throw new ApiError(422, 'NOTICE_ACTION', 'That notification has no such button.');
    if (input.reply !== undefined && !notice.reply) throw new ApiError(422, 'NOTICE_REPLY', 'That notification takes no reply.');
    const store = this.#deps.store();
    const at = this.#deps.clock();
    const answered = { at, ...(action === undefined ? { reply: true as const } : { action: action.title }) };
    const taken = await store.tx(async (tx) => {
      const row = await tx.table('agentNotices').get(notice.id);
      if (row === undefined || row.answered !== undefined) return false;
      const { tokenHash: _used, ...rest } = row;
      await tx.table('agentNotices').put({ ...rest, answered });
      return true;
    });
    if (!taken) throw new ApiError(409, 'NOTICE_CLOSED', 'It was answered already.');
    const via: NotifiedVia = { notification: notice.id, title: notice.title, ...(action === undefined ? { reply: true as const } : { action }) };
    const text = action?.title ?? plain(input.reply ?? '');
    try {
      const session = await this.#target(notice);
      const sent = await this.#deps.turns().send({ session, author: notice.user, parts: [{ type: 'text', text }], client: await this.#client(notice.user, at), notified: via });
      await this.#resolveInbox(notice, action === undefined ? 'Replied' : `Answered: ${action.title}`, answered);
      this.#deps.log.info('notify-me.answered', { notification: notice.id, user: notice.user, session, action: action?.id ?? null, reply: action === undefined });
      return { session, message: sent.message.id };
    } catch (error) {
      // the message didn't go in: the notice takes its answer again (its token is spent, so from the app)
      await store.table('agentNotices').put(notice.tokenHash === undefined ? notice : (({ tokenHash: _t, ...rest }) => rest)(notice));
      throw error;
    }
  }

  /** The chat an answer goes into: the sending agent's, unless it was a subagent that has stopped, then the chat it came from. */
  async #target(notice: AgentNotice): Promise<SessionId> {
    if (notice.chat === notice.session) return notice.session;
    const working = await allRows(this.#deps.store().table('runs'), { where: { session: notice.chat, key: SUBAGENT_KEY, status: { in: ACTIVE_RUN_STATUSES } } });
    return working.length > 0 ? notice.chat : notice.session;
  }

  /** The person's time zone and locale for their message. */
  async #client(user: ActorId, now: number): Promise<ClientInfo> {
    const actor = await this.#deps.store().table('actors').get(user);
    const timeZone = actor?.kind === 'user' ? actor.timeZone ?? 'UTC' : 'UTC';
    return { timeZone, locale: 'en', now };
  }

  /** Mark the notice's Inbox item answered and read, so open inboxes update. */
  async #resolveInbox(notice: AgentNotice, outcome: string, answered: NonNullable<AgentNotice['answered']>): Promise<void> {
    if (!notice.inbox) return;
    const table = this.#deps.store().table('notifications');
    const row = await table.get(notice.id);
    if (row === undefined) return;
    const updated = await table.update(notice.id, { read: true, resolved: outcome, answered });
    this.#deps.bus().publish('notification', { notification: updated });
  }
}
