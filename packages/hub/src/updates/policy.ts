/**
 * The seam an organization's update policy fills (an extension's `updatePolicy`). Without one, the hub's own settings
 * (Settings › Updates) decide everything. With one, the policy:
 *
 * - locks settings to its values (`settings()`): a locked setting shows its value and "Set by your organization";
 * - allows only some versions (`allows()`: a pin, a range, a channel, a ring that hasn't had the version long enough);
 * - opens windows for installs (`window()`): outside them nothing installs, by hand or automatically;
 * - caps what an update's installer may be granted (`capabilities()`), and whether a check's warnings block;
 * - may require an approval of the dry run before the real install (`approval()` and `requestApproval()`): the hub
 *   makes the dry run, hands its plan to the policy, and installs only once the policy settles it (`decide`);
 * - names where updates come from and the extra keys trusted (`source()`);
 * - hears every update event (`record()`), for the audit log.
 *
 * Every method is synchronous except `requestApproval`, and none may throw for an ordinary "no": a policy that throws
 * is treated as refusing (the hub fails closed) and the reason is logged.
 */
import type { AvailableUpdate, CheckReport, LockedUpdateSettings, UpdateCapability, UpdateRecord, UpdateSettings } from '@fnloom/core';
import type { TrustedKey } from './keys.ts';

/** A yes, or a no with why (in the organization's words). */
export type PolicyAnswer = { readonly ok: true } | { readonly ok: false; readonly why: string };

/** Whether installs may start now, and when they next may. */
export interface PolicyWindow {
  readonly open: boolean;
  /** When the next window opens (ms since 1970), when closed. */
  readonly next?: number;
  readonly why?: string;
}

/** What a policy needs approved before a real install: the dry run's record (its report, plan and log) and what the installer would be granted. */
export interface UpdateApprovalRequest {
  /** The approval's id: the dry run's update id. */
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly update: AvailableUpdate;
  readonly dryRun: UpdateRecord;
  readonly report?: CheckReport;
  readonly capabilities: readonly UpdateCapability[];
  /** Who asked to install (a person's id, or `automatically`). */
  readonly by: string;
  /** Whether the installer reads or changes data directly (it asked for `db.read`/`db.write`). */
  readonly data: boolean;
}

/** How an approval was settled. */
export interface UpdateApprovalDecision {
  readonly approved: boolean;
  /** Who decided (a person's id). */
  readonly by: string;
  readonly why?: string;
}

/** Update events, for an audit log. */
export type UpdateEventName = 'update.checked' | 'update.approval-asked' | 'update.approved' | 'update.refused' | 'update.started' | 'update.switched' | 'update.done' | 'update.failed' | 'update.rolled-back' | 'update.restored' | 'update.stopped';

/** One update event. */
export interface UpdateEvent {
  readonly name: UpdateEventName;
  readonly update?: string;
  readonly from: string;
  readonly to?: string;
  /** A person's id, or `automatically`. */
  readonly by: string;
  readonly at: number;
  readonly detail?: string;
}

/**
 * How a database the hub can't copy itself (Postgres) is backed up before an update changes it:
 * - `command`: a program run on the hub's machine (`pg_dump`, a snapshot tool); `{file}` in its arguments becomes a
 *   path in the data folder's backups; its last line of output names the backup (else the file does);
 * - `webhook`: a POST of `{ update, from, to }` to a URL that makes a snapshot (CloudNativePG, RDS) and answers
 *   `{ "id": "…" }`;
 * - `confirm`: an admin confirms a backup exists (recorded with who and when).
 */
export type BackupMethod =
  | { readonly kind: 'command'; readonly command: string; readonly args: readonly string[]; readonly timeoutMs?: number }
  | { readonly kind: 'webhook'; readonly url: string; readonly headers?: Readonly<Record<string, string>>; readonly timeoutMs?: number }
  | { readonly kind: 'confirm' };

/** An organization's update policy. */
export interface UpdatePolicy {
  /** Its name, for logs. */
  readonly name: string;
  /** The settings it forces, and which of them people can't change. */
  settings(): { readonly forced: Partial<UpdateSettings>; readonly locked: LockedUpdateSettings };
  /** Whether a version may be installed here (pins, ranges, channels, rings). */
  allows(version: string, now: number): PolicyAnswer;
  /** Whether an install may start now (maintenance windows). */
  window(now: number): PolicyWindow;
  /** The most an installer may be granted (undefined: the standard set, with data capabilities only after a person's yes). */
  capabilities(): readonly UpdateCapability[] | undefined;
  /** Whether a check's warnings block like its blocks do. */
  blockOnWarn(): boolean;
  /** Whether installs need an approval, and whether a dry run comes first (default on when an approval is needed). */
  approval(): { readonly required: boolean; readonly dryRunFirst: boolean };
  /** Ask the policy's approvers. The hub waits; the policy calls `decide` (from the context) when they answer. */
  requestApproval(request: UpdateApprovalRequest): Promise<void>;
  /**
   * Where updates come from (undefined: the hub's setting), more keys to trust, and the organization's keys one of
   * which must also have co-signed each release (`<file>.cosig`) before it is offered.
   */
  source(): { readonly baseUrl?: string; readonly extraKeys: readonly TrustedKey[]; readonly cosign?: readonly string[] };
  /** An update event happened. */
  record?(event: UpdateEvent): void;
  /** How the database is backed up when the hub can't copy it itself (Postgres); absent: the deployment's own. */
  backup?(): BackupMethod | undefined;
}

/** What a policy is made with: how it settles an approval it was asked for. */
export interface UpdatePolicyHooks {
  /** Settle an approval (`UpdateApprovalRequest.id`): approved installs start (within the window), refused ones end. */
  decide(id: string, decision: UpdateApprovalDecision): Promise<void>;
}

/** Ask a policy something, failing closed when it throws. */
export function askPolicy<T>(policy: UpdatePolicy | undefined, ask: (policy: UpdatePolicy) => T, closed: T, log?: (error: unknown) => void): T | undefined {
  if (policy === undefined) return undefined;
  try {
    return ask(policy);
  } catch (error) {
    log?.(error);
    return closed;
  }
}

/** The settings as the hub uses them: the saved ones, with what the policy forces on top. */
export function effectiveSettings(saved: UpdateSettings, policy: UpdatePolicy | undefined): UpdateSettings {
  if (policy === undefined) return saved;
  let forced: Partial<UpdateSettings>;
  try { forced = policy.settings().forced; } catch { forced = {}; }
  return { ...saved, ...forced };
}
