/**
 * Whether an admin-only web API call only reads or changes something, for the auditable event `admin.action`. The
 * web API's endpoints carry no such flag, so it is said here by name: an endpoint is a change when its name starts
 * with one of `CHANGE_VERBS` (or is one of `CHANGES`), and a read otherwise. Tests check every admin-only endpoint is
 * classified as intended (`admin-actions.test.ts`), so a new endpoint whose name hides what it does fails there.
 */

/** The verbs that start a changing endpoint's name. */
export const CHANGE_VERBS = [
  'add', 'answer', 'approve', 'clear', 'configure', 'create', 'decide', 'delete', 'drop', 'edit', 'enable', 'finish', 'go', 'install', 'make', 'move', 'pause', 'reextract', 'reimport', 'reject', 'remove',
  'reset', 'restart', 'restore', 'retry', 'revoke', 'rewrite', 'rollback', 'rotate', 'set', 'start', 'stop', 'switch', 'test', 'update', 'upgrade',
] as const;

/**
 * Changing endpoints whose names don't start with a change verb. `check` isn't one: most `check…` endpoints are dry
 * runs or reads that change nothing (an extension's `checkModelPolicy`, `checkCompatibility`); `checkUpdates` records
 * what it found; `checkHubLicense` records the issuer's list of licenses taken back and can turn capabilities off;
 * `enterHubLicense` keeps a license; `marketplaceInstall` installs a system from the marketplace; `describeInstance` sets an
 * instance's description; `configAction` runs a system's own code for a config page (a connection test can reach out),
 * so it is counted as a change, as `test…` is.
 */
export const CHANGES: ReadonlySet<string> = new Set(['systemStoreMove', 'systemStoreMoveAnswer', 'systemStoreBackupDelete', 'checkUpdates', 'checkHubLicense', 'enterHubLicense', 'marketplaceInstall', 'describeInstance', 'configAction']);

/** Whether an admin-only endpoint only reads. */
export function adminRead(endpoint: string): boolean {
  if (CHANGES.has(endpoint)) return false;
  return !CHANGE_VERBS.some((verb) => endpoint.startsWith(verb) && /^[A-Z]?$/.test(endpoint.charAt(verb.length)));
}
