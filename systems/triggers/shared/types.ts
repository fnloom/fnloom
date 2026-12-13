/**
 * The triggers system's own shapes, zod first: a trigger's payload (what it listens to, its condition and check, what
 * it runs with which args, its window, limits and how its owner hears about it), a firing record, and a trigger as the
 * chat and the pages show it. The hub reads only `on.events`, `on.tests`, `on.types` and `paused` (`TriggerListen` in
 * core); everything else is this system's. The contract (`index.ts`) makes them gin with `ginAs`.
 */
import { z } from 'zod';
import { ActorId, EventPattern, GinExprDef, GinTypeDef, Json, QualifiedName, RunId, Timestamp, TRIGGER_EVENTS_MAX, Usd } from '@fnloom/core';

/** Which settled firings the owner is told about (as a schedule's). */
export const Notify = z.enum(['always', 'failed', 'never']);
export type Notify = z.infer<typeof Notify>;

/** How a trigger gathers events before it fires. */
export const WindowMode = z.enum(['each', 'debounce', 'batch', 'once']);
export type WindowMode = z.infer<typeof WindowMode>;

/** How a read fn's result decides a `check`: truthy, has rows (a list or a table's `rows`), or is empty. */
export const CheckPass = z.enum(['truthy', 'rows', 'empty']);
export type CheckPass = z.infer<typeof CheckPass>;

/** An optional read fn run after `when` passes, inside the firing's run: its result decides whether it fires. */
export const TriggerCheck = z.object({
  fn: QualifiedName,
  /** A gin program over `event` whose result is the read fn's args. */
  args: GinExprDef,
  pass: CheckPass.default('truthy'),
}).strict();
export type TriggerCheck = z.infer<typeof TriggerCheck>;

/** What a trigger listens to and when it reacts. */
export const TriggerOn = z.object({
  /** Event names, families (`*\/mail.received`) or a system's every event (`tasks/*`). */
  events: z.array(EventPattern).min(1).max(TRIGGER_EVENTS_MAX),
  /** A pure gin program over `event` giving a bool: no fn calls, cheap. Absent: every event. */
  when: GinExprDef.optional(),
  /** The words `when` was written from. */
  whenAsked: z.string().min(1).optional(),
  check: TriggerCheck.optional(),
  /** Whether it hears test events (`hub/event_emit_test`). */
  tests: z.boolean().optional(),
  /** The payload type its programs were checked against (one event, or one family); absent when they differ. */
  payload: GinTypeDef.optional(),
  /** Each event name's payload type hash at that check (the catalog's `typeHash`), so the hub can say when one changes. */
  types: z.record(z.string(), z.string()).optional(),
  /** Payload fields outsiders write (a mail subject): fenced in the args the target gets. */
  untrusted: z.array(z.string()).optional(),
}).strict();
export type TriggerOn = z.infer<typeof TriggerOn>;

/** What a trigger does: one fn, with args a gin program works out from the event. */
export const TriggerDo = z.object({
  fn: QualifiedName,
  /** A gin program over `event` (and `events`, `trigger`, `previous`) whose result is `fn`'s args. */
  args: GinExprDef,
  argsAsked: z.string().min(1).optional(),
}).strict();
export type TriggerDo = z.infer<typeof TriggerDo>;

/** How events are gathered per key (default: each event fires once). */
export const TriggerWindow = z.object({
  /** A gin program over `event` giving the key text; default the event's subject key. */
  key: GinExprDef.optional(),
  mode: WindowMode.default('each'),
  /** Debounce: the quiet time; batch: the window (ms). */
  ms: z.number().int().min(1_000).max(86_400_000).optional(),
  /** Batch: the most events one firing takes (default 100). */
  max: z.number().int().min(1).max(1_000).optional(),
  /** The least time between two firings of one key (ms). */
  cooldown: z.number().int().min(0).max(30 * 86_400_000).optional(),
}).strict();
export type TriggerWindow = z.infer<typeof TriggerWindow>;

/** A trigger's own limits, under the admin's caps. */
export const TriggerLimits = z.object({
  perHour: z.number().int().min(1).optional(),
  perDay: z.number().int().min(1).optional(),
  /** The most one firing may spend (USD): it lowers the run's budget. */
  maxSpend: Usd.positive().optional(),
  /** The most its firings may spend in a day (USD). */
  spendPerDay: Usd.positive().optional(),
  /** Firings running at once. */
  parallel: z.number().int().min(1).max(16).optional(),
}).strict();
export type TriggerLimits = z.infer<typeof TriggerLimits>;

/** A trigger: the payload of a `triggers/trigger` fn. */
export const TriggerPayload = z.object({
  on: TriggerOn,
  do: TriggerDo,
  window: TriggerWindow.optional(),
  limits: TriggerLimits.default({}),
  notify: Notify.default('failed'),
  /** It may fire on events its own runs caused; only with `once` or a cooldown. */
  selfFire: z.boolean().optional(),
  /** Events older than the backlog limit when they arrive are skipped (stale alerts help nobody). */
  skipBacklog: z.boolean().optional(),
  /** Who paused it, when, until when, and why. */
  paused: z.object({ at: Timestamp, by: ActorId, until: Timestamp.optional(), why: z.string().max(300).optional() }).strict().optional(),
  /** Its owner let its runs go ahead without asking: who and when (`hub/fns_allow_runs` keeps the policy). */
  runsAllowed: z.object({ at: Timestamp, by: ActorId }).strict().optional(),
}).strict().superRefine((payload, ctx) => {
  const mode = payload.window?.mode ?? 'each';
  if (payload.selfFire === true && mode !== 'once' && (payload.window?.cooldown ?? 0) === 0) {
    ctx.addIssue({ code: 'custom', path: ['selfFire'], message: 'A trigger may fire on what its own runs cause only with `window.mode: once` or a `window.cooldown`.' });
  }
  if ((mode === 'debounce' || mode === 'batch') && payload.window?.ms === undefined) {
    ctx.addIssue({ code: 'custom', path: ['window', 'ms'], message: `${mode} needs \`window.ms\`: how long it waits.` });
  }
});
export type TriggerPayload = z.infer<typeof TriggerPayload>;

/** A trigger fn's own args: the event (or a batch's events) it fires on; a manual run names one. */
export const TriggerRunArgs = z.object({
  event: z.string().min(1).optional(),
  events: z.array(z.string().min(1)).max(1_000).optional(),
}).loose();
export type TriggerRunArgs = z.infer<typeof TriggerRunArgs>;

/** Where a firing is. */
export const FiringStatus = z.enum([
  // decided, not started yet (waiting on its window, its key's order or parallel)
  'matched',
  // its run is going, or waits on an approval
  'running', 'waiting',
  // settled
  'ran', 'failed', 'cancelled',
  // `when` was false; the `check` read fn said no
  'skipped', 'checked-out',
  // over its limits, a loop guard, not allowed (or stale)
  'throttled', 'loop-stopped', 'refused',
  // gathered into another firing (debounce, batch)
  'batched',
]);
export type FiringStatus = z.infer<typeof FiringStatus>;

/** A `triggers/Firing` record (its trigger owner's): one event a trigger matched, and what came of it. */
export const FiringShape = z.object({
  trigger: QualifiedName,
  /** The trigger's version that fired. */
  version: z.number().int().min(1),
  /** The event it fired on (a batch's first). */
  event: z.string(),
  /** A batch's events. */
  events: z.array(z.string()).optional(),
  /** The window key (the subject key by default). */
  key: z.string(),
  at: Timestamp,
  startedAt: Timestamp.optional(),
  endedAt: Timestamp.optional(),
  status: FiringStatus,
  run: RunId.optional(),
  args: Json.optional(),
  /** The one line its owner was (or would have been) told. */
  summary: z.string().max(160).optional(),
  cost: Usd.optional(),
  /** A test firing (`triggers/test` with `dryRun: false`). */
  manual: z.boolean(),
}).strict();
export type FiringShape = z.infer<typeof FiringShape>;

/** A trigger as the chat's results and the pages show it. */
export const TriggerView = z.object({
  trigger: QualifiedName,
  title: z.string(),
  events: z.array(z.string()),
  /** When it fires, in words: its `whenAsked`, else "on every one". */
  when: z.string(),
  target: QualifiedName,
  notify: Notify,
  mode: WindowMode,
  paused: z.object({ why: z.string().optional(), until: Timestamp.optional() }).optional(),
  /** Why it doesn't fire now although it isn't paused: an event type changed under it. */
  stale: z.string().optional(),
  runsAllowed: z.boolean().optional(),
  /** Reacts to text outsiders wrote (mail, webhooks, file names). */
  outsideInput: z.boolean().optional(),
  last: FiringShape.pick({ at: true, status: true, run: true, summary: true }).optional(),
});
export type TriggerView = z.infer<typeof TriggerView>;

/** What a dry run worked out: the condition, the check, the args and their problems. Nothing is called when dry. */
export const TestOutcome = z.object({
  event: z.string(),
  /** `when` on this event: true, false, or absent when it failed. */
  when: z.boolean().optional(),
  /** The check's args (it is a read: a dry run runs it), its result and whether it passed. */
  check: z.object({ args: Json.optional(), passed: z.boolean().optional(), result: Json.optional() }).optional(),
  args: Json.optional(),
  problems: z.array(z.string()),
  /** A run when it wasn't dry. */
  run: RunId.optional(),
});
export type TestOutcome = z.infer<typeof TestOutcome>;
