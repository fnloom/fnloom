/**
 * Whether a save failed because the record moved on past the version it expected (`RECORD_MOVED_ON`, a 409): from
 * `ctx.data` (the hub's refusal, or the test hub's, which says the same), or from a called fn that failed with it.
 */
import { RECORD_MOVED_ON } from '@fnloom/core';
import { CallFailed } from './ctx.ts';

export { RECORD_MOVED_ON };

/** Whether `error` is a save refused because the record moved on: redo the change on a fresh read. */
export function isRecordMoved(error: unknown): boolean {
  if (error instanceof CallFailed) { return error.error.class !== 'cancelled' && error.error.code === RECORD_MOVED_ON; }
  if (typeof error !== 'object' || error === null) { return false; }
  if ('code' in error && error.code === RECORD_MOVED_ON) { return true; }
  // a refusal carried as words only (through a link that kept its message)
  return error instanceof Error && error.message.includes(RECORD_MOVED_ON);
}
