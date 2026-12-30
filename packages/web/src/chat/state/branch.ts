/**
 * "Branch from here": a new chat with a chat's history up to a message, made by the hub (`branchSession`). An answer's
 * Branch from here keeps its whole turn; editing or retrying a message in a new branch stops before its turn and sends
 * the edited (or the same) message there first, so the old answers stay where they are in the chat it came from.
 */
import { SessionSummary, type BranchKeep, type ChatMessage, type ClientInfo, type MessageId, type OutgoingPart, type Session, type SessionId } from '@fnloom/core';
import { resendParts } from '../logic/thread.ts';
import type { ComposerStore } from './composer.ts';
import type { Outcome } from '../../state/loaded.ts';
import { problemText } from '../../state/problems.ts';
import type { ChatApi } from '../api.ts';

/** What a branch starts with: the message sent there first (an edit, or a retry's same message). */
export interface BranchSend {
  readonly parts: readonly OutgoingPart[];
  readonly replyAll?: boolean | undefined;
}

/** What branching needs. */
export interface BranchDeps {
  readonly api: Pick<ChatApi, 'branchSession' | 'send'>;
  readonly client: () => ClientInfo;
  /** The new chat joins the person's list at once. */
  readonly remember: (summary: SessionSummary) => void;
}

/** A branch made: the new chat, and, when its first message couldn't be sent, why. */
export interface Branched {
  readonly session: Session;
  readonly unsent?: string | undefined;
}

/**
 * Branch `session` at `message` (`through` its turn, or `before` it); with `send`, send that message in the branch.
 * The new chat, to open. When the message can't be sent, the branch is still made: it opens with the message's text
 * missing, and `unsent` says why.
 */
export async function branchChat(deps: BranchDeps, session: SessionId, message: MessageId, options: { readonly keep?: BranchKeep; readonly send?: BranchSend } = {}): Promise<Outcome<Branched>> {
  let branch: Session;
  try {
    branch = await deps.api.branchSession.call({ session, message, ...(options.keep === undefined ? {} : { keep: options.keep }) });
  } catch (error) {
    return { ok: false, problem: problemText(error, 'Couldn’t make the branch.') };
  }
  deps.remember(SessionSummary.parse(branch));
  if (options.send === undefined) { return { ok: true, value: { session: branch } }; }
  try {
    await deps.api.send.call({ session: branch.id, parts: [...options.send.parts], ...(options.send.replyAll === true ? { replyAll: true } : {}), client: deps.client() });
    return { ok: true, value: { session: branch } };
  } catch (error) {
    return { ok: true, value: { session: branch, unsent: problemText(error, 'The branch was made, but your message couldn’t be sent there.') } };
  }
}

/** The parts of a composer an edit in a new branch reads and empties. */
export type BranchComposer = Pick<ComposerStore, 'editing' | 'outgoing' | 'snapshot' | 'restore' | 'clear' | 'uploads'>;

/**
 * Send the composer's edit in a new branch, made from just before the edited message's turn: the chat keeps the message
 * and its answers as they are. The draft empties at once and comes back when the branch can't be made.
 */
export async function branchEdit(deps: BranchDeps, composer: BranchComposer, session: SessionId, original: Pick<ChatMessage, 'replyAll'> | undefined): Promise<Outcome<Branched>> {
  const editing = composer.editing.value;
  const outgoing = composer.outgoing();
  if (editing === undefined || outgoing === undefined) { return { ok: false, problem: 'Write your edit first.' }; }
  const snapshot = composer.snapshot();
  composer.clear('keep');
  const made = await branchChat(deps, session, editing, { keep: 'before', send: { parts: outgoing.parts, replyAll: original?.replyAll } });
  if (made.ok) { composer.uploads.clear(); } else { composer.restore(snapshot); }
  return made;
}

/** Retry a turn in a new branch: made from just before it, its message sent again there; the chat keeps the turn. */
export function branchRetry(deps: BranchDeps, session: SessionId, message: Pick<ChatMessage, 'id' | 'parts' | 'replyAll'>): Promise<Outcome<Branched>> {
  return branchChat(deps, session, message.id, { keep: 'before', send: { parts: resendParts(message.parts), replyAll: message.replyAll } });
}
