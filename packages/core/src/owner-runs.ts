/**
 * Runs a system starts by itself, as the owners of its kinds' fns, and the notices it sends people (`runs` grant,
 * `ctx.runs` and `ctx.notify` in the SDK). Outside any run a system may list the fns of its own kinds (`kindFns`),
 * start one as its owner in a sessionless turn (`startRun`, idempotent by `key`) and tell that owner how it went
 * (`notifyOwner`); inside a run it may tell the run's own person something (`notify`). None of it reaches anyone else.
 */
import { z } from 'zod';
import { ActorId, Json, Priority, QualifiedName, RunId, Timestamp, TurnId, Usd } from './primitives.ts';
import { NOTIFICATION_KEY, NotificationAlso, NotificationLink, NotificationTone } from './records/content.ts';
import { RunStatus } from './run.ts';
import { EventId } from './events.ts';

/** The most fns `kindFns` gives in one page. */
export const KIND_FNS_PAGE = 100;

/** The most characters a notice's title holds. */
export const NOTICE_TITLE = 120;

/** The most characters a notice's body may be sent with; the hub clamps what it keeps to `NOTIFICATION_BODY`. */
export const NOTICE_BODY_SENT = 2000;

/** Which of a system's kind fns `kindFns` lists: those of one of its kinds, a page at a time. */
export const KindFnsQuery = z.object({
  /** One of the asking system's own kinds (`schedule/schedule`). */
  kind: QualifiedName,
  /** Only fns saved (or whose availability moved) at or after this, and those removed since. */
  changedSince: Timestamp.optional(),
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(KIND_FNS_PAGE).optional(),
});
export type KindFnsQuery = z.infer<typeof KindFnsQuery>;

/** A fn of one of a system's kinds as the hub lists it: its owner, title, version and payload (JSON: the SDK parses it). */
export const KindFnWire = z.object({
  fn: QualifiedName,
  kind: QualifiedName,
  /** The person who owns it: whom its runs are started as and whom `notifyOwner` reaches. */
  owner: ActorId,
  /** What people call it ("Weekly sales summary"). */
  title: z.string(),
  /** Its version, from 1, counting every save. */
  version: z.number().int().min(1),
  payload: Json,
  /** Removed since `changedSince` (its last version's payload is given). */
  removed: z.boolean(),
  updatedAt: Timestamp,
});
export type KindFnWire = z.infer<typeof KindFnWire>;

/** One page of `kindFns`. */
export const KindFnsPage = z.object({ items: z.array(KindFnWire), cursor: z.string().optional() });
export type KindFnsPage = z.infer<typeof KindFnsPage>;

/** The most characters a start key holds. */
export const START_KEY = 200;

/** A run of a kind's fn, started by its system as the fn's owner (`startRun`). */
export const StartAsOwner = z.object({
  /** The fn: one of the asking system's own kinds'. */
  fn: QualifiedName,
  /** Checked by the hub against the args its kind's `describe` gives the fn. */
  args: Json,
  /** The same key is the same run: a retried or doubled start returns the first one's run, never a second. */
  key: z.string().min(1).max(START_KEY),
  /** Default `background`, so people's chats go first. */
  priority: Priority.extract(['background', 'interactive']).optional(),
  /** The most the run may spend: lowers the turn's own budget. */
  maxSpend: Usd.positive().optional(),
  /**
   * The IANA time zone the run happens in (a schedule's own zone): its `ctx.run.time` and `ctx.run.user.timeZone`. The
   * owner's zone when left out, or when the hub doesn't know the one given.
   */
  timeZone: z.string().min(1).max(64).optional(),
  /**
   * The event the run reacts to (the trigger engine's runs). The hub checks the event exists, then stamps the chain's
   * depth from it and the started fn as its trigger, so every event the run (or a run below it) causes carries both.
   */
  cause: EventId.optional(),
});
export type StartAsOwner = z.infer<typeof StartAsOwner>;

/** The run `startRun` started (or had already started under the same key), its turn, and its status now. */
export const StartedRun = z.object({ run: RunId, turn: TurnId, status: RunStatus });
export type StartedRun = z.infer<typeof StartedRun>;

/**
 * A notice a system sends one person: the run's (`notify`) or a kind fn's owner (`notifyOwner`). Its links may lead to
 * a run of that person's or to one of the system's own pages; the hub refuses any other. `body` longer than
 * `NOTIFICATION_BODY` is clamped on a word boundary.
 */
export const SystemNotice = z.object({
  title: z.string().min(1).max(NOTICE_TITLE),
  body: z.string().max(NOTICE_BODY_SENT),
  tone: NotificationTone.optional(),
  link: NotificationLink.optional(),
  also: NotificationAlso.optional(),
  /** A later notice of the same key from the same system replaces this one while it is unread (and is its push tag). */
  key: z.string().min(1).max(NOTIFICATION_KEY - 64).optional(),
});
export type SystemNotice = z.infer<typeof SystemNotice>;

// ─── Notices to other people, the hub's capabilities, the audit log ──────────

/** The most people and groups one `notifyPeople` call names. */
export const NOTIFY_PEOPLE_MAX = 50;

/** The most people and groups a `notifyPeople` call's `within` names. */
export const NOTIFY_WITHIN_MAX = 200;

/**
 * A notice a system sends people it names (`notifyPeople`, the `notify` grant): people or groups (each group stands
 * for its members), only those of whom may see records of `audience` (one of the system's own types) are told. Each
 * person's own notification choice (`hub/notify_me`) and the admin's daily limit apply.
 */
export const PeopleNoticeRequest = z.object({
  /** People or groups, at most `NOTIFY_PEOPLE_MAX`. */
  to: z.array(ActorId).min(1).max(NOTIFY_PEOPLE_MAX),
  notice: SystemNotice,
  /** One of the asking system's own types: only people who may see its records are told. */
  audience: QualifiedName,
  /**
   * People and groups (groups standing for their members) the people told must be among, such as a board's members:
   * anyone else is skipped (`not-within`). Absent: no such limit.
   */
  within: z.array(ActorId).min(1).max(NOTIFY_WITHIN_MAX).optional(),
  /** The run asking, when it comes from inside one (`ctx.notifyPeople` in a fn). */
  run: RunId.optional(),
});
export type PeopleNoticeRequest = z.infer<typeof PeopleNoticeRequest>;

/**
 * Why `notifyPeople` didn't tell someone: `not-a-person` (a system, agent or MCP actor), `cannot-see` (they may not
 * see the audience type's records, or can no longer use the hub), `not-within` (not among `within`), `off` (they turned notifications off), `rate` (they
 * had as many today as the hub allows), `unknown` (no such actor).
 */
export const PeopleNoticeSkip = z.enum(['not-a-person', 'cannot-see', 'not-within', 'off', 'rate', 'unknown']);
export type PeopleNoticeSkip = z.infer<typeof PeopleNoticeSkip>;

/** Whom `notifyPeople` told (each person once, groups expanded) and whom it skipped, with why. */
export const PeopleNoticed = z.object({
  sent: z.array(ActorId),
  skipped: z.array(z.object({ actor: ActorId, why: PeopleNoticeSkip })),
});
export type PeopleNoticed = z.infer<typeof PeopleNoticed>;

/** The hub's capabilities (`hubCapabilities`): their names (`people.manage`, `audit.export`). */
export const HubCapabilityList = z.object({ capabilities: z.array(z.string()) });
export type HubCapabilityList = z.infer<typeof HubCapabilityList>;

/** The most characters an audit entry's `detail` holds, as JSON. */
export const AUDIT_DETAIL_MAX = 4000;

/** An audit entry's action: lower case words joined by dots (`task.state`, `board.member-added`). */
export const AUDIT_ACTION_PATTERN = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/;

/**
 * Something a system did that belongs in the hub's audit log (`systemAudit`, the `audit` grant): what (`action`), to
 * what (`target`), on whose behalf (`actor`, when the system acted for someone), with a little `detail`.
 */
export const SystemAuditEntry = z.object({
  action: z.string().min(1).max(64).regex(AUDIT_ACTION_PATTERN, 'an action is lower case words joined by dots (task.state)'),
  target: z.object({ type: z.string().min(1).max(200), id: z.string().min(1).max(200) }),
  actor: ActorId.optional(),
  detail: Json.refine((value) => JSON.stringify(value).length <= AUDIT_DETAIL_MAX, `an audit entry's detail holds at most ${String(AUDIT_DETAIL_MAX)} characters of JSON`).optional(),
});
export type SystemAuditEntry = z.infer<typeof SystemAuditEntry>;

/** An audit entry on the link, with the run it comes from when it comes from inside one. */
export const SystemAuditRequest = z.object({ entry: SystemAuditEntry, run: RunId.optional() });
export type SystemAuditRequest = z.infer<typeof SystemAuditRequest>;

/** Whether the hub kept it: `false` on a hub whose audit log doesn't keep systems' entries (no `audit.systems` capability). */
export const SystemAudited = z.object({ recorded: z.boolean() });
export type SystemAudited = z.infer<typeof SystemAudited>;
