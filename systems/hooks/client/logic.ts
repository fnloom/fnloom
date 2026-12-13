/**
 * The hooks pages' logic, kept apart from the views so it is tested without a browser: a hook in words (what it
 * reacts to, when, what it does), its status for a badge, a firing's status in words and its tone, and reading the
 * fns' outputs with the contract's own shapes.
 */
import { QualifiedName, splitName, type Json } from '@fnloom/core';
import { hooks } from '../shared/index.ts';
import { FiringShape, TestOutcome, HookView, type FiringStatus } from '../shared/types.ts';

/** The system's pages, by segment. */
export const HOOK_PAGES = { list: hooks.page.list.segment, item: hooks.page.item.segment, new: hooks.page.new.segment, events: hooks.page.events.segment } as const;

/** The fns the pages run, as the person. */
export const HOOK_FNS = {
  list: hooks.fns.list.name,
  pause: hooks.fns.pause.name,
  resume: hooks.fns.resume.name,
  remove: hooks.fns.remove.name,
  history: hooks.fns.history.name,
  test: hooks.fns.test.name,
  allowRuns: hooks.fns.allow_runs.name,
  save: hooks.fns.save_hook.name,
};

/** A hook's local name, for its page's path. */
export function localOf(fn: string): string {
  const name = QualifiedName.safeParse(fn);
  return name.success ? splitName(name.data).local : fn;
}

/** A hook's name as people read it. */
export function titleOf(view: Pick<HookView, 'title' | 'hook'>): string {
  const title = view.title.trim();
  return title === '' ? localOf(view.hook).replace(/_/g, ' ') : title;
}

/** An event name as people read it: `tasks/task.state_changed` → "tasks: task state changed". */
export function eventWords(name: string): string {
  const at = name.indexOf('/');
  const system = at < 0 ? '' : name.slice(0, at);
  const local = (at < 0 ? name : name.slice(at + 1)).replace(/[._]/g, ' ');
  return system === '*' ? `any system: ${local}` : local === '*' ? `anything from ${system}` : `${system}: ${local}`;
}

/** A hook in one sentence. */
export function hookWords(view: HookView): string {
  const events = view.events.map(eventWords).join(' or ');
  const when = view.when === 'on every one' ? '' : `, ${view.when}`;
  return `When ${events}${when}: runs ${view.target}.`;
}

/** A hook's status for its badge. */
export function statusOf(view: HookView): { label: string; tone: 'ok' | 'neutral' | 'warn' | 'danger' } {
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

/** `hooks/list`'s output, read. */
export function listOf(output: Json): HookView[] {
  const items = typeof output === 'object' && output !== null && !Array.isArray(output) && Array.isArray(output['items']) ? output['items'] : [];
  return items.flatMap((item) => { const parsed = HookView.safeParse(item); return parsed.success ? [parsed.data] : []; });
}

/** `hooks/history`'s output, read. */
export function firingsOf(output: Json): FiringShape[] {
  const items = typeof output === 'object' && output !== null && !Array.isArray(output) && Array.isArray(output['items']) ? output['items'] : [];
  return items.flatMap((item) => {
    const value = typeof item === 'object' && item !== null && !Array.isArray(item) ? { ...item, at: typeof item['at'] === 'string' ? Date.parse(item['at']) : item['at'] } : item;
    const parsed = FiringShape.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

/** A firing's filter on the hook page: everything, those that ran, failed, or were held back (limits, loops, refusals). */
export type FiringFilter = 'all' | 'ran' | 'failed' | 'held' | 'skipped';

/** Whether a firing passes the hook page's filter. */
export function firingShows(status: FiringStatus, filter: FiringFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'ran') return status === 'ran';
  if (filter === 'failed') return status === 'failed' || status === 'cancelled';
  if (filter === 'held') return status === 'throttled' || status === 'loop-stopped' || status === 'refused' || status === 'waiting';
  return status === 'skipped' || status === 'checked-out' || status === 'batched';
}

/** Firings by day, newest first, for the timeline: each day's label and its firings. */
export function firingDays(firings: readonly FiringShape[], dayOf: (at: number) => string): Array<{ readonly day: string; readonly firings: FiringShape[] }> {
  const days = new Map<string, FiringShape[]>();
  for (const firing of [...firings].sort((a, b) => b.at - a.at)) {
    const day = dayOf(firing.at);
    days.set(day, [...(days.get(day) ?? []), firing]);
  }
  return [...days].map(([day, list]) => ({ day, firings: list }));
}

/** `hooks/test`'s output, read. */
export function outcomesOf(output: Json): TestOutcome[] {
  const items = typeof output === 'object' && output !== null && !Array.isArray(output) && Array.isArray(output['outcomes']) ? output['outcomes'] : [];
  return items.flatMap((item) => { const parsed = TestOutcome.safeParse(item); return parsed.success ? [parsed.data] : []; });
}
