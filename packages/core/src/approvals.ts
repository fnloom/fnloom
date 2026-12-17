/**
 * Runs that wait for a person. Two ways in, one approval record:
 *
 * - **A fn that always asks** (`FnDecl.approval`): every run of it waits in `awaiting-approval` before it starts. When
 *   `preview` is set, the hub first asks the fn's system what the run would do (`preview` on the system link) and
 *   keeps the answer on the approval, so the person sees the SQL, the rows it touches or the schema change.
 * - **A run a system adds** (`propose` on the hub link): the system makes a run of one of its own fns, with the preview
 *   already worked out, that waits for its person (from inside a run) or for an admin (outside one, such as a schema
 *   change found at start). It runs when approved.
 *
 * A declined run settles `cancelled` and the decline's reason goes back to whoever called it, the model included.
 */
import { z } from 'zod';
import { GinTypeDef } from './gin.ts';
import { ActorId, ApprovalId, FnKindName, IDS, InstanceName, InstanceRef, Json, LocalName, RunId, SessionId, SystemName, Timestamp } from './primitives.ts';
import { ChatSendTarget } from './chat-messages.ts';
import { RunConnection } from './connections.ts';
import { InstallChecks } from './checks.ts';
import { SystemGrants } from './grants.ts';
import { ResultTable } from './registries.ts';
import { ReviewSummary } from './review-summary.ts';
import { InputProblem, UserInfo } from './run.ts';
import { SensitivityFlag } from './sensitivity.ts';

/** A record's id (`IDS.record`, as `RecordId` in data.ts). */
type RecordId = z.infer<typeof IDS.record>;

/** One part of what a run would do, as the approval card shows it. */
export const PreviewPart = z.discriminatedUnion('type', [
  /** Plain words, in markdown. */
  z.object({ type: z.literal('text'), text: z.string() }),
  /** Code to run, such as the SQL of a write or the DDL of a schema change. */
  z.object({ type: z.literal('code'), language: z.string(), code: z.string(), title: z.string().optional() }),
  /** Rows the run would touch (a write's matched rows, the rows an insert adds). */
  z.object({ type: z.literal('table'), title: z.string(), table: ResultTable }),
  /**
   * A type before and after (a table-backed type, or a table's type after a rescan). `before` is absent for a new
   * type, `after` for one that goes away; `changes` says each difference in words.
   */
  z.object({
    type: z.literal('type-diff'),
    name: z.string(),
    before: GinTypeDef.optional(),
    after: GinTypeDef.optional(),
    changes: z.array(z.string()),
    /** Saved fns this change would break, by qualified name, with why. */
    breaks: z.array(z.object({ fn: z.string(), why: z.string() })),
  }),
  /** Build 8: sensitive files the call would touch (`sensitivity.ts`), each with its rule's words. */
  z.object({ type: z.literal('flags'), flags: z.array(SensitivityFlag).min(1) }),
  /**
   * The chats a message would go to (`hub/chat_send`), each with how it stands and what sending would do there. With the
   * approval's `ask` (into `to`) the card ticks each one that can take it, and the person picks which get it.
   */
  z.object({ type: z.literal('chats'), chats: z.array(ChatSendTarget).min(1) }),
]);
export type PreviewPart = z.infer<typeof PreviewPart>;

/**
 * What installing a system from the chat would start (`fs/install_system`). The hub reads it when the approved
 * run asks for a pairing grant (`grantPairing`), and the system that connects with the grant must say the same name,
 * instance and manifest hash. The parts are shown on the card; only these fields bind.
 */
export const InstallSubject = z.object({
  kind: z.literal('system-install'),
  system: SystemName,
  instance: InstanceName,
  version: z.string().min(1),
  /** The hash of the contract the built bundle declares (`Manifest.hash`). */
  manifestHash: z.string().min(1),
  /** sha-256 of the self-contained bundle that will run. */
  bundleHash: z.string().min(1),
  /** sha-256 of the source folder, so a change after approval is caught. */
  sourceHash: z.string().min(1),
  /** The system instance that builds, starts and supervises it (`fs/main`). */
  host: InstanceRef,
  /** The hosted source folder it was built from, so the hub never reads the host fn's args for it. */
  source: z.string().min(1).optional(),
  /**
   * The grants its contract declares (`Manifest.grants`), listed on the card because they are enforced from
   * the moment it starts; the install refuses a build whose grants differ.
   */
  grants: SystemGrants.optional(),
  /** The version running now, when this replaces one. */
  replaces: z.object({ version: z.string().min(1), manifestHash: z.string().min(1) }).optional(),
});
export type InstallSubject = z.infer<typeof InstallSubject>;

/** What an approval binds, beyond its words. One kind so far. */
export const ApprovalSubject = z.discriminatedUnion('kind', [InstallSubject]);
export type ApprovalSubject = z.infer<typeof ApprovalSubject>;

/** What a run would do, worked out before it is approved. */
export const ApprovalPreview = z.object({
  /** One line: "Insert 3 rows into orders". */
  title: z.string().min(1),
  parts: z.array(PreviewPart),
  /** Whether it changes data or schema in a way an undo cannot take back (a drop, a delete without a backup). */
  irreversible: z.boolean(),
  /** What the approval binds (an install's hashes), checked again when the run acts on it. */
  subject: ApprovalSubject.optional(),
  /** An install's bundle scan and test results, shown on its card (not part of what the approval binds). */
  checks: InstallChecks.optional(),
  /**
   * An install's contract changes in one strip (what it adds over the version the hub has, its risk flags), worked out
   * by the hub from the contract the host sent with the card (`PreviewAnswer.contract`), as a pending review's is.
   */
  summary: ReviewSummary.optional(),
});
export type ApprovalPreview = z.infer<typeof ApprovalPreview>;

/** Who answers a proposed run or a fn that always asks: the run's person, or an admin (only an admin's decision counts). */
export const ProposalApprover = z.enum(['person', 'admins']);
export type ProposalApprover = z.infer<typeof ProposalApprover>;

/**
 * A fn whose every run waits for approval (`FnDecl.approval`). `preview`: the hub asks the system for a preview first.
 * `remember`: whether the person may say "don't ask again" for it (never for writes and schema changes).
 */
export const FnApproval = z.object({
  preview: z.boolean(),
  remember: z.boolean(),
  /** Who decides; `person` when absent. With `admins` a member's call waits for an admin, who is notified. */
  approver: ProposalApprover.optional(),
  /**
   * Whether the fn's system may answer its preview with a standing rule of the run's person (`PreviewAnswer`
   * `standing`): a rule the person set at the system that covers exactly this call (mail to recipients they always
   * allow, `*@their-domain.com`), so the run goes ahead without a card. Needs `preview`. The hub honours it only where
   * the card would have been the person's own (the fn always asking, the fallback ask, or their own connection kept on
   * "ask first"): never past a policy that asks or denies, a shared connection whose owner approves, a chat mode that
   * asks, sensitive files, an A/B variant or an admin approver.
   */
  standing: z.boolean().optional(),
});
export type FnApproval = z.infer<typeof FnApproval>;

/**
 * Whether a person answering a run's approval may change the call's args first (`FnDecl.editable`). Absent: they may
 * (the card's Edit, or the system's own approval component, `client({ approvals })`); `false`: never (args that bind
 * something, such as an install's hashes); `{ lock }`: they may change any arg but these top-level ones. An edited call
 * is checked again as a new call before it goes ahead (`ApprovalEdit`).
 */
export const FnEditable = z.union([z.literal(false), z.object({ lock: z.array(LocalName).min(1) })]);
export type FnEditable = z.infer<typeof FnEditable>;

/**
 * What the app offers to edit on a pending approval, served with it (`approvals`, the approval event), never stored:
 * the fn's args type for the form, and the top-level args it may not change. Absent when the call can't be edited (the
 * fn says so, a proposed run, a card that asks its own question, args holding sealed secrets, nobody's card).
 */
export const ApprovalEditOffer = z.object({ args: GinTypeDef, locked: z.array(LocalName).optional() });
export type ApprovalEditOffer = z.infer<typeof ApprovalEditOffer>;

/**
 * A call its approver changed before approving it (`approve` with `args`): who, when, and the args as they were asked
 * about. The run's `args` hold what runs. `asked`: the edit was asked about again on a fresh card (it touched more
 * sensitive files, changed who decides, what the approval binds, or made it irreversible), so this approval waits again.
 */
export const ApprovalEdit = z.object({ by: ActorId, at: Timestamp, before: Json, asked: z.string().min(1).optional() });
export type ApprovalEdit = z.infer<typeof ApprovalEdit>;

/** The hub asks a fn's system what a run would do (`preview` on the system link). */
export const PreviewRequest = z.object({
  run: RunId,
  fn: LocalName,
  args: Json,
  user: UserInfo,
  /** The fn's kind; absent or `native` for a native fn. */
  kind: FnKindName.optional(),
  /** A kind fn's payload, since the kind's system works out the preview from it. */
  payload: Json.optional(),
  /**
   * A per-person fn's connection the run will act as (credentials revealed, as the run gets them), so the preview can
   * read what the run would touch at the service (the guests a calendar change would tell). Absent for other fns.
   */
  connection: RunConnection.optional(),
  /**
   * The run is the chat's own (`RunInfo.inChat`): a live chat turn's call, not a scheduled or background run, a nested
   * agent's or an MCP call. A standing rule may cover only chat calls unless the person said otherwise (mail's
   * always-send-to rules). Absent from an older hub: treat as not in a chat.
   */
  inChat: z.boolean().optional(),
});
export type PreviewRequest = z.infer<typeof PreviewRequest>;

/**
 * The hub asks a native fn's system to check a call's args before the policies and any approval (`checkArgs` on the
 * system link, `FnDecl.check`). The run exists (queued) so the check's own calls are its children; `deadline` is when
 * the hub stops waiting for the answer.
 */
export const ArgsCheckRequest = z.object({
  run: RunId,
  fn: LocalName,
  args: Json,
  user: UserInfo,
  deadline: Timestamp,
});
export type ArgsCheckRequest = z.infer<typeof ArgsCheckRequest>;

/**
 * What the keys of an args check's calls start with, apart from the run's own calls' keys; the hub refuses such a call
 * once it has stopped waiting for the check.
 */
export const ARGS_CHECK_KEY_PREFIX = 'check:';

/** What a fn's args check found: problems by path (none when the args are fine), refused as invalid input. */
export const ArgsCheckAnswer = z.object({ problems: z.array(InputProblem) });
export type ArgsCheckAnswer = z.infer<typeof ArgsCheckAnswer>;

/**
 * Build 9: a form an approver fills before approving; its value, checked against `type`, becomes `args[into]`.
 * `label` is what the card calls it ("Your answer" when absent), such as a choice's words.
 */
export const ProposalAsk = z.object({
  type: GinTypeDef, into: LocalName, label: z.string().min(1).max(80).optional(),
  /**
   * The answer picks among what the run would do (`hub/chat_send`'s chats), not a question for this run alone: the
   * approval may be remembered ("Always" allows the fn's later runs with everything they name).
   */
  remember: z.boolean().optional(),
});
export type ProposalAsk = z.infer<typeof ProposalAsk>;

/**
 * A system adds a run of one of its own fns that waits for approval (`propose` on the hub link). With `parent` the run
 * is that run's child, in its turn and session; without one it belongs to the system and `approver` must be `admins`.
 */
export const ProposeRun = z.object({
  fn: LocalName,
  args: Json,
  /**
   * The caller's key, so a retried proposal makes no second run. Under a run it names that run's child for good (a
   * replayed parent gets the same answer); outside any run it holds only while the proposal is open, so once it
   * settles (done, declined, cancelled) the same key proposes afresh.
   */
  key: z.string().min(1),
  parent: RunId.optional(),
  approver: ProposalApprover,
  /**
   * Build 9: outside a run, the person it waits for (the owner of a Claude session). The hub accepts it only when the
   * key names (`proposalKeyFor`) a record of one of the proposing system's stored types the person owns, or a run of
   * the proposing system the person started.
   */
  for: ActorId.optional(),
  /** Build 9: the harness chat whose thread shows the card too (it is always in the inbox). */
  chat: SessionId.optional(),
  /**
   * Build 9: a form the approver fills before approving (a question Claude asks, an MCP elicitation). The value,
   * checked against `type`, is set as `args[into]` of the run that then goes ahead.
   */
  ask: ProposalAsk.optional(),
  preview: ApprovalPreview,
}).refine((value) => value.parent !== undefined || value.approver === 'admins' || value.for !== undefined, { message: 'A run proposed outside a run waits for an admin, or for the person named in `for`.', path: ['approver'] });
export type ProposeRun = z.infer<typeof ProposeRun>;

/**
 * Build 9: the key of a run proposed `for` a person outside a run. It starts with what the proposal is about, the id of
 * a record (a Claude session's `claude/Session` record) or of a run of the proposing system, then `:` and what it asks
 * (`rec_01H…:permit:toolu_1`; a `RunId` fits the same place). The hub reads the id back (`proposalSubjectOf`) to check the person owns it.
 */
export function proposalKeyFor(subject: RecordId, ask: string): string {
  return `${subject}:${ask}`;
}

/** The record or run id a `for` proposal's key starts with (`proposalKeyFor`), or undefined when it names none. */
export function proposalSubjectOf(key: string): { record: RecordId } | { run: RunId } | undefined {
  const head = key.split(':', 1)[0] ?? '';
  const record = IDS.record.safeParse(head);
  if (record.success) return { record: record.data };
  const run = RunId.safeParse(head);
  return run.success ? { run: run.data } : undefined;
}

/** The approval a run went ahead on (`RunRequest.approved`, `ctx.approved` in the SDK). */
export const ApprovedRun = z.object({ by: ActorId, preview: ApprovalPreview });
export type ApprovedRun = z.infer<typeof ApprovedRun>;

/** An approved install run asks the hub for a one-time pairing token bound to its subject (`grantPairing`). */
export const PairingGrantRequest = z.object({ run: RunId, subject: InstallSubject });
export type PairingGrantRequest = z.infer<typeof PairingGrantRequest>;

/** The token (shown once, valid for one hello with the subject's name, instance and manifest hash) and when it lapses. */
export const PairingGrant = z.object({ token: z.string().min(1), expiresAt: Timestamp });
export type PairingGrant = z.infer<typeof PairingGrant>;

/** The run the hub made, waiting, and its approval. */
export const ProposedRun = z.object({ run: RunId, approval: ApprovalId });
export type ProposedRun = z.infer<typeof ProposedRun>;

/** One difference between a call's args before and after its approver edited them (`argsChanges`). */
export interface ArgChange {
  /** The dotted path (`replace`, `rows.2.name`); '' for args that aren't an object. */
  readonly path: string;
  /** The value before; absent when the edit added it. */
  readonly before?: Json;
  /** The value after; absent when the edit took it out. */
  readonly after?: Json;
}

/**
 * What an edit changed in a call's args, leaf by leaf through objects (a list that changed is one change, so a long
 * list reads as before and after), in key order, at most `max` (default 20). The chat's "Edited by" line, the run's
 * page and the model's reply say it in these terms.
 */
export function argsChanges(before: Json, after: Json, max = 20): ArgChange[] {
  const out: ArgChange[] = [];
  const isObject = (value: Json | undefined): value is Record<string, Json> => value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value);
  const walk = (a: Json | undefined, b: Json | undefined, path: string): void => {
    if (out.length >= max) return;
    if (isObject(a) && isObject(b)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) walk(a[key], b[key], path === '' ? key : `${path}.${key}`);
      return;
    }
    if (a !== undefined && b !== undefined && sameArgs(a, b)) return;
    out.push({ path, ...(a === undefined ? {} : { before: a }), ...(b === undefined ? {} : { after: b }) });
  };
  walk(before, after, '');
  return out;
}

/** Whether two JSON values are the same, whatever the order of their keys. */
export function sameArgs(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, at) => sameArgs(item, b[at] ?? null));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && sameArgs(a[key] ?? null, b[key] ?? null));
}
