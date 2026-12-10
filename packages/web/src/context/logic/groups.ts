/**
 * Context groups as the Context page shows them: the tree the hub answers
 * (`contextGroups`, parents first) laid out as rows with their depth, folded where the person folded them; the level
 * a person has in a group in words; which groups a person can put an item in; and the
 * group form (rules, new-item policy, sweep) read into the hub's update. Pure, so it is tested alone.
 */
import {
  CONTEXT_LEVELS, formatCost, levelReaches, NEW_CONTEXT_STATUSES, SWEEP_COMPARISONS, SWEEP_FINDINGS, type ContextGroupId, type ContextGroupUpdateArgs, type ContextGroupView, type ContextLevel,
  type NewContextStatus, type ShareRule, type SweepComparison, type SweepFinding, type SweepOptions, type SweepSummary,
} from '@fnloom/core';

/** One row of the tree: the group, how deep it sits, whether it has sub-groups and whether they are folded away. */
export interface GroupRow {
  readonly group: ContextGroupView;
  readonly depth: number;
  readonly children: number;
  readonly folded: boolean;
}

/** The tree's rows, parents before their sub-groups (by name), the sub-groups of a folded group left out. */
export function groupRows(groups: readonly ContextGroupView[], folded: ReadonlySet<ContextGroupId>): GroupRow[] {
  const ids = new Set(groups.map((group) => group.id));
  const byParent = new Map<string, ContextGroupView[]>();
  for (const group of groups) {
    // a group whose parent the person can't see stands at the top
    const parent = group.parent !== undefined && ids.has(group.parent) ? group.parent : '';
    byParent.set(parent, [...(byParent.get(parent) ?? []), group]);
  }
  const rows: GroupRow[] = [];
  const walk = (parent: string, depth: number): void => {
    const children = [...(byParent.get(parent) ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    for (const group of children) {
      const own = byParent.get(group.id)?.length ?? 0;
      const isFolded = folded.has(group.id);
      rows.push({ group, depth, children: own, folded: isFolded });
      if (!isFolded && depth < 32) walk(group.id, depth + 1);
    }
  };
  walk('', 0);
  return rows;
}

/** What each level allows, in words. */
export const LEVEL_WORDS = {
  view: { label: 'View', about: 'Sees, searches and loads its items.' },
  add: { label: 'Add', about: 'Adds items and edits their own; edits to other people\'s items become proposals.' },
  manage: { label: 'Manage', about: 'Edits any item, merges, splits, hides, moves, changes owners and rules, and decides proposals.' },
} as const satisfies Record<ContextLevel, { label: string; about: string }>;

export { CONTEXT_LEVELS };

/** A group's place from the top, in words (`Shared › Family`). */
export function groupPath(group: Pick<ContextGroupView, 'path'>): string {
  return group.path.join(' › ');
}

/** The groups a person can put an item in (add or manage), their own first, then by place. */
export function addableGroups(groups: readonly ContextGroupView[], me: string | undefined): ContextGroupView[] {
  const mine = me === undefined ? '' : `people/${me}`;
  return groups.filter((group) => levelReaches(group.level, 'add')).sort((a, b) => Number(b.id === mine) - Number(a.id === mine) || groupPath(a).localeCompare(groupPath(b)));
}

/** The group a person's own memories go in. */
export function ownGroupId(me: string | undefined): ContextGroupId | undefined {
  return me === undefined ? undefined : `people/${me}`;
}

/** The new-item policies in words; `''` is the hub's setting. */
export const NEW_STATUS_WORDS = { '': 'As the hub\'s setting says', active: 'In use at once', pending_approval: 'Waits for a manager\'s approval', hidden: 'Hidden until shown' } as const satisfies Record<NewContextStatus | '', string>;
export { NEW_CONTEXT_STATUSES };

/** The sweep's comparisons in words. */
export const COMPARISON_WORDS = {
  same_owner: 'Items of one owner', same_group: 'Items of one group', own_vs_shared: 'A person\'s own items against shared ones', across_groups: 'Across groups (both managed)',
} as const satisfies Record<SweepComparison, string>;

/** The sweep's findings in words. */
export const FINDING_WORDS = {
  duplicate: 'Duplicates (merge)', contradiction: 'Contradictions', split: 'Items to split', related: 'Related items (link)', misfiled: 'Items in the wrong group (move)', due: 'Answers due to be checked',
} as const satisfies Record<SweepFinding, string>;
export { SWEEP_COMPARISONS, SWEEP_FINDINGS };

/** Which items a sweep starts from, in words. */
export const SINCE_WORDS = { last: 'Changed since the last sweep', all: 'Every item', days: 'Changed in the last days' } as const;
export type SinceChoice = keyof typeof SINCE_WORDS;

/** The group form as typed. */
export interface GroupDraft {
  readonly name: string;
  readonly about: string;
  readonly view: ShareRule;
  readonly add: ShareRule;
  readonly manage: ShareRule;
  /** `''`: the hub's setting. */
  readonly newStatus: NewContextStatus | '';
  /** Every this many days; `''` for by hand only. */
  readonly every: string;
  readonly compare: readonly SweepComparison[];
  readonly findings: readonly SweepFinding[];
  readonly since: SinceChoice;
  readonly days: string;
}

/** The form filled from a group (its rules only when the person manages it). */
export function groupDraft(group: ContextGroupView): GroupDraft {
  const options = group.sweep?.options ?? {};
  const since = options.since ?? 'last';
  const PRIVATE: ShareRule = { visibility: 'private', with: [] };
  return {
    name: group.name, about: group.about ?? '', view: group.rules?.view ?? PRIVATE, add: group.rules?.add ?? PRIVATE, manage: group.rules?.manage ?? PRIVATE,
    newStatus: group.newStatus ?? '', every: group.sweep?.every === undefined ? '' : String(group.sweep.every),
    compare: options.compare ?? ['same_owner', 'same_group', 'own_vs_shared'], findings: options.findings ?? [...SWEEP_FINDINGS],
    since: typeof since === 'string' ? since : 'days', days: typeof since === 'string' ? '30' : String(since.days),
  };
}

/** The sweep options a form says. */
export function sweepOptionsOf(draft: Pick<GroupDraft, 'compare' | 'findings' | 'since' | 'days'>): SweepOptions {
  const days = Math.max(1, Math.min(3650, Math.round(Number(draft.days) || 30)));
  return {
    ...(draft.compare.length === 0 ? {} : { compare: [...draft.compare] }), ...(draft.findings.length === 0 ? {} : { findings: [...draft.findings] }),
    since: draft.since === 'days' ? { days } : draft.since,
  };
}

/** The form read into the hub's update, or the one problem with it. Well-known groups keep their name. */
export function groupUpdate(group: ContextGroupView, draft: GroupDraft): { ok: true; value: ContextGroupUpdateArgs } | { ok: false; problem: string } {
  const name = draft.name.trim();
  if (name === '') return { ok: false, problem: 'Give the group a name.' };
  const everyText = draft.every.trim();
  const every = everyText === '' ? null : Math.round(Number(everyText));
  if (every !== null && (!Number.isFinite(every) || every < 1 || every > 365)) return { ok: false, problem: 'Sweep every 1 to 365 days, or leave it blank for by hand only.' };
  return {
    ok: true,
    value: {
      id: group.id, ...(group.wellKnown ? {} : { name }), about: draft.about.trim(), view: draft.view, add: draft.add, manage: draft.manage,
      newStatus: draft.newStatus === '' ? null : draft.newStatus, sweep: { every, options: sweepOptionsOf(draft) },
    },
  };
}

/** A sweep's summary in one line ("3 merges, 1 link proposed · $0.0042"). */
export function sweepSummaryText(summary: Pick<SweepSummary, 'items' | 'compared' | 'proposed' | 'cost' | 'problem'>): string {
  const proposed = Object.entries(summary.proposed).filter(([, count]) => count > 0).map(([kind, count]) => `${String(count)} ${kind}${count === 1 ? '' : 's'}`);
  const what = proposed.length === 0 ? 'nothing to propose' : `${proposed.join(', ')} proposed`;
  const cost = summary.cost > 0 ? ` · ${formatCost(summary.cost)}` : '';
  return `${String(summary.items)} items, ${String(summary.compared)} pairs compared: ${what}${cost}${summary.problem === undefined ? '' : ` (${summary.problem})`}`;
}

/** A group's exported files as one downloadable text (each file under its path). */
export function exportText(files: ReadonlyArray<{ readonly path: string; readonly text: string }>): string {
  return files.map((file) => `<!-- ${file.path} -->\n${file.text}`).join('\n');
}

/** Files read back from `exportText`'s form, or one markdown file per pasted text when it has no markers. */
export function importFiles(text: string, fallback = 'item.md'): Array<{ path: string; text: string }> {
  const parts = text.split(/^<!-- (.+?) -->\n/m);
  if (parts.length < 3) return text.trim() === '' ? [] : [{ path: fallback, text }];
  const files: Array<{ path: string; text: string }> = [];
  for (let at = 1; at + 1 < parts.length; at += 2) {
    const path = parts[at] ?? '';
    const body = (parts[at + 1] ?? '').replace(/\n$/, '');
    if (path !== '' && body.trim() !== '') files.push({ path, text: body });
  }
  return files;
}
