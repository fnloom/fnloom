/**
 * Edited approvals: a person answering a run's approval may change the call's args first (the card's Edit, or the
 * fn's system's own approval component, `client({ approvals })`), unless the fn says it can't be (`FnDecl.editable`).
 * The edited call is checked again as a new call before the run goes ahead (`HubRunService.recheckEdit`): its args
 * type, the args it may not change, sealed secrets, the account it acts as, the fn's own check, its executor's check,
 * the sensitive files it touches, the chat's fn mode, a fresh preview and the policies. Anything that refuses the
 * edited call refuses the answer (the card stays as it was). What makes it go ahead only after a fresh look is
 * `askAgain`: the edited call then waits again, on a fresh card. An edited approval is never remembered.
 *
 * These are the pure parts: what a card may offer to edit, which locked args an edit changed, and the re-ask rule.
 */
import { argsChanges, Json, sameArgs, type Approval, type ApprovalEditOffer, type ApprovalPreview, type Approver, type FnDecl, type SensitivityFlag } from '@fnloom/core';

/** Whether a value holds a sealed secret (`{ $secret }`, `boot/admin-secrets.ts`) anywhere. */
export function holdsSealed(value: Json | undefined): boolean {
  if (value === null || value === undefined || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(holdsSealed);
  if (typeof value['$secret'] === 'string') return true;
  return Object.values(value).some(holdsSealed);
}

/**
 * What a pending approval's card may offer to edit (`Approval.edit`): the fn's args type and the args it locks; or
 * undefined when the call can't be edited. Never: a fn that says `editable: false`, a run its system proposed (its
 * preview was the system's own, worked out for exactly those args), a card that asks its own question (`ask`, whose
 * answer is the one change it takes), args holding sealed secrets (they would come back as placeholders), an approval
 * a judge or the hub decides, or one already settled.
 */
export function editOffer(fn: { readonly decl: Pick<FnDecl, 'args' | 'editable'> }, approval: Approval, args: Json | undefined): ApprovalEditOffer | undefined {
  const editable = fn.decl.editable;
  if (approval.status !== 'pending' || editable === false || approval.proposed === true || approval.ask !== undefined) return undefined;
  if (approval.approver.by === 'judge' || approval.approver.by === 'hub' || holdsSealed(args)) return undefined;
  return { args: fn.decl.args, ...(editable === undefined ? {} : { locked: [...editable.lock] }) };
}

/** The approval as the app is served it: with what its card may offer to edit (`Approval.edit`), when anything. */
export function withEditOffer(approval: Approval, fn: { readonly decl: Pick<FnDecl, 'args' | 'editable'> } | undefined, args: Json | undefined): Approval {
  const offer = fn === undefined ? undefined : editOffer(fn, approval, args);
  return offer === undefined ? approval : { ...approval, edit: offer };
}

/** The locked top-level args an edit changed (added, removed or set to something else). */
export function lockedChanged(before: Json, after: Json, locked: readonly string[]): string[] {
  const field = (value: Json, key: string): Json | undefined => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value[key] : undefined);
  return locked.filter((key) => {
    const a = field(before, key);
    const b = field(after, key);
    return a === undefined || b === undefined ? a !== b : !sameArgs(a, b);
  });
}

/** The sensitive files a card lists (its `flags` parts). */
export function cardFlags(preview: ApprovalPreview | undefined): SensitivityFlag[] {
  return (preview?.parts ?? []).flatMap((part) => (part.type === 'flags' ? part.flags : []));
}

/** Whether two values read the same as JSON, whatever the order of their keys (absent fields left out). */
function sameValue(a: unknown, b: unknown): boolean {
  return a === undefined || b === undefined ? a === b : sameArgs(Json.parse(JSON.parse(JSON.stringify(a))), Json.parse(JSON.parse(JSON.stringify(b))));
}

const flagKey = (flag: SensitivityFlag): string => `${flag.access}:${flag.action}:${flag.path}`;

/**
 * Why an edited call needs a fresh card rather than going ahead on this answer, in words for the card; undefined when
 * it may go ahead. It asks again when someone else decides it now (a policy, the account's owner, admins), when others
 * had already approved it as it was (a group's quorum), when it touches sensitive files the card didn't list, when
 * what the approval binds changed (an install's hashes), or when it can no longer be undone.
 */
export function askAgain(before: Approval, after: { readonly approver: Approver; readonly preview: ApprovalPreview | undefined }): string | undefined {
  if (!sameValue(before.approver, after.approver)) return 'Someone else decides the call as you changed it.';
  if (before.decisions.length > 0) return 'Others approved the call as it was, so the changed call is asked about again.';
  const seen = new Set(cardFlags(before.preview).map(flagKey));
  if (cardFlags(after.preview).some((flag) => !seen.has(flagKey(flag)))) return 'The call as you changed it touches sensitive files the card didn\'t list.';
  if (!sameValue(before.preview?.subject, after.preview?.subject)) return 'The call as you changed it binds something else.';
  if (after.preview?.irreversible === true && before.preview?.irreversible !== true) return 'The call as you changed it can\'t be undone.';
  return undefined;
}

/** The most characters of the args that ran, and of each changed value, the model's reply quotes. */
const EDITED_ARGS_CHARS = 4000;
const EDITED_VALUE_CHARS = 300;

/**
 * What the model reads with the reply of a call its approver edited (`Run.edited`): that the person changed the args
 * before approving, what changed (path by path) and the args that ran, so it carries on from what actually happened.
 */
export function editedReply(before: Json, after: Json): string {
  const clipTo = (text: string, chars: number): string => (text.length <= chars ? text : `${text.slice(0, chars)}…`);
  const shown = (value: Json | undefined): string => (value === undefined ? '(none)' : clipTo(JSON.stringify(value), EDITED_VALUE_CHARS));
  const changes = argsChanges(before, after).map((change) => `- ${change.path === '' ? '(args)' : change.path}: ${shown(change.before)} → ${shown(change.after)}`);
  return [
    'The person changed this call\'s args before approving it, so it ran with their version, not yours.',
    ...(changes.length === 0 ? [] : ['What they changed:', ...changes]),
    `It ran with: ${clipTo(JSON.stringify(after), EDITED_ARGS_CHARS)}`,
  ].join('\n');
}
