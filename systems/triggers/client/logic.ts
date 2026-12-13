/**
 * The triggers pages' logic, kept apart from the views so it is tested without a browser: a trigger in words (what it
 * reacts to, when, what it does), its status for a badge, a firing's status in words and its tone, and reading the
 * fns' outputs with the contract's own shapes.
 */
import { splitName, type Json, type QualifiedName } from '@fnloom/core';
import { FiringShape, TestOutcome, TriggerView, type FiringStatus } from '../shared/types.ts';

/** The system's pages, by segment. */
export const TRIGGER_PAGES = { list: 'list', item: 'item' } as const;

/** The fns the pages run, as the person. */
export const TRIGGER_FNS = {
  list: 'triggers/list' as QualifiedName,
  pause: 'triggers/pause' as QualifiedName,
  resume: 'triggers/resume' as QualifiedName,
  remove: 'triggers/remove' as QualifiedName,
  history: 'triggers/history' as QualifiedName,
  test: 'triggers/test' as QualifiedName,
  allowRuns: 'triggers/allow_runs' as QualifiedName,
};

/** A trigger's local name, for its page's path. */
export function localOf(fn: string): string {
  return fn.includes('/') ? splitName(fn as QualifiedName).local : fn;
}

/** A trigger's name as people read it. */
export function titleOf(view: Pick<TriggerView, 'title' | 'trigger'>): string {
  const title = view.title.trim();
  return title === '' ? localOf(view.trigger).replace(/_/g, ' ') : title;
}

/** An event name as people read it: `tasks/task.state_changed` → "tasks: task state changed". */
export function eventWords(name: string): string {
  const at = name.indexOf('/');
  const system = at < 0 ? '' : name.slice(0, at);
  const local = (at < 0 ? name : name.slice(at + 1)).replace(/[._]/g, ' ');
  return system === '*' ? `any system: ${local}` : local === '*' ? `anything from ${system}` : `${system}: ${local}`;
}

/** A trigger in one sentence. */
export function triggerWords(view: TriggerView): string {
  const events = view.events.map(eventWords).join(' or ');
  const when = view.when === 'on every one' ? '' : `, ${view.when}`;
  return `When ${events}${when}: runs ${view.target}.`;
}

/** A trigger's status for its badge. */
export function statusOf(view: TriggerView): { label: string; tone: 'ok' | 'neutral' | 'warn' | 'danger' } {
  if (view.stale !== undefined) return { label: 'Needs a look', tone: 'warn' };
  if (view.paused !== undefined) return { label: 'Paused', tone: 'neutral' };
  if (view.last?.status === 'failed') return { label: 'Last one failed', tone: 'danger' };
  return { label: 'On', tone: 'ok' };
}

/** A firing's status in words. */
export const FIRING_WORDS: Readonly<Record<FiringStatus, string>> = {
  matched: 'Waiting to run', running: 'Running', waiting: 'Waiting for approval', ran: 'Ran', failed: 'Failed', cancelled: 'Cancelled',
  skipped: 'Skipped', 'checked-out': 'Not needed', throttled: 'Over its limit', 'loop-stopped': 'Stopped a loop', refused: 'Did not run', batched: 'Gathered',
};

/** A firing's tone for its badge. */
export function firingTone(status: FiringStatus): 'ok' | 'neutral' | 'warn' | 'danger' {
  if (status === 'ran') return 'ok';
  if (status === 'failed') return 'danger';
  if (status === 'throttled' || status === 'loop-stopped' || status === 'refused' || status === 'waiting') return 'warn';
  return 'neutral';
}

/** `triggers/list`'s output, read. */
export function listOf(output: Json): TriggerView[] {
  const items = typeof output === 'object' && output !== null && !Array.isArray(output) && Array.isArray(output['items']) ? output['items'] : [];
  return items.flatMap((item) => { const parsed = TriggerView.safeParse(item); return parsed.success ? [parsed.data] : []; });
}

/** `triggers/history`'s output, read. */
export function firingsOf(output: Json): FiringShape[] {
  const items = typeof output === 'object' && output !== null && !Array.isArray(output) && Array.isArray(output['items']) ? output['items'] : [];
  return items.flatMap((item) => {
    const value = typeof item === 'object' && item !== null && !Array.isArray(item) ? { ...item, at: typeof item['at'] === 'string' ? Date.parse(item['at']) : item['at'] } : item;
    const parsed = FiringShape.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

/** `triggers/test`'s output, read. */
export function outcomesOf(output: Json): TestOutcome[] {
  const items = typeof output === 'object' && output !== null && !Array.isArray(output) && Array.isArray(output['outcomes']) ? output['outcomes'] : [];
  return items.flatMap((item) => { const parsed = TestOutcome.safeParse(item); return parsed.success ? [parsed.data] : []; });
}
