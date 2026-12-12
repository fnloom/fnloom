/**
 * Words and colours the tasks pages share: each state's name and tone, priorities, assignees, durations, due dates
 * ("due in 3 days", "2 days late") and dates, in plain words.
 */
import type { Assignee, Priority, TaskState } from '../../shared/index.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Each state's name on a page. */
export const STATE_LABELS: Readonly<Record<TaskState, string>> = {
  draft: 'Draft', open: 'Open', active: 'Active', waiting: 'Waiting', review: 'In review', failed: 'Failed', done: 'Done', cancelled: 'Cancelled',
};

/** The badge tone of each state (the app's tones). */
export const STATE_TONES: Readonly<Record<TaskState, 'neutral' | 'accent' | 'ok' | 'warn' | 'danger'>> = {
  draft: 'neutral', open: 'neutral', active: 'accent', waiting: 'warn', review: 'accent', failed: 'danger', done: 'ok', cancelled: 'neutral',
};

/** Each priority's name. */
export const PRIORITY_LABELS: Readonly<Record<Priority, string>> = { urgent: 'Urgent', high: 'High', normal: 'Normal', low: 'Low', none: 'No priority' };

/** What each kind of assignee is called. */
export const ASSIGNEE_KIND_LABELS: Readonly<Record<Assignee['kind'], string>> = {
  person: 'Person', group: 'Group', agent: 'Agent', chat: 'Chat', claude: 'Claude Code', player: 'Player',
};

/** An assignee's name for a list: their name, else their id (an agent fn's name reads well). */
export function assigneeLabel(assignee: Pick<Assignee, 'kind' | 'id' | 'name'> | undefined, me?: string): string {
  if (assignee === undefined) { return 'Nobody'; }
  if (me !== undefined && assignee.kind === 'person' && assignee.id === me) { return 'Me'; }
  return assignee.name ?? assignee.id;
}

/** Whether an assignee is an agent, a chat or a Claude Code session (drawn with a robot mark). */
export function isAgentAssignee(assignee: Pick<Assignee, 'kind'> | undefined): boolean {
  return assignee !== undefined && ['agent', 'chat', 'claude'].includes(assignee.kind);
}

/** A duration in short words: "45 min", "3 h", "2.5 d" (days of 24 hours over two days). */
export function durationWords(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) { return '—'; }
  if (ms < HOUR) { return `${String(Math.max(0, Math.round(ms / MINUTE)))} min`; }
  if (ms < 2 * DAY) { return `${trim(ms / HOUR)} h`; }
  return `${trim(ms / DAY)} d`;
}

/** A number with at most one decimal, no trailing zero. */
function trim(n: number): string {
  return String(Math.round(n * 10) / 10);
}

/** A date for a list: "Dec 14", with the year when it isn't this one; and the time when `time` is asked. */
export function dateWords(at: Date | number | undefined, now: number, options: { readonly time?: boolean } = {}): string {
  if (at === undefined) { return '—'; }
  const date = typeof at === 'number' ? new Date(at) : at;
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  const day = date.toLocaleDateString('en', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  return options.time === true ? `${day}, ${date.toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit' })}` : day;
}

/** Whether a task is past its due date and not finished. */
export function isOverdue(task: { readonly state: TaskState; readonly due?: Date | undefined }, now: number): boolean {
  return task.due !== undefined && task.due.getTime() < now && task.state !== 'done' && task.state !== 'cancelled';
}

/** How a due date stands: "Due today", "Due in 3 days", "2 days late"; and whether it is late. */
export function dueWords(task: { readonly state: TaskState; readonly due?: Date | undefined }, now: number): { text: string; late: boolean } | undefined {
  if (task.due === undefined) { return undefined; }
  const due = task.due.getTime();
  const late = isOverdue(task, now);
  const startOf = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const days = Math.round((startOf(due) - startOf(now)) / DAY);
  if (late) {
    if (days === 0) { return { text: 'Late today', late }; }
    return { text: `${String(-days)} ${-days === 1 ? 'day' : 'days'} late`, late };
  }
  if (days === 0) { return { text: 'Due today', late }; }
  if (days === 1) { return { text: 'Due tomorrow', late }; }
  if (days > 1 && days < 14) { return { text: `Due in ${String(days)} days`, late }; }
  return { text: `Due ${dateWords(due, now)}`, late };
}

/** Money as the app writes small amounts. */
export function usd(amount: number | undefined): string {
  if (amount === undefined) { return '—'; }
  return amount >= 0.01 || amount === 0 ? `$${amount.toFixed(2)}` : `$${amount.toPrecision(2)}`;
}

/** A share as a whole percent. */
export function percent(fraction: number): string {
  return `${String(Math.round(Math.max(0, Math.min(1, fraction)) * 100))}%`;
}
