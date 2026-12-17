/**
 * Context as questions in the in-memory graph (`ContextGraphDouble`): sample items for every part of Review and the
 * list's markers (a duplicate pair, a contradiction, items waiting for approval and for removal, hidden and
 * not-applicable items with their reasons, a split item and the items split from it, metadata with a status history),
 * and the operations the hub runs on them, answering as `packages/hub/src/questions/review.ts` does: statuses in bulk
 * with who may (an admin, or a memory's author hiding and restoring their own), the Review queue with its counts,
 * merging, not-a-duplicate, re-extracting, an item's metadata, and the setting for new context. The web tests' fakes
 * and the mock hub both answer from it.
 */
import {
  CONTEXT_REVIEW_KINDS, ContextMetadataView, ContextRecord, ContextReviewPage, ContextStatusArgs, lastModifiedOf, liveStatus, type QualifiedName, withStatus,
  type ActorId, type ContextMergeArgs, type ContextMergeResult, type ContextNotDuplicateArgs, type ContextReextractResult, type ContextReviewEntry, type ContextReviewItem,
  type ContextReviewKind, type ContextReviewQuery, type ContextStatusAction, type ContextStatusResult, type NewContextStatus, type NewContextStatusView,
} from '@fnloom/core';
import { reject } from '@ayepi/core';
import type { z } from 'zod';

const DAY = 86_400_000;

/** A cheap stand-in for the hub's content hash: what the metadata model read (title, description, content). */
export function contentHashOf(record: Pick<ContextRecord, 'decl'>): string {
  const text = `${record.decl.title ?? ''}\n${record.decl.description}\n${record.decl.content ?? ''}`;
  let hash = 5381;
  for (let at = 0; at < text.length; at++) { hash = ((hash * 33) ^ text.charCodeAt(at)) >>> 0; }
  return hash.toString(16).padStart(8, '0');
}

/** Whether an item's text changed since its metadata was filled (undefined without metadata). */
export function staleOf(record: ContextRecord): boolean | undefined {
  return record.metadata === undefined ? undefined : record.metadata.contentHash !== contentHashOf(record);
}

type Input = z.input<typeof ContextRecord>;

/** One sample item: a system's own unless `origin` says otherwise, its metadata filled from its text (unless `stale`). */
function sample(name: string, at: number, input: Omit<Partial<Input>, 'decl'> & { readonly title: string; readonly question?: string; readonly when?: string; readonly content: string; readonly stale?: boolean; readonly model?: string }): ContextRecord {
  const { title, question, when, content, stale, model, ...rest } = input;
  const local = name.split('/').slice(1).join('/');
  const record = ContextRecord.parse({
    name, system: name.split('/')[0] ?? 'hub', mentions: { context: [], fns: [] }, stale: false, updatedAt: at, tokens: { full: Math.ceil(content.length / 4), summary: 12 },
    decl: {
      name: local, description: title, content, imports: [], fns: [], suggestFns: [], suggest: 'both', visible: 'both', tags: [],
      ...(question === undefined ? {} : { question }), ...(when === undefined ? {} : { when }),
    },
    ...rest,
  });
  if (question === undefined) { return record; }
  const fields = ['question', 'when', 'askedBy', ...(record.validUntil === undefined ? [] : ['validUntil'])];
  return ContextRecord.parse({ ...record, metadata: { model: model ?? 'anthropic/claude-haiku-5-5', at: at - 2 * DAY, contentHash: stale === true ? 'changed-since' : contentHashOf(record), fields } });
}

/** The sample items: every Review kind, every status the list filters by, the markers and an item page's facts. */
export function reviewSamples(at: number, author: ActorId, admin: ActorId = author): ContextRecord[] {
  const change = (status: ContextRecord['status'], from: ContextRecord['status'] | undefined, ago: number, reason?: string, by: ActorId = admin) => ({
    status, by, at: at - ago, ...(from === undefined ? {} : { from }), ...(reason === undefined ? {} : { reason }),
  });
  const release = 'How do I release a new version of the hub?';
  const port = 'Which port do the UI tests run on?';
  return [
    // a possible duplicate: the older system guide may say the same as the newer resource checklist
    sample('fs/release-steps', at - 40 * DAY, {
      title: 'Releasing the hub', question: release, when: 'When someone asks to publish, tag or release the hub.', askedBy: 'person',
      content: 'Bump the version, push a v* tag, and the release job publishes to npm with trusted publishing.', lastModified: at - 40 * DAY, validUntil: at - 3 * DAY,
      duplicate: { of: 'resource/release-checklist-9f', similarity: 0.93, reason: 'Both answer how to release the hub, with the same tag-and-publish steps.', at: at - 2 * 3_600_000 },
      statusHistory: [change('pending_approval', undefined, 41 * DAY, 'New from fs 0.9.0.', author), change('active', 'pending_approval', 39 * DAY, 'Checked against the release job.')],
    }),
    sample('resource/release-checklist-9f', at - 2 * DAY, {
      system: 'hub', title: 'Release checklist', question: release, when: 'Before a release, or when asked how releases work.', askedBy: 'person',
      content: '1. Bump every package version together.\n2. Push a v* tag.\n3. Watch the release job; it publishes with trusted publishing.', lastModified: at - 2 * DAY,
      origin: { type: 'resource', uri: 'hub://files/docs/release.md', version: '2', copy: 'snapshot' },
    }),
    // a contradiction: two answers to the same question disagree, flagged on both
    sample('memory/ui-tests-port-c3', at - 12 * DAY, {
      system: 'hub', title: 'UI tests port', question: port, when: 'When running the UI tests or the mock hub.', askedBy: 'person', content: 'The UI tests run on port 4310.',
      origin: { type: 'memory', scope: { to: 'everyone' }, author }, lastModified: at - 12 * DAY,
      contradiction: { of: 'resource/testing-md-41', similarity: 0.88, reason: 'One says port 4310, the other says ports above 4700.', at: at - 5 * 3_600_000 },
    }),
    sample('resource/testing-md-41', at - DAY, {
      system: 'hub', title: 'Testing guide', question: port, when: 'When starting a test stack or the mock hub.', askedBy: 'system', content: 'Start the mock hub for UI tests on a port above 4700; 4300 to 4351 belong to the live stacks.',
      origin: { type: 'resource', uri: 'hub://files/docs/testing.md', version: '5', copy: 'live' }, lastModified: at - DAY,
      contradiction: { of: 'memory/ui-tests-port-c3', similarity: 0.88, reason: 'One says port 4310, the other says ports above 4700.', at: at - 5 * 3_600_000 },
    }),
    // waiting for approval: new from a system and from a resource
    sample('calendar/meeting-rooms', at - 6 * 3_600_000, {
      title: 'Meeting rooms', question: 'Which meeting rooms can be booked?', when: 'When booking a meeting or asked about rooms.', askedBy: 'system',
      content: 'Rooms: Oak (8 people, screen), Pine (4 people), Birch (12 people, video kit).', status: 'pending_approval', statusReason: 'New from calendar 1.2.0.',
      statusHistory: [change('pending_approval', undefined, 6 * 3_600_000, 'New from calendar 1.2.0.', author)],
    }),
    sample('resource/onboarding-2b', at - 3 * 3_600_000, {
      system: 'hub', title: 'Onboarding', question: 'What should a new person set up on day one?', when: 'When someone new joins.', askedBy: 'research',
      content: 'Sign in, connect a calendar, pair a phone for approvals, and read the getting started guide.', status: 'pending_approval', statusReason: 'Made from docs/onboarding.md.',
      origin: { type: 'resource', uri: 'hub://files/docs/onboarding.md', version: '1', copy: 'live' },
    }),
    // waiting for removal: its system dropped it
    sample('fs/old-sandbox', at - 90 * DAY, {
      title: 'The old sandbox', question: 'Where do shell commands run?', when: 'When running shell commands.', askedBy: 'system', stale: true,
      content: 'Shell commands run in the old sandbox folder under /tmp.', status: 'pending_removal', statusReason: 'fs 0.9.0 no longer declares it.', lastModified: at - 90 * DAY,
      statusHistory: [change('pending_removal', 'active', DAY, 'fs 0.9.0 no longer declares it.', author)],
    }),
    // hidden, with why
    sample('fs/legacy-paths', at - 120 * DAY, {
      title: 'Legacy paths', content: 'Paths start with /work.', status: 'hidden', statusReason: 'Out of date since the folders were renamed.',
      statusHistory: [change('hidden', 'active', 30 * DAY, 'Out of date since the folders were renamed.')],
    }),
    // ruled out by a plan
    sample('hub/plan-db-sqlite', at - 4 * DAY, {
      title: 'SQLite for the store', question: 'Should the store use SQLite?', when: 'When choosing the store’s database.', askedBy: 'person', content: 'SQLite: one file, no server.',
      status: 'not_applicable', statusReason: 'You chose Postgres for “Which database?”', origin: { type: 'memory', scope: { to: 'everyone' }, author },
      statusHistory: [change('not_applicable', 'pending_plan', 4 * DAY, 'You chose Postgres for “Which database?”')],
    }),
    // split: the original answered two questions, so it was split into one item per question and hidden
    sample('resource/handbook-77', at - 10 * DAY, {
      system: 'hub', title: 'Team handbook', content: 'Holidays are booked in the calendar. Expenses go through the finance form within 30 days.', status: 'hidden', statusReason: 'Split into one item per question.',
      origin: { type: 'resource', uri: 'hub://files/docs/handbook.md', version: '3', copy: 'snapshot' }, split: { into: ['resource/handbook-77-holidays', 'resource/handbook-77-expenses'] },
    }),
    sample('resource/handbook-77-holidays', at - 10 * DAY, {
      system: 'hub', title: 'Booking holidays', question: 'How do I book a holiday?', when: 'When someone asks about time off.', askedBy: 'person', content: 'Holidays are booked in the calendar.',
      split: { from: 'resource/handbook-77' },
    }),
    sample('resource/handbook-77-expenses', at - 10 * DAY, {
      system: 'hub', title: 'Claiming expenses', question: 'How do I claim expenses?', when: 'When someone asks about expenses or receipts.', askedBy: 'person', content: 'Expenses go through the finance form within 30 days.',
      split: { from: 'resource/handbook-77' },
    }),
  ];
}

/** An item as Review shows it (as the hub's `reviewItem`). */
function reviewItem(record: ContextRecord): ContextReviewItem {
  const content = (record.decl.content ?? '').trim();
  return {
    name: record.name, system: record.system, title: record.decl.title ?? record.decl.description, status: record.status, lastModified: lastModifiedOf(record),
    ...(record.decl.question === undefined ? {} : { question: record.decl.question }), ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }),
    ...(content === '' ? {} : { excerpt: content.length > 300 ? `${content.slice(0, 299)}…` : content }),
  };
}

/** The Review kinds a record is in (as the hub's `reviewKinds`). */
function reviewKinds(record: ContextRecord): ContextReviewKind[] {
  if (record.status === 'pending_plan' || record.status === 'staged') { return []; }
  const flagged = liveStatus(record.status) || record.status === 'pending_approval';
  return [
    ...(record.duplicate !== undefined && flagged ? ['duplicate' as const] : []), ...(record.contradiction !== undefined && flagged ? ['contradiction' as const] : []),
    ...(record.status === 'pending_approval' ? ['pending_approval' as const] : []), ...(record.status === 'pending_removal' ? ['pending_removal' as const] : []),
  ];
}

/** The statuses each action starts from, and the one it gives. */
const ACTIONS: Readonly<Record<ContextStatusAction, { readonly from: readonly ContextRecord['status'][]; readonly to: ContextRecord['status'] | 'removed'; readonly not: string }>> = {
  approve: { from: ['pending_approval'], to: 'active', not: 'it is not waiting for approval' },
  hide: { from: ['active', 'not_applicable', 'pending_approval', 'pending_removal', 'pending_plan', 'staged'], to: 'hidden', not: 'it is hidden already' },
  restore: { from: ['hidden', 'not_applicable', 'pending_removal'], to: 'active', not: 'it is not hidden, ruled out or waiting for removal' },
  confirm_removal: { from: ['pending_removal'], to: 'removed', not: 'it is not waiting for removal' },
};

/** Who is asking: their actor and whether they are an admin. */
export interface ReviewWho {
  readonly actor: ActorId;
  readonly admin: boolean;
}

/** The records the review operations read and write, and the clock. */
export interface ReviewRecords {
  records: ContextRecord[];
  readonly clock: () => number;
}

/** The review operations over a graph's records. */
export class ReviewDouble {
  readonly #graph: ReviewRecords;
  setting: NewContextStatusView = { value: 'active' };

  constructor(graph: ReviewRecords) {
    this.#graph = graph;
  }

  #get(name: string): ContextRecord | undefined {
    return this.#graph.records.find((record) => record.name === name);
  }

  #put(record: ContextRecord): void {
    this.#graph.records = this.#graph.records.map((one) => (one.name === record.name ? record : one));
  }

  setStatus(input: z.input<typeof ContextStatusArgs>, who: ReviewWho): ContextStatusResult {
    const args = ContextStatusArgs.parse(input);
    const rule = ACTIONS[args.action];
    const result: ContextStatusResult = { changed: [], skipped: [] };
    for (const name of new Set(args.names)) {
      const record = this.#get(name);
      if (record === undefined) { result.skipped.push({ name, reason: 'there is no such context item' }); continue; }
      const own = record.origin?.type === 'memory' && record.origin.author === who.actor && (args.action === 'hide' || args.action === 'restore');
      if (!who.admin && !own) { result.skipped.push({ name, reason: 'only an admin can do that (the author of a memory can hide and restore it)' }); continue; }
      if (!rule.from.includes(record.status)) { result.skipped.push({ name, reason: rule.not }); continue; }
      if (rule.to === 'removed') {
        this.#graph.records = this.#graph.records.filter((one) => one.name !== name);
        result.changed.push({ name, status: 'removed' });
        continue;
      }
      this.#put({ ...withStatus(record, rule.to, { by: who.actor, reason: args.reason, at: this.#graph.clock() }), updatedAt: this.#graph.clock() });
      result.changed.push({ name, status: rule.to });
    }
    return result;
  }

  review(query: ContextReviewQuery = {}): ContextReviewPage {
    const kinds = new Set<ContextReviewKind>(query.kinds ?? CONTEXT_REVIEW_KINDS);
    const counts = { duplicate: 0, contradiction: 0, pending_approval: 0, pending_removal: 0 };
    const entries: { at: number; entry: ContextReviewEntry }[] = [];
    for (const record of this.#graph.records) {
      for (const kind of reviewKinds(record)) {
        counts[kind] += 1;
        if (!kinds.has(kind)) { continue; }
        const flag = kind === 'duplicate' ? record.duplicate : kind === 'contradiction' ? record.contradiction : undefined;
        const other = flag === undefined ? undefined : this.#get(flag.of);
        entries.push({ at: flag?.at ?? record.statusHistory?.at(-1)?.at ?? record.updatedAt, entry: { kind, item: reviewItem(record), ...(other === undefined ? {} : { other: reviewItem(other) }), ...(flag === undefined ? {} : { flag }) } });
      }
    }
    entries.sort((a, b) => b.at - a.at || a.entry.item.name.localeCompare(b.entry.item.name));
    const offset = Number(query.cursor ?? '0');
    const limit = query.limit ?? 50;
    return ContextReviewPage.parse({ items: entries.slice(offset, offset + limit).map((one) => one.entry), counts, ...(entries.length > offset + limit ? { next: String(offset + limit) } : {}) });
  }

  merge(args: ContextMergeArgs, who: ReviewWho): ContextMergeResult {
    if (!who.admin) { throw reject(403, 'ADMIN_ONLY', 'only an admin can merge context'); }
    if (args.keep === args.drop) { throw reject(422, 'SAME_ITEM', 'give two different items: one to keep and one to merge into it'); }
    const keep = this.#get(args.keep);
    const drop = this.#get(args.drop);
    if (keep === undefined || drop === undefined) { throw reject(404, 'NO_CONTEXT', `there is no context ${keep === undefined ? args.keep : args.drop}`); }
    const { duplicate: keptFlag, ...keptRest } = keep;
    this.#put(keptFlag?.of === drop.name ? keptRest : keep);
    const { duplicate: _flag, ...dropRest } = drop;
    const at = this.#graph.clock();
    this.#put({ ...withStatus(dropRest, 'hidden', { by: who.actor, reason: args.reason ?? `Merged into ${keep.name}.`, at }), updatedAt: at });
    return { kept: keep.name, hidden: drop.name, links: 0, mentions: 0 };
  }

  notDuplicate(args: ContextNotDuplicateArgs, who: ReviewWho): { ok: boolean } {
    if (!who.admin) { throw reject(403, 'ADMIN_ONLY', 'only an admin can clear a duplicate flag'); }
    let found = false;
    for (const [name, other] of [[args.name, args.of], [args.of, args.name]] as const) {
      const record = this.#get(name);
      if (record === undefined) { continue; }
      found = true;
      const { duplicate, ...rest } = record;
      this.#put({ ...(duplicate?.of === other ? rest : record), notDuplicates: [...new Set([...(record.notDuplicates ?? []), other])] });
    }
    if (!found) { throw reject(404, 'NO_CONTEXT', `there is no context ${args.name}`); }
    return { ok: true };
  }

  /** Fill the metadata again: a question from its title when it has none, and the hash of its text now. */
  reextract(names: readonly QualifiedName[], who: ReviewWho): ContextReextractResult {
    if (!who.admin) { throw reject(403, 'ADMIN_ONLY', 'only an admin can fill context metadata again'); }
    const result: ContextReextractResult = { done: [], failed: [] };
    for (const name of new Set(names)) {
      const record = this.#get(name);
      if (record === undefined) { result.failed.push({ name, reason: `there is no context ${name}` }); continue; }
      const question = record.decl.question ?? `What is ${(record.decl.title ?? record.decl.description).toLowerCase()}?`;
      const filled = { ...record, decl: { ...record.decl, question } };
      this.#put({ ...filled, metadata: { model: 'anthropic/claude-haiku-5-5', at: this.#graph.clock(), contentHash: contentHashOf(filled), fields: ['question', 'when', 'askedBy'] } });
      result.done.push({ name, fields: ['question', 'when', 'askedBy'] });
    }
    return result;
  }

  metadata(name: QualifiedName): ContextMetadataView {
    const record = this.#get(name);
    if (record === undefined) { throw reject(404, 'NO_CONTEXT', `there is no context ${name}`); }
    const { decl } = record;
    return ContextMetadataView.parse({
      name: record.name, ...(decl.question === undefined ? {} : { question: decl.question }), ...(decl.when === undefined ? {} : { when: decl.when }),
      ...(record.askedBy === undefined ? {} : { askedBy: record.askedBy }), ...(record.validUntil === undefined ? {} : { validUntil: record.validUntil }),
      lastModified: lastModifiedOf(record), status: record.status, ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }),
      statusHistory: record.statusHistory ?? [], ...(record.metadata === undefined ? {} : { metadata: record.metadata }), metadataStale: staleOf(record) === true,
      ...(record.duplicate === undefined ? {} : { duplicate: record.duplicate }), ...(record.contradiction === undefined ? {} : { contradiction: record.contradiction }),
      notDuplicates: record.notDuplicates ?? [], ...(record.split === undefined ? {} : { split: record.split }),
    });
  }

  setNewStatus(value: NewContextStatus, who: ReviewWho): NewContextStatusView {
    if (!who.admin) { throw reject(403, 'ADMIN_ONLY', 'only an admin can change what new context starts as'); }
    this.setting = { value, setBy: who.actor, updatedAt: this.#graph.clock() };
    return this.setting;
  }
}
