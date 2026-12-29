/**
 * `hub/notify_me`: a chat's agent tells the chat's own person (or people) something: an Inbox item, a notification on
 * their devices (web push), or both. It never reaches anyone outside the chat: its recipients are the chat's people
 * who get its notifications (`Participant.notify`), and in a subagent's chat, the people of the chat it came from.
 *
 * A notice may offer up to two buttons and a text reply. Pressing one, or replying, comes back into the chat as a
 * message from that person, marked as sent from the notification (`ChatMessage.notified`), so the agent reads what
 * was pressed. The service worker posts a button press with a token made for that one notification and person: kept
 * hashed on the hub, good once, for a while (`NotifyMeSettings.tokenHours`). A reply is written on the app's reply page
 * (`/reply?n=<id>`), with the person's own sign-in.
 *
 * The admin switches it on or off (for everyone, or only some groups), limits how often (per chat per hour, per person
 * per day), and chooses whether it may reach devices and take answers (`NotifyMeSettings`, the hub option
 * `notifyMe`). Each person chooses whether chats may notify them, only in the Inbox, or not at all, and quiet hours in
 * which their devices stay quiet (`NotifyMePerson`, their setting `hub/notify_me`).
 */
import { z } from 'zod';
import { ActorId, MessageId, NotificationId, QualifiedName, RunId, SessionId, Timestamp } from './primitives.ts';
import { ResourceUri } from './resources.ts';
import { TimeOfDay } from './update-control.ts';
import { NOTIFY_REPLY_ACTION } from './push.ts';

// the Reply button's id is in the worker-safe leaf (`@fnloom/core/push`); the barrel still exports it from here
export { NOTIFY_REPLY_ACTION };

/** The fn. */
export const NOTIFY_ME_FN = QualifiedName.parse('hub/notify_me');

/** The hub option the admin's settings are kept under. */
export const NOTIFY_ME_OPTION = 'notifyMe';

/** The person setting a person's own choice is kept under (`actorSettings`). */
export const NOTIFY_ME_SETTING = QualifiedName.parse('hub/notify_me');

/** The longest title. */
export const NOTIFY_ME_TITLE_MAX = 80;
/** The longest body an admin may allow; their own limit (`bodyMax`) is at most this. */
export const NOTIFY_ME_BODY_CAP = 500;
/** The most buttons a notice offers: two show on every platform that shows buttons at all. */
export const NOTIFY_ME_ACTIONS_MAX = 2;
/** The longest button label. */
export const NOTIFY_ME_ACTION_TITLE_MAX = 24;
/** The longest reply a person may send from a notice. */
export const NOTIFY_ME_REPLY_MAX = 2_000;
/** The longest tag. */
export const NOTIFY_ME_TAG_MAX = 64;
/** The element the model reads a message sent from a notice in. */
export const NOTIFIED_MESSAGE_TAG = 'via_notification';

/** Where a notice goes: the Inbox, the person's devices (web push), or both. */
export const NOTIFY_CHANNELS = ['inbox', 'device'] as const;
export const NotifyChannel = z.enum(NOTIFY_CHANNELS);
export type NotifyChannel = z.infer<typeof NotifyChannel>;

/** How urgent a notice is: the push's `Urgency` header, and how the Inbox shows it. */
export const NOTIFY_URGENCIES = ['low', 'normal', 'high'] as const;
export const NotifyUrgency = z.enum(NOTIFY_URGENCIES);
export type NotifyUrgency = z.infer<typeof NotifyUrgency>;

/** A button on a notice: the id the agent reads back, and its label. */
export const NotifyAction = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, 'An action id is lower case letters, digits, - and _, starting with a letter.')
    .refine((id) => id !== NOTIFY_REPLY_ACTION, `"${NOTIFY_REPLY_ACTION}" is the Reply button's id: use reply: true for a text reply.`)
    .describe('What you read back when it is pressed (`yes`, `stop_job`).'),
  title: z.string().trim().min(1).max(NOTIFY_ME_ACTION_TITLE_MAX).describe(`The button's label, a word or two (at most ${String(NOTIFY_ME_ACTION_TITLE_MAX)} characters).`),
});
export type NotifyAction = z.infer<typeof NotifyAction>;

/** Where opening a notice leads, inside its chat: the chat itself unless one of these is given. */
export const NotifyMeLink = z.object({
  run: RunId.optional().describe('A run of this chat (its `run` id): opens over the chat.'),
  resource: ResourceUri.optional().describe('A resource the person may open (its uri): opens over the chat.'),
  message: MessageId.optional().describe('A message of this chat (its id).'),
});
export type NotifyMeLink = z.infer<typeof NotifyMeLink>;

/** What platforms do with a notice's device options, for the fn's words and the docs. */
export const NOTIFY_PLATFORMS = 'Platforms differ: Android Chrome and desktop Chrome and Edge show buttons (two at most), `image`, `requireInteraction` and `renotify`; Firefox shows no buttons on most systems; an iPhone or iPad (the app installed to the home screen, iOS 16.4+) shows only the title, body and icon: no buttons, image, requireInteraction or silent, so a reply or press is made by opening the notice instead. `urgency` is a hint to the push service: `low` may wait until the device wakes, `high` is delivered at once.';

/** `hub/notify_me`'s args. */
export const NotifyMeArgs = z.object({
  title: z.string().trim().min(1).max(NOTIFY_ME_TITLE_MAX).describe(`A short headline, plain text (at most ${String(NOTIFY_ME_TITLE_MAX)} characters): "Report ready", "Your approval is waiting".`),
  body: z.string().trim().min(1).max(NOTIFY_ME_BODY_CAP).describe('One or two plain sentences: what happened and what, if anything, the person should do. No markdown. The hub cuts a longer one at its limit (the admin\'s, 160 characters unless changed).'),
  channels: z.array(NotifyChannel).min(1).max(2).optional().describe('Where it goes: `inbox` (the hub\'s Inbox), `device` (a notification on their phone and computers) or both (the default). Give only one when the person asked for that ("just put it in my inbox", "ping my phone").'),
  link: NotifyMeLink.optional().describe('What opening it shows: this chat (the default), or one run, resource or message in it. Give at most one.'),
  urgency: NotifyUrgency.optional().describe('`low` (can wait: the device may hold it until it wakes), `normal` (the default) or `high` (needs them soon: delivered at once and marked in the Inbox).'),
  actions: z.array(NotifyAction).max(NOTIFY_ME_ACTIONS_MAX).optional().describe('Up to two buttons. A press comes back into this chat as the person\'s message, marked with the button. Shown in the Inbox and on Android and desktop Chrome; not on iPhone.'),
  reply: z.boolean().optional().describe('Offer a Reply button that opens a small reply page: what the person writes comes back into this chat as their message.'),
  requireInteraction: z.boolean().optional().describe('Keep it on screen until they act on it (desktop Chrome and Edge; ignored elsewhere). Only for something that needs them now.'),
  silent: z.boolean().optional().describe('Show it with no sound or vibration (ignored on iPhone).'),
  tag: z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/i).max(NOTIFY_ME_TAG_MAX).optional().describe('A notice with the same tag from this chat replaces the earlier one on the device and in the Inbox while it is unread ("build-status").'),
  renotify: z.boolean().optional().describe('With `tag`: buzz again when it replaces an earlier one (otherwise the replacement is quiet).'),
  image: ResourceUri.optional().describe('A picture to show large in it (Android and desktop Chrome): a hub image resource the person may open, by its uri. Never a web address.'),
  icon: ResourceUri.optional().describe('A small picture in place of the app\'s icon: a hub image resource the person may open, by its uri. Never a web address.'),
});
export type NotifyMeArgs = z.infer<typeof NotifyMeArgs>;

/** How one person was reached. */
export const NotifyMeDelivery = z.object({
  name: z.string().describe('The person.'),
  inbox: z.boolean().describe('Whether it went to their Inbox.'),
  device: z.enum(['sent', 'no-device', 'not-asked', 'inbox-only', 'quiet', 'off', 'looking']).describe('Their devices: `sent`; `no-device` (none set up for notifications); `not-asked` (you asked for the Inbox only); `inbox-only` (they or the admin keep chat notices to the Inbox); `quiet` (their quiet hours: the Inbox has it); `looking` (they have this chat open now).'),
});
export type NotifyMeDelivery = z.infer<typeof NotifyMeDelivery>;

/** What `hub/notify_me` answers. */
export const NotifyMeResult = z.object({
  people: z.array(NotifyMeDelivery),
  answers: z.object({
    buttons: z.array(z.string()),
    reply: z.boolean(),
    until: Timestamp.describe('Until when an answer is taken (ms since 1970).'),
  }).optional().describe('What the person may answer with: their answer comes later, as a message in this chat. Absent: no buttons or reply were offered, or the admin turned answers off.'),
  note: z.string().optional(),
});
export type NotifyMeResult = z.infer<typeof NotifyMeResult>;

/** Hours in which a person's devices stay quiet, in their own time zone: from `from` to `to` (across midnight when `to` is earlier). */
export const QuietHours = z.object({ from: TimeOfDay, to: TimeOfDay });
export type QuietHours = z.infer<typeof QuietHours>;

/** A person's choice: whether chats may notify them (`on`), only in the Inbox (`inbox`), or not at all (`off`). */
export const NOTIFY_ME_ALLOWS = ['on', 'inbox', 'off'] as const;
export const NotifyMeAllow = z.enum(NOTIFY_ME_ALLOWS);
export type NotifyMeAllow = z.infer<typeof NotifyMeAllow>;

/** A person's own setting (`hub/notify_me`). */
export const NotifyMePerson = z.object({
  allow: NotifyMeAllow,
  /** Their devices stay quiet in these hours; the Inbox still gets everything. */
  quiet: QuietHours.optional(),
});
export type NotifyMePerson = z.infer<typeof NotifyMePerson>;

/** A person's setting when they haven't chosen. */
export const NOTIFY_ME_PERSON_DEFAULT: NotifyMePerson = { allow: 'on' };

/** The admin's settings (the hub option `notifyMe`). */
export const NotifyMeSettings = z.object({
  /** Whether agents may notify people at all. */
  enabled: z.boolean(),
  /** Only people in one of these groups may be notified; empty: everyone. */
  groups: z.array(ActorId).max(50),
  /** The most notices one chat may send in an hour (0: no limit). */
  perChatHour: z.number().int().min(0).max(1_000),
  /** The most notices one person may get in a day, from all chats (0: no limit). */
  perPersonDay: z.number().int().min(0).max(10_000),
  /** Whether notices may reach devices (web push); off, they go to the Inbox only. */
  device: z.boolean(),
  /** Whether people may answer notices (buttons, reply). */
  answers: z.boolean(),
  /** How long a notice takes an answer, in hours. */
  tokenHours: z.number().int().min(1).max(24 * 14),
  /** The longest body, in characters. */
  bodyMax: z.number().int().min(40).max(NOTIFY_ME_BODY_CAP),
});
export type NotifyMeSettings = z.infer<typeof NotifyMeSettings>;

/** On, five a chat an hour and twenty a person a day, to devices, answers taken for a day, bodies of 160 characters. */
export const NOTIFY_ME_DEFAULT: NotifyMeSettings = { enabled: true, groups: [], perChatHour: 5, perPersonDay: 20, device: true, answers: true, tokenHours: 24, bodyMax: 160 };

/** The admin's settings in force, with who set them. */
export const NotifyMeSettingsView = z.object({ value: NotifyMeSettings, setBy: ActorId.optional(), updatedAt: Timestamp.optional() });
export type NotifyMeSettingsView = z.infer<typeof NotifyMeSettingsView>;

/** A person's setting, with what the admin allows (so the page can say why a choice does nothing). */
export const NotifyMePersonView = z.object({ value: NotifyMePerson, hub: NotifyMeSettings.pick({ enabled: true, device: true, answers: true }) });
export type NotifyMePersonView = z.infer<typeof NotifyMePersonView>;

/** What became of a notice's answer, kept on its Inbox item. */
export const NotifyAnswered = z.object({ at: Timestamp, action: z.string().optional(), reply: z.literal(true).optional() });
export type NotifyAnswered = z.infer<typeof NotifyAnswered>;

/**
 * A notice's record on the hub, one per person reached (its id is the notification's): the chat it is from, for the
 * rate limits, and its answer token's hash while one may be given.
 */
export const AgentNotice = z.object({
  id: NotificationId,
  user: ActorId,
  /** The chat whose people it reached (a subagent's: the chat it came from). */
  session: SessionId,
  /** The chat its answer goes into: where the agent that sent it works (a subagent's own chat). */
  chat: SessionId,
  run: RunId,
  title: z.string(),
  body: z.string(),
  /** Whether it went to the Inbox (else it lives only here and on the device). */
  inbox: z.boolean(),
  actions: z.array(NotifyAction),
  reply: z.boolean(),
  /** The answer token's SHA-256 (hex), while answers are taken. */
  tokenHash: z.string().optional(),
  expiresAt: Timestamp.optional(),
  answered: NotifyAnswered.optional(),
  createdAt: Timestamp,
});
export type AgentNotice = z.infer<typeof AgentNotice>;

/** A message a person sent from a notice (`ChatMessage.notified`): which notice, and the button pressed or that it is a reply. */
export const NotifiedVia = z.object({
  notification: NotificationId,
  /** The notice's title, as the person saw it. */
  title: z.string(),
  action: NotifyAction.optional(),
  reply: z.literal(true).optional(),
});
export type NotifiedVia = z.infer<typeof NotifiedVia>;

/** Answering a notice from the app (the Inbox's buttons, the reply page), signed in. */
export const AnswerNotice = z.object({
  notification: NotificationId,
  action: z.string().min(1).max(32).optional(),
  reply: z.string().trim().min(1).max(NOTIFY_ME_REPLY_MAX).optional(),
});
export type AnswerNotice = z.infer<typeof AnswerNotice>;

/** Answering a notice from the service worker, with the notice's token instead of a sign-in. */
export const RespondNotice = AnswerNotice.extend({ token: z.string().min(20).max(200) });
export type RespondNotice = z.infer<typeof RespondNotice>;

/** Where an answer went. */
export const NoticeAnswered = z.object({ session: SessionId, message: MessageId });
export type NoticeAnswered = z.infer<typeof NoticeAnswered>;

/** What the reply page shows of a notice. */
export const NoticeReplyView = z.object({
  notification: NotificationId,
  title: z.string(),
  body: z.string(),
  chat: z.object({ session: SessionId, title: z.string() }),
  actions: z.array(NotifyAction),
  reply: z.boolean(),
  /** Why no answer is taken any more, when none is: answered already, expired, or answers turned off. */
  closed: z.string().optional(),
  expiresAt: Timestamp.optional(),
});
export type NoticeReplyView = z.infer<typeof NoticeReplyView>;

/** Text safe inside an XML attribute. */
function attribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Text safe inside an XML element. */
function body(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The note the model reads with every message sent from a notice. */
export const NOTIFIED_MESSAGE_NOTE = 'The person sent this from a notification you sent them with hub/notify_me: a button they pressed, or their reply.';

/**
 * A message sent from a notice as the model reads it:
 * `<via_notification notification="Deploy waiting" button="Approve" action="approve" note="…">Approve</via_notification>`.
 */
export function notifiedMessageXml(via: NotifiedVia, text: string): string {
  const attrs = [
    `notification="${attribute(via.title)}"`,
    ...(via.action === undefined ? [] : [`button="${attribute(via.action.title)}"`, `action="${attribute(via.action.id)}"`]),
    ...(via.reply === true ? ['reply="true"'] : []),
    `note="${attribute(NOTIFIED_MESSAGE_NOTE)}"`,
  ];
  return `<${NOTIFIED_MESSAGE_TAG} ${attrs.join(' ')}>\n${body(text)}\n</${NOTIFIED_MESSAGE_TAG}>`;
}

/** The words a chat shows on a message sent from a notice: "via notification: Approve" or "via notification: reply". */
export function notifiedLabel(via: NotifiedVia): string {
  return via.action === undefined ? 'via notification: reply' : `via notification: ${via.action.title}`;
}

/** Minutes since midnight of a time of day. */
function minutesOf(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** The time of day at an instant in a time zone, in minutes since midnight (UTC for a zone the runtime doesn't know). */
export function minuteOfDay(at: number, timeZone: string | undefined): number {
  const parts = (zone: string) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  let found: Intl.DateTimeFormatPart[];
  try { found = parts(timeZone ?? 'UTC'); } catch { found = parts('UTC'); }
  const hour = Number(found.find((p) => p.type === 'hour')?.value ?? 0);
  const minute = Number(found.find((p) => p.type === 'minute')?.value ?? 0);
  return hour * 60 + minute;
}

/** Whether an instant falls in quiet hours, in the person's time zone. Equal ends mean no quiet hours. */
export function inQuietHours(quiet: QuietHours | undefined, at: number, timeZone: string | undefined): boolean {
  if (quiet === undefined) return false;
  const from = minutesOf(quiet.from);
  const to = minutesOf(quiet.to);
  if (from === to) return false;
  const now = minuteOfDay(at, timeZone);
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/**
 * What a chat notice's push carries besides the notification (`PushPayload.notice`), for the service worker: its
 * buttons and reply, the answer token, and the device options. Pictures are links to the hub's own files, good for the
 * notice's answer window (`tokenHours`) and no longer.
 */
export const NoticePush = z.object({
  /** Whether it is in the person's Inbox too (a click then opens it there, marking it read), else on the device only. */
  inbox: z.boolean(),
  actions: z.array(NotifyAction).max(NOTIFY_ME_ACTIONS_MAX),
  reply: z.boolean(),
  /** The answer token: good once, for this notice and this person only. Absent when no answer is taken. */
  token: z.string().optional(),
  requireInteraction: z.boolean().optional(),
  silent: z.boolean().optional(),
  renotify: z.boolean().optional(),
  /** A link to the picture shown large, on the hub. */
  image: z.string().optional(),
  /** A link to the small picture shown in place of the app's icon, on the hub. */
  icon: z.string().optional(),
});
export type NoticePush = z.infer<typeof NoticePush>;
