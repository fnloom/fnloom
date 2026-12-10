/** What the approval cards decide from an approval record alone. */
import type { Approval } from '@fnloom/core';

/**
 * Whether an answer may be remembered beyond this run. A proposed run is one of a kind, and a run with a preview is a
 * write or a schema change (`FnApproval.remember: false` in this build), whose answers the hub keeps for that run only;
 * except a card whose form picks among what the run would do (`ask.remember`: `hub/chat_send`'s chats), which the
 * person may set to "Always".
 */
export function isRememberable(approval: Pick<Approval, 'preview' | 'proposed'> & { readonly ask?: Pick<NonNullable<Approval['ask']>, 'remember'> | undefined }): boolean {
  return approval.proposed !== true && (approval.preview === undefined || approval.ask?.remember === true);
}

/**
 * The waiting runs a bulk "Approve all" may answer: the ones without a preview or a form. A run with a preview (a
 * write, a schema change, anything that can't be undone) is approved only from its own card, after the person has
 * seen what it does; one that asks for something (`ask`) is answered from its own card.
 */
export function approvableTogether<T extends { readonly preview?: unknown; readonly ask?: unknown }>(items: readonly T[]): T[] {
  return items.filter((item) => item.preview === undefined && item.ask === undefined);
}

/**
 * One subagent's waiting calls, as "approve all of this subagent's pending calls" answers them: those approvable
 * together (no preview, no form), and how many more need their own card (a write, sensitive files, a question).
 */
export function subagentBatch<T extends { readonly preview?: unknown; readonly ask?: unknown; readonly subagent?: { readonly run: string } | undefined }>(items: readonly T[], run: string | undefined): { together: T[]; own: number } {
  if (run === undefined) { return { together: [], own: 0 }; }
  const mine = items.filter((item) => item.subagent?.run === run);
  const together = approvableTogether(mine);
  return { together, own: mine.length - together.length };
}

/** The subagents with calls waiting, in the order they first asked, each with its batch. */
export function subagentBatches<T extends { readonly preview?: unknown; readonly ask?: unknown; readonly subagent?: { readonly run: string; readonly title: string } | undefined }>(items: readonly T[]): { run: string; title: string; together: T[]; own: number }[] {
  const seen = new Map<string, string>();
  for (const item of items) { if (item.subagent !== undefined && !seen.has(item.subagent.run)) { seen.set(item.subagent.run, item.subagent.title); } }
  return [...seen].map(([run, title]) => ({ run, title, ...subagentBatch(items, run) }));
}
