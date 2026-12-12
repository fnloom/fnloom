/**
 * A repeat as the person sets it on a page, and the args of `tasks/repeat_set` it makes: on the calendar (every day,
 * some weekdays, or a day of the month, at a time) or a number of days after the last one is done; with a condition in
 * words if they give one. The template is the task's own fields (no keys, no links).
 */
const DAY = 86_400_000;

/** The repeat form's choices. */
export interface RepeatDraft {
  readonly anchor: 'calendar' | 'after-done';
  /** For the calendar: every day, on some weekdays (0 = Sunday), or on a day of the month. */
  readonly every: 'day' | 'weekdays' | 'month';
  readonly weekdays: readonly number[];
  readonly dayOfMonth: number;
  /** `HH:MM`. */
  readonly time: string;
  /** For after-done: how many days after. */
  readonly days: number;
  readonly condition: string;
}

export const NEW_REPEAT: RepeatDraft = { anchor: 'calendar', every: 'weekdays', weekdays: [1], dayOfMonth: 1, time: '09:00', days: 7, condition: '' };

/** The weekdays' short names, Sunday first (as schedules number them). */
export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** What is wrong with a draft, in words, or undefined when it can be set. */
export function repeatProblem(draft: RepeatDraft): string | undefined {
  if (draft.anchor === 'after-done') { return Number.isFinite(draft.days) && draft.days > 0 ? undefined : 'Say how many days after the last one is done.'; }
  if (!/^\d{2}:\d{2}$/.test(draft.time)) { return 'Give a time of day.'; }
  if (draft.every === 'weekdays' && draft.weekdays.length === 0) { return 'Pick at least one day of the week.'; }
  if (draft.every === 'month' && (draft.dayOfMonth < 1 || draft.dayOfMonth > 31)) { return 'Pick a day of the month from 1 to 31.'; }
  return undefined;
}

/** The args of `tasks/repeat_set` for a template and a draft. */
export function repeatArgs(template: Record<string, unknown>, draft: RepeatDraft): Record<string, unknown> {
  const condition = draft.condition.trim() === '' ? {} : { condition: draft.condition.trim() };
  if (draft.anchor === 'after-done') { return { template, anchor: 'after-done', gap: Math.round(draft.days * DAY), ...condition }; }
  const when = draft.every === 'day' ? { times: [draft.time] }
    : draft.every === 'weekdays' ? { dayOfWeek: [...draft.weekdays].sort((a, b) => a - b), times: [draft.time] }
      : { dayOfMonth: [draft.dayOfMonth], times: [draft.time] };
  return { template, anchor: 'calendar', when, ...condition };
}

/** A repeat in words: "Every Mon and Thu at 09:00", "7 days after the last is done". */
export function repeatWords(draft: RepeatDraft): string {
  if (draft.anchor === 'after-done') { return `${String(draft.days)} ${draft.days === 1 ? 'day' : 'days'} after the last one is done`; }
  if (draft.every === 'day') { return `Every day at ${draft.time}`; }
  if (draft.every === 'month') { return `On day ${String(draft.dayOfMonth)} of each month at ${draft.time}`; }
  return `Every ${[...draft.weekdays].sort((a, b) => a - b).map((d) => WEEKDAYS[d] ?? '').join(' and ')} at ${draft.time}`;
}
