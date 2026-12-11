/**
 * The Sync section of a per-person system's page (`SyncSection.vue`), as plain logic: whether a system syncs (it has
 * the sync fns, `@fnloom/sdk/sync`), reading `sync_status`'s answer, which of the account's syncs to show, and which
 * buttons each one offers.
 */
import { z } from 'zod';

/** One scope's sync, as the sync fns give it. */
export const SyncRow = z.object({
  account: z.string(),
  scope: z.string(),
  name: z.string(),
  state: z.enum(['on', 'paused', 'off']),
  phase: z.string(),
  lastSync: z.string().optional(),
  nextSync: z.string().optional(),
  items: z.number(),
  backlog: z.number().optional(),
  storage: z.string(),
  error: z.string().optional(),
  backDays: z.number(),
  aheadDays: z.number().optional(),
  keep: z.string(),
  everyMinutes: z.number(),
});
export type SyncRow = z.infer<typeof SyncRow>;

/** What every sync fn answers. */
export const SyncAnswer = z.object({ syncs: z.array(SyncRow), note: z.string().optional() });
export type SyncAnswer = z.infer<typeof SyncAnswer>;

/** Whether a system syncs: its fns include `sync_status` and `sync_on`. */
export function hasSync(fns: Readonly<Record<string, unknown>>): boolean {
  return 'sync_status' in fns && 'sync_on' in fns;
}

/** An answer read, or undefined when it isn't one. */
export function syncAnswer(output: unknown): SyncAnswer | undefined {
  const parsed = SyncAnswer.safeParse(output);
  return parsed.success ? parsed.data : undefined;
}

/** The syncs of one account (by its label: the email the service names it by). */
export function syncsOf(answer: SyncAnswer | undefined, account: string | undefined): SyncRow[] {
  return (answer?.syncs ?? []).filter((row) => account === undefined || row.account === account);
}

/** A button a sync offers: the fn it runs and its words. */
export interface SyncAction {
  readonly fn: 'sync_now' | 'sync_pause' | 'sync_resume' | 'sync_start_over' | 'sync_off' | 'sync_delete_records' | 'sync_on';
  readonly label: string;
  readonly danger?: boolean;
}

/** The buttons a sync offers in its state: on (sync now, pause, start over, turn off), paused, or off (on again, delete the copy). */
export function syncActions(row: SyncRow): SyncAction[] {
  if (row.state === 'on') { return [{ fn: 'sync_now', label: 'Sync now' }, { fn: 'sync_pause', label: 'Pause' }, { fn: 'sync_start_over', label: 'Start over' }, { fn: 'sync_off', label: 'Turn off' }]; }
  if (row.state === 'paused') { return [{ fn: 'sync_resume', label: 'Resume' }, { fn: 'sync_off', label: 'Turn off' }]; }
  return [{ fn: 'sync_on', label: 'Turn on again' }, { fn: 'sync_delete_records', label: 'Delete the copy', danger: true }];
}

/** A sync's state as a badge tone. */
export function syncTone(row: SyncRow): 'ok' | 'warn' | 'neutral' | 'danger' {
  if (row.error !== undefined) { return 'danger'; }
  return row.state === 'on' ? 'ok' : row.state === 'paused' ? 'warn' : 'neutral';
}

/** How far back, in words. */
export function windowWords(row: Pick<SyncRow, 'backDays' | 'aheadDays'>): string {
  const back = row.backDays === 0 ? 'everything' : `${String(row.backDays)} days back`;
  return row.aheadDays === undefined ? back : `${back}, ${String(row.aheadDays)} days ahead`;
}

/** The scopes the "turn on" form names (commas or new lines between them). */
export function scopesOf(text: string): string[] {
  return [...new Set(text.split(/[,\n]/).map((one) => one.trim()).filter((one) => one !== ''))];
}
