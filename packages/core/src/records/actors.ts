/** Actors (users, groups, agents, systems), sign-in, settings, policies and approvals. */
import { z } from 'zod';
import {
  ActorId, ActorKind, ApprovalId, AuthSessionId, FnKindName, HubMcpId, Json, PolicyId, QualifiedName, RunId, SessionId, SystemName, Timestamp,
} from '../primitives.ts';
import { ApprovalPreview, ProposalAsk } from '../approvals.ts';
import { CompareFork } from './compare.ts';
import { GinExprDef } from '../gin.ts';
import { HourCycle, WeekStart } from '../run.ts';

const actorBase = {
  id: ActorId,
  name: z.string(),
  /** Agents and other participants see this. */
  about: z.string(),
  createdAt: Timestamp,
  disabled: z.boolean(),
};

export const UserRole = z.enum(['admin', 'member']);
export type UserRole = z.infer<typeof UserRole>;

/**
 * Where a person's time zone and formats come from: `device`, their browser's, kept up to date as they use the hub
 * (the last browser they used wins: a laptop that travels moves them); `manual`, what they set in Settings, which a
 * browser never changes.
 */
export const PlaceSource = z.enum(['device', 'manual']);
export type PlaceSource = z.infer<typeof PlaceSource>;

/**
 * A person's time zone and how they read dates and times. The hub keeps it so work with no browser behind it
 * (a schedule, a background run, an MCP call) still happens in their day.
 */
export const PlaceFields = {
  /** IANA time zone. */
  timeZone: z.string().optional(),
  /** BCP 47 language tag. */
  locale: z.string().optional(),
  hourCycle: HourCycle.optional(),
  weekStart: WeekStart.optional(),
  /** Absent: `device`. */
  placeSource: PlaceSource.optional(),
} as const;

/** A browser's time zone and formats, as it reports them. */
export const DevicePlace = z.object({
  timeZone: z.string().min(1).max(64), locale: z.string().min(1).max(64), hourCycle: HourCycle.optional(), weekStart: WeekStart.optional(),
});
export type DevicePlace = z.infer<typeof DevicePlace>;

/** A change to a person's place (`setPlace`): a browser reporting in, set by hand, or back to following the browser. */
export const PlaceChange = z.discriminatedUnion('source', [
  DevicePlace.extend({ source: z.literal('device') }),
  DevicePlace.extend({ source: z.literal('auto') }),
  DevicePlace.partial({ locale: true }).extend({ source: z.literal('manual') }),
]);
export type PlaceChange = z.infer<typeof PlaceChange>;

export const UserActor = z.object({ ...actorBase, kind: z.literal('user'), email: z.string(), role: UserRole, ...PlaceFields });
export type UserActor = z.infer<typeof UserActor>;
/** A named set of users. A user is in zero or more groups. */
export const GroupActor = z.object({ ...actorBase, kind: z.literal('group') });
export type GroupActor = z.infer<typeof GroupActor>;
/** An agent fn acting as a participant, so its runs and messages have an author. */
export const AgentActor = z.object({ ...actorBase, kind: z.literal('agent'), fn: QualifiedName });
export type AgentActor = z.infer<typeof AgentActor>;
export const SystemActor = z.object({ ...actorBase, kind: z.literal('system'), system: SystemName });
export type SystemActor = z.infer<typeof SystemActor>;
/** A hub MCP: its runs are attributed to it (and run for its person), so policies can target MCP clients. */
export const McpActor = z.object({ ...actorBase, kind: z.literal('mcp'), mcp: HubMcpId });
export type McpActor = z.infer<typeof McpActor>;

/** Anything that acts, owns, or is granted something. */
export const Actor = z.discriminatedUnion('kind', [UserActor, GroupActor, AgentActor, SystemActor, McpActor]);
export type Actor = z.infer<typeof Actor>;

/** The public view of a user, as the browser gets it. */
export const UserView = UserActor.pick({
  id: true, kind: true, name: true, email: true, role: true, timeZone: true, locale: true, hourCycle: true, weekStart: true, placeSource: true,
});
export type UserView = z.infer<typeof UserView>;

/** A user in a group. `provider` marks one an SSO sign-in synced from its claims (a later sign-in takes it away when they stop naming the group). */
export const Membership = z.object({ group: ActorId, user: ActorId, addedBy: ActorId, addedAt: Timestamp, provider: z.string().optional() });
export type Membership = z.infer<typeof Membership>;

/** How a user signs in. Hashing is the hub's (`PasswordHasher`). */
export const Credential = z.object({ user: ActorId, kind: z.enum(['password', 'passkey']), secretHash: z.string(), createdAt: Timestamp });
export type Credential = z.infer<typeof Credential>;

/** How many rotated refresh token hashes a session keeps. */
export const ROTATED_KEPT = 8;

/** A signed-in browser: makes refresh and revocation of access tokens possible. */
export const AuthSession = z.object({
  id: AuthSessionId,
  user: ActorId,
  /** Bumped to revoke every token of this session. */
  version: z.number().int().min(1),
  refreshHash: z.string(),
  /**
   * The hashes of the refresh tokens this session rotated away from, newest first (at most `ROTATED_KEPT`): one of
   * them used again means someone else had it, and the session ends. A secret that was never this session's is only
   * refused, so a guess at someone's session id can't sign them out.
   */
  rotatedHashes: z.array(z.string()).optional(),
  device: z.string(),
  createdAt: Timestamp,
  lastSeenAt: Timestamp,
  /** An admin acting as another user; actions are recorded under the admin. */
  actingAs: ActorId.optional(),
});
export type AuthSession = z.infer<typeof AuthSession>;

/** The claims of a browser access token. */
export const AccessClaims = z.object({ actor: ActorId, session: AuthSessionId, version: z.number().int().min(1) });
export type AccessClaims = z.infer<typeof AccessClaims>;

/** A value of a system's actor setting on one actor. */
export const ActorSetting = z.object({ setting: QualifiedName, actor: ActorId, value: Json, setBy: ActorId, run: RunId.optional(), updatedAt: Timestamp });
export type ActorSetting = z.infer<typeof ActorSetting>;

// ─── Permissions ──────────────────────────────────────────────────────────────

/** Which actors a policy covers. */
export const ActorMatch = z.union([
  z.object({ actor: ActorId }),
  z.object({ group: ActorId }),
  z.object({ kind: ActorKind }),
  z.object({ everyone: z.literal(true) }),
]);
export type ActorMatch = z.infer<typeof ActorMatch>;

/** Which fns a policy covers. All given fields must match. */
export const FnMatch = z.object({
  /** A name or a glob over names: `fs/*`. */
  fn: z.string().optional(),
  system: SystemName.optional(),
  kind: FnKindName.optional(),
  tags: z.array(z.string()).optional(),
  /** A gin predicate over the args: an expression whose value is a bool. */
  when: GinExprDef.optional(),
  /**
   * The fn whose run made the call, directly or through the runs it called (`schedule/nightly_backup`), so "always
   * allow fs/write when schedule/nightly_backup calls it" is a policy that leaves every other fs/write as it was.
   */
  via: QualifiedName.optional(),
});
export type FnMatch = z.infer<typeof FnMatch>;

/** Who answers an "ask". */
export const Approver = z.discriminatedUnion('by', [
  z.object({ by: z.literal('turn-user') }),
  z.object({ by: z.literal('actor'), actor: ActorId }),
  z.object({ by: z.literal('group'), group: ActorId, quorum: z.number().int().min(1).optional() }),
  /** Any enabled admin (a run a system proposed outside any run, such as a schema change found at start). */
  z.object({ by: z.literal('admins') }),
  /** An agent fn that answers allow or deny with a reason. */
  z.object({ by: z.literal('judge'), fn: QualifiedName }),
  /** The hub decides by itself (a rule, a quota). */
  z.object({ by: z.literal('hub') }),
]);
export type Approver = z.infer<typeof Approver>;

/** What a judge fn (`{ by: 'judge' }`) is given: the call waiting for approval. */
export const JudgeRequest = z.object({ fn: QualifiedName, args: Json, actor: ActorId });
export type JudgeRequest = z.infer<typeof JudgeRequest>;

/** What a judge fn, or the hub deciding by itself, answers about a call waiting for approval. */
export const Verdict = z.object({ approve: z.boolean(), reason: z.string() });
export type Verdict = z.infer<typeof Verdict>;

/** What a policy decides. */
export const PolicyDecision = z.discriminatedUnion('effect', [
  z.object({ effect: z.literal('allow') }),
  z.object({ effect: z.literal('deny'), reason: z.string() }),
  z.object({ effect: z.literal('ask'), approver: Approver }),
]);
export type PolicyDecision = z.infer<typeof PolicyDecision>;

/**
 * May these actors run these fns? Deny beats ask beats allow; a more specific match beats a broader one. With no
 * match, fns tagged `read` are allowed and anything else asks the turn's user.
 */
export const Policy = z.object({
  id: PolicyId,
  description: z.string(),
  subject: ActorMatch,
  target: FnMatch,
  decision: PolicyDecision,
  priority: z.number().int(),
  expiresAt: Timestamp.optional(),
  createdBy: ActorId,
  createdAt: Timestamp,
  /**
   * A person's own allow, recorded for them by a system on their say-so (a schedule's "let its runs go ahead without
   * asking", `hub/fns_allow_runs`): it decides only when no other policy matches, standing in for the fallback ask, so
   * an admin's policies (a deny, an ask) always win over it.
   */
  yields: z.boolean().optional(),
});
export type Policy = z.infer<typeof Policy>;

/** How long an approval answer lasts. `always` turns into a policy. */
export const Remember = z.enum(['once', 'session', 'always']);
export type Remember = z.infer<typeof Remember>;

/** A run waiting for approval. */
export const Approval = z.object({
  id: ApprovalId,
  run: RunId,
  fn: QualifiedName,
  policy: PolicyId.optional(),
  approver: Approver,
  status: z.enum(['pending', 'approved', 'denied', 'expired']),
  decisions: z.array(z.object({ by: ActorId, approve: z.boolean(), remember: Remember, reason: z.string().optional(), at: Timestamp })),
  createdAt: Timestamp,
  /** What the run would do, from its system (`FnDecl.approval.preview`, or a proposed run). */
  preview: ApprovalPreview.optional(),
  /** The run was added by its system (`propose`), not called. */
  proposed: z.boolean().optional(),
  /** Build 9: the form the approver fills (`ProposeRun.ask`); its value goes in the run's args at `into`. */
  ask: ProposalAsk.optional(),
  /** A/B compare: the variant whose run asks, so the person sees which answer wants to do it. */
  variant: CompareFork.optional(),
  /** The waiting run's args, as the card shows them (a bash call's command): served with it (`approvals`), not stored. */
  args: Json.optional(),
  /**
   * The subagent whose call asks: its own chat, what it was asked to do (the chat's title) and
   * its `hub/subagent` run, so the card names it and its waiting calls can be approved together.
   */
  subagent: z.object({ session: SessionId, title: z.string(), run: RunId }).optional(),
  /**
   * How much time the turn that waits (the chat's, or the subagent's) had left when the card was raised, in ms. Its
   * clock is paused while it waits, so this is what it still has.
   */
  timeLeft: z.number().int().optional(),
});
export type Approval = z.infer<typeof Approval>;
