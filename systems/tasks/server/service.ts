/**
 * What every tasks fn shares: who is asking and what they may do (`access.ts`), reading and saving task records with
 * the store's index kept in step, agents' caps per run and per day, dates in the person's zone, blockers read from the
 * store in one batch, the list view of a task (`TaskBrief`) from its index row, notices, and untrusted text fenced
 * before a model reads it.
 *
 * Refusals are thrown as `Refused` and turned into the run's outcome by `guard`: `invalid` for a call the caller can
 * fix (a wrong key, a missing done check: the model reads the problem and calls again), `caller` for a real refusal
 * (no access, a cap reached, someone else holds the claim).
 */
import { fenceUntrusted, type InputProblem, type Json, type RunInfo } from '@fnloom/core';
import type { Data, StoredRecord, SystemStore } from '@fnloom/sdk';
import { z } from 'zod';
import { stored, limitsOf, tasks, type LimitsInput, type TaskLimits } from '../shared/index.ts';
import { isClosed } from '../shared/states.ts';
import { subStatusAfterMove, type TaskStyles } from '../shared/styles.ts';
import { ASSIGNEE_KINDS, type Assignee, type BoardRole, type BoardValue, type CategoryValue, type FieldValue, type TaskBrief, type TaskTypeValue, type TaskValue } from '../shared/types.ts';
import { accessTo, atLeast, refusal, whoOf, type TaskEdition, type Who } from './access.ts';
import { assigned, emit, stateChanged, type TaskEmitter } from './events.ts';
import { refreshGraph } from './graph.ts';
import { boardRows, indexTask } from './records.ts';
import { TaskStore, type IndexRow, type TasksDb } from './store.ts';
import { saveTaskRecord, SetupLookup, type Entry } from './typerefs.ts';

/** The stored types, as `ctx.data` takes them. */
const { Board, Task } = stored;

const DAY = 86_400_000;

/** A refusal a fn turns into its outcome (`guard`). */
export class Refused extends Error {
  override readonly name = 'Refused';
  readonly kind: 'invalid' | 'caller';
  readonly problems: readonly InputProblem[];
  readonly code: string | undefined;
  constructor(kind: 'invalid' | 'caller', message: string, options: { problems?: readonly InputProblem[]; code?: string } = {}) {
    super(message);
    this.kind = kind;
    this.problems = options.problems ?? [];
    this.code = options.code;
  }
}

/** The caller's mistake: the model fixes the call. */
export const invalid = (message: string, problems?: readonly InputProblem[]): Refused => new Refused('invalid', message, problems === undefined ? {} : { problems });
/** A real refusal. */
export const refused = (message: string, code?: string): Refused => new Refused('caller', message, code === undefined ? {} : { code });

/** What the shared code reads of a run's context (and the tasks system's events, which it emits). */
export interface TaskCtx extends TaskEmitter {
  readonly run: RunInfo;
  readonly data: Data;
  readonly store: SystemStore<TasksDb>;
  readonly config: LimitsInput;
  readonly llm: { embed(texts: string[]): Promise<number[][]> };
  notify(notice: { title: string; body: string }): Promise<void>;
  /** The hub's audit log (kept on a hub with `audit.systems`). */
  audit(entry: { action: string; target: { type: string; id: string }; detail?: Json }): Promise<{ readonly recorded: boolean }>;
}

/** What the fns are built from. */
export interface ServiceDeps {
  readonly clock: () => number;
  readonly edition: TaskEdition;
  /** Wake the dispatcher (it tells what a change made ready or unblocked, and starts executors). */
  readonly nudge?: (() => void) | undefined;
}

/** A task record with what the fns need of it. */
export interface TaskRecord {
  readonly id: string;
  readonly version: number;
  readonly value: TaskValue;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly updatedBy: string | undefined;
}

const stores = new WeakMap<object, TaskStore>();

/** The one `TaskStore` over a store (runs and the dispatcher share its turns, so their graph changes never interleave). */
export function taskStoreOf(source: SystemStore<TasksDb>): TaskStore {
  let store = stores.get(source);
  if (store === undefined) { store = new TaskStore(source); stores.set(source, store); }
  return store;
}

/** One run's view of the tasks system: who asks, the store, the limits and the clock. */
export class Session {
  readonly ctx: TaskCtx;
  readonly who: Who;
  readonly store: TaskStore;
  readonly limits: TaskLimits;
  readonly deps: ServiceDeps;
  readonly now: number;
  /** The sub-status before and after each state change `saveTask` made, for the transition `moved` records. */
  readonly #subMoves = new Map<string, { from: string | undefined; to: string | undefined }>();
  /** The last record `saveTask` saved of each task, for the events `moved` tells. */
  readonly #saved = new Map<string, TaskRecord>();
  /** The task types and categories, read once a run needs them. */
  #lookup: Promise<SetupLookup> | undefined;

  constructor(ctx: TaskCtx, deps: ServiceDeps) {
    this.ctx = ctx;
    this.deps = deps;
    this.who = whoOf(ctx.run);
    this.store = taskStoreOf(ctx.store);
    this.limits = limitsOf(ctx.config);
    this.now = deps.clock();
  }

  // ── Access ────────────────────────────────────────────────────────────────

  /** The role the person has on a board; refused below `need`. */
  async require(board: string, need: BoardRole): Promise<BoardRole> {
    const access = await accessTo(this.store, board, this.who);
    if (!atLeast(access.role, need)) { throw refused(refusal(need, access.board, board), 'no-access'); }
    return access.role ?? need;
  }

  /** The boards the person can see: every board for a hub admin (undefined: no filter). */
  async visibleBoards(): Promise<string[] | undefined> {
    if (this.who.admin) { return undefined; }
    return (await this.store.boardsOf(this.who.actors)).map((entry) => entry.board.id);
  }

  /**
   * The person's own board for tasks made with none: the first board they own, else a new "My tasks" board, made
   * once and indexed at once.
   */
  async ownBoard(): Promise<string> {
    const owned = (await this.store.boardsOf([this.who.id])).filter((entry) => entry.owner).sort((a, b) => a.board.name.localeCompare(b.board.name));
    const first = owned[0];
    if (first !== undefined) { return first.board.id; }
    const value: BoardValue = { name: 'My tasks', owner: this.who.id, members: [] };
    const saved = await this.ctx.data.save(Board, value);
    const rows = boardRows(saved.id, value);
    await this.store.putBoard(rows.row, rows.members);
    return saved.id;
  }

  // ── Caps ──────────────────────────────────────────────────────────────────

  /**
   * Count `n` changes an agent makes against its caps (per run and per person per day); a person's own changes are
   * never capped. Refused once a cap is passed, naming the limit to raise.
   */
  async spend(n: number): Promise<void> {
    if (!this.who.agent || n <= 0) { return; }
    const dayStart = Math.floor(this.now / DAY) * DAY;
    const run = await this.store.bump(`run:${this.who.workRun}`, n, this.now + DAY, this.now);
    if (run > this.limits.agentChangesPerRun) {
      if (run - n <= this.limits.agentChangesPerRun) { await this.#capReached('run', this.limits.agentChangesPerRun, `run:${this.who.workRun}`); }
      throw refused(`This run has made ${run - n} task changes, and an agent run may make ${this.limits.agentChangesPerRun} (the tasks config's agentChangesPerRun). Ask the person to go on.`, 'cap-run');
    }
    const day = await this.store.bump(`day:${this.who.id}:${dayStart}`, n, dayStart + DAY, this.now);
    if (day > this.limits.agentChangesPerDay) {
      if (day - n <= this.limits.agentChangesPerDay) { await this.#capReached('day', this.limits.agentChangesPerDay, `day:${this.who.id}:${String(dayStart)}`); }
      throw refused(`Agents have made ${day - n} task changes for this person today, and may make ${this.limits.agentChangesPerDay} (the tasks config's agentChangesPerDay). Ask the person to go on, or wait until tomorrow.`, 'cap-day');
    }
  }

  /** An agent just passed a cap on task changes: told once per run or day. */
  async #capReached(kind: 'run' | 'day', cap: number, key: string): Promise<void> {
    await emit(this.ctx, tasks.events['agent_cap.reached'], { agent: this.who.caller, person: this.who.id, run: this.who.workRun, kind, cap }, { dedupe: key });
  }

  // ── Records ───────────────────────────────────────────────────────────────

  /** A task record the person may see; refused when it is gone or not theirs to see. */
  async task(id: string, need: BoardRole = 'viewer'): Promise<TaskRecord> {
    const record = await this.ctx.data.get(Task, id);
    if (record === undefined) { throw invalid(`There is no task ${id}, or you can't see it.`, [{ path: 'task', message: `no task ${id}` }]); }
    await this.require(record.value.board, need);
    return recordOf(record);
  }

  /** How tasks look and each state's sub-statuses (the config's style fields). */
  get styles(): TaskStyles {
    return this.ctx.config;
  }

  /**
   * Save a task record (new without `id`) and its index row; `expect` refuses a change someone made meanwhile. A state
   * change (against the index row) sets the sub-status to the new state's default, unless the same change sets one
   * the new state lists (`subStatusAfterMove`).
   */
  async saveTask(given: TaskValue, options: { id?: string; expect?: number; created?: number } = {}): Promise<TaskRecord> {
    const before = options.id === undefined ? undefined : await this.store.row(options.id);
    const sub = subStatusAfterMove(this.styles, before === undefined ? undefined : { state: before.state, subStatus: before.sub_status ?? undefined }, given);
    // type and category keys (a record kept from before they were refs) become ids; the assignee refs follow it
    const value = (await this.lookup()).withIds(withSubStatus(given, sub));
    let saved: StoredRecord<TaskValue>;
    try {
      saved = await saveTaskRecord(this.ctx.data, value, options);
    } catch (error) {
      if (options.expect !== undefined && /version|expect|conflict|changed/i.test(error instanceof Error ? error.message : String(error))) {
        throw refused(`Someone changed "${value.name}" (${options.id ?? ''}) since version ${options.expect}: read it again (tasks/get) and redo your change.`, 'conflict');
      }
      throw error;
    }
    const record = recordOf(saved);
    if (before !== undefined && before.state !== record.value.state) { this.#subMoves.set(record.id, { from: before.sub_status ?? undefined, to: record.value.subStatus }); }
    this.#saved.set(record.id, record);
    this.deps.nudge?.();
    await indexTask(this.store, record.id, record.version, record.value, { created: options.created ?? record.createdAt, updated: record.updatedAt });
    // a new assignee or executor (or a new task with one), whoever saved it
    if (before !== undefined || options.id === undefined) {
      await assigned(this.ctx, { task: record.id, value: record.value, from: assigneeOf(before?.assignee ?? null), executorFrom: before?.executor ?? undefined, by: this.who.caller });
    }
    await this.audit(options.id === undefined ? 'task.made' : 'task.changed', record.id, {
      name: record.value.name.slice(0, 300), state: record.value.state, board: record.value.board, version: record.version,
      ...(record.value.assignee === undefined ? {} : { assignee: `${record.value.assignee.kind}:${record.value.assignee.id}` }),
    });
    return record;
  }

  /** Record a state change, with the sub-status it reset (and audit it, where the hub keeps an audit log). */
  async moved(task: string, from: string | undefined, to: string, note?: string, options: { readonly execRun?: string; readonly by?: string } = {}): Promise<void> {
    const sub = this.#subMoves.get(task);
    this.#subMoves.delete(task);
    await this.store.addTransition({ task, from, to, fromSub: sub?.from, toSub: sub?.to, by: this.who.caller, run: this.ctx.run.id, note, at: this.now });
    const value = this.#saved.get(task)?.value ?? (await this.ctx.data.get(Task, task))?.value;
    if (value !== undefined) { await stateChanged(this.ctx, { task, value, from, to, by: options.by ?? this.who.caller, note, execRun: options.execRun }); }
    await this.audit('task.state', task, {
      from: from ?? null, to, ...(note === undefined ? {} : { note: note.slice(0, 500) }),
      ...(sub === undefined || (sub.from === undefined && sub.to === undefined) ? {} : { fromSubStatus: sub.from ?? null, subStatus: sub.to ?? null }),
    });
  }

  /** Record a sub-status change within a state (a transition from and to that state), and audit it. */
  async subMoved(task: string, state: string, from: string | undefined, to: string | undefined, note?: string): Promise<void> {
    await this.store.addTransition({ task, from: state, to: state, fromSub: from, toSub: to, by: this.who.caller, run: this.ctx.run.id, note, at: this.now });
    await this.audit('task.sub_status', task, { state, from: from ?? null, to: to ?? null, ...(note === undefined ? {} : { note: note.slice(0, 500) }) });
  }

  /**
   * Put a task change in the hub's audit log, when the edition has one (`auditLog`, from the hub's `audit.systems`
   * capability); the hub keeps who did it and in which run. Never stops the change it records.
   */
  async audit(action: string, task: string, detail: Json): Promise<void> {
    if (!this.deps.edition.auditLog) { return; }
    try {
      await this.ctx.audit({ action, target: { type: Task.name, id: task }, detail: { ...(this.who.agent ? { by: this.who.caller } : {}), ...(typeof detail === 'object' && detail !== null && !Array.isArray(detail) ? detail : { detail }) } });
    } catch {
      // the audit log is the hub's: a refusal there doesn't undo the change
    }
  }

  /** The task types and categories, read once per run (`typerefs.ts`). */
  lookup(): Promise<SetupLookup> {
    this.#lookup ??= SetupLookup.load(this.ctx.data);
    return this.#lookup;
  }

  /**
   * A task type a task on `board` may have, by key (the board's own, else the shared one) or id; undefined when there
   * is none.
   */
  async typeOf(ref: string, board?: string): Promise<Entry<TaskTypeValue> | undefined> {
    return (await this.lookup()).type(ref, board);
  }

  /** The type a task's record names (an id; a key kept from before refs is resolved for its board). */
  async taskType(value: Pick<TaskValue, 'type' | 'board'>): Promise<Entry<TaskTypeValue> | undefined> {
    if (value.type === undefined) { return undefined; }
    const lookup = await this.lookup();
    return lookup.typeById(value.type) ?? lookup.type(value.type, value.board);
  }

  /** Categories by key or id for a board: the ids (once each, in order), and the refs that name none. */
  async categoriesFor(refs: readonly string[], board: string): Promise<{ ids: string[]; unknown: string[] }> {
    const lookup = await this.lookup();
    const ids: string[] = [];
    const unknown: string[] = [];
    for (const ref of refs) {
      const found = lookup.category(ref, board);
      if (found === undefined) { unknown.push(ref); } else if (!ids.includes(found.id)) { ids.push(found.id); }
    }
    return { ids, unknown };
  }

  /** A task's categories as `get` gives them: id, key and label. */
  async categoryNames(ids: readonly string[]): Promise<Array<{ id: string; key: string; label: string }>> {
    const lookup = await this.lookup();
    return ids.flatMap((id) => { const found: Entry<CategoryValue> | undefined = lookup.categoryById(id); return found === undefined ? [] : [{ id, key: found.value.key, label: found.value.label }]; });
  }

  /** The type and category ids a list's filters mean (a key: every one with that key), or undefined for none. */
  async filterIds(types: readonly string[] | undefined, categories: readonly string[] | undefined): Promise<{ types: string[] | undefined; categories: string[] | undefined }> {
    if (types === undefined && categories === undefined) { return { types: undefined, categories: undefined }; }
    const lookup = await this.lookup();
    return { types: types === undefined ? undefined : lookup.typeIds(types), categories: categories === undefined ? undefined : lookup.categoryIds(categories) };
  }

  /** Briefs with their type's key beside its id. */
  async keyed(briefs: readonly TaskBrief[]): Promise<TaskBrief[]> {
    if (briefs.every((brief) => brief.type === undefined)) { return [...briefs]; }
    const lookup = await this.lookup();
    return briefs.map((brief) => {
      const key = brief.type === undefined ? undefined : lookup.typeById(brief.type)?.value.key;
      return key === undefined ? brief : { ...brief, typeKey: key };
    });
  }

  /** One brief with its type's key. */
  async keyedOne(brief: TaskBrief): Promise<TaskBrief> {
    return (await this.keyed([brief]))[0] ?? brief;
  }

  // ── The graph, read from the store ────────────────────────────────────────

  /** Work the cached graph out again if it is stale (reads change nothing: a lapsed claim reads as open). */
  async fresh(): Promise<void> {
    await refreshGraph(this.store, this.now);
  }

  /** Active tasks whose claim ran out go back to open (only on boards the person can change); writing fns only. */
  async sweepLapsed(): Promise<void> {
    for (const row of await this.store.lapsed(this.now)) {
      const access = await accessTo(this.store, row.board, this.who);
      if (!atLeast(access.role, 'editor')) { continue; }
      const record = await this.ctx.data.get(Task, row.id);
      if (record === undefined || record.value.state !== 'active') { await this.store.dropLease(row.id); continue; }
      const saved = await this.saveTask({ ...record.value, state: 'open' }, { id: row.id });
      await this.store.dropLease(row.id);
      await this.moved(row.id, 'active', 'open', `The claim by ${row.lease_holder ?? 'someone'} ran out.`, { by: 'tasks' });
      await emit(this.ctx, tasks.events['task.claim_lapsed'], { task: row.id, name: saved.value.name, board: saved.value.board, holder: row.lease_holder ?? 'someone' });
    }
  }

  /**
   * The open blockers of some tasks (their own and their ancestors'), and their open children, in a few batched
   * store reads: ancestors walked up a level at a time, then every blocks relation into them.
   */
  async blockers(ids: readonly string[]): Promise<{ blockedBy: Map<string, string[]>; openChildren: Map<string, string[]> }> {
    const parent = new Map<string, string>();
    let frontier = [...new Set(ids)];
    const seen = new Set(frontier);
    while (frontier.length > 0) {
      const up = (await this.store.relationsTouching(frontier, ['parent'])).filter((r) => frontier.includes(r.to));
      frontier = [];
      for (const relation of up) {
        parent.set(relation.to, relation.from);
        if (!seen.has(relation.from)) { seen.add(relation.from); frontier.push(relation.from); }
      }
    }
    const touching = await this.store.relationsTouching([...seen], ['blocks', 'parent']);
    const into = new Map<string, string[]>();
    const children = new Map<string, string[]>();
    for (const relation of touching) {
      if (relation.kind === 'blocks' && seen.has(relation.to)) { into.set(relation.to, [...(into.get(relation.to) ?? []), relation.from]); }
      if (relation.kind === 'parent' && ids.includes(relation.from)) { children.set(relation.from, [...(children.get(relation.from) ?? []), relation.to]); }
    }
    const others = new Set([...[...into.values()].flat(), ...[...children.values()].flat()]);
    const states = new Map((await this.store.rows([...others])).map((row) => [row.id, row.state]));
    const open = (id: string): boolean => { const state = states.get(id); return state === undefined || !isClosed(state); };
    const blockedBy = new Map<string, string[]>();
    const openChildren = new Map<string, string[]>();
    for (const id of ids) {
      const chain = [id];
      for (let at = parent.get(id); at !== undefined && !chain.includes(at); at = parent.get(at)) { chain.push(at); }
      blockedBy.set(id, [...new Set(chain.flatMap((link) => into.get(link) ?? []))].filter(open));
      openChildren.set(id, (children.get(id) ?? []).filter(open));
    }
    return { blockedBy, openChildren };
  }

  /** A task's descendants, a level of the tree at a time. */
  async descendants(id: string, depth = Infinity): Promise<string[]> {
    const found: string[] = [];
    const seen = new Set([id]);
    let frontier = [id];
    for (let level = 0; level < depth && frontier.length > 0; level++) {
      const down = (await this.store.relationsTouching(frontier, ['parent'])).filter((r) => frontier.includes(r.from)).map((r) => r.to).filter((to) => !seen.has(to));
      for (const to of down) { seen.add(to); found.push(to); }
      frontier = [...new Set(down)];
    }
    return found;
  }

  /** The ids a scope covers (`parent`: its descendants), or undefined for no limit; the board checked for access. */
  async scope(args: { board?: string | undefined; parent?: string | undefined }): Promise<{ boards: string[] | undefined; ids: string[] | undefined }> {
    if (args.board !== undefined) { await this.require(args.board, 'viewer'); }
    const boards = args.board === undefined ? await this.visibleBoards() : [args.board];
    if (args.parent === undefined) { return { boards, ids: undefined }; }
    await this.task(args.parent);
    return { boards, ids: await this.descendants(args.parent) };
  }

  // ── Dates and views ───────────────────────────────────────────────────────

  /** A `When` text as an instant: a whole day is the end of that day in the person's zone; a time without an offset is theirs too. */
  instant(text: string): { at: Date; allDay: boolean } {
    return instantOf(text, this.who.zone);
  }

  /** Fence text someone else wrote before a model reads it. */
  fence(text: string | undefined, by: string | undefined, what: string, id: string): string | undefined {
    if (text === undefined || by === this.who.id) { return text; }
    return fenceUntrusted(text, { what, id });
  }

  /** Tell an assignee something: the run's person directly; other people and groups through the outbox (delivered in phase two). */
  async tell(assignee: Assignee | undefined, task: string, title: string, body: string): Promise<void> {
    if (assignee === undefined) { return; }
    if (assignee.kind === 'person' && assignee.id === this.who.id) {
      if (this.who.agent) { await this.ctx.notify({ title, body }); }
      return;
    }
    if (assignee.kind === 'person' || assignee.kind === 'group') {
      await this.store.addNotice({ to_actor: assignee.id, task, title, body, at: this.now });
    }
  }
}

/** A task's value with its sub-status set (or cleared). */
export function withSubStatus(value: TaskValue, sub: string | undefined): TaskValue {
  if (sub === value.subStatus) { return value; }
  const next: TaskValue = { ...value };
  if (sub === undefined) { delete next.subStatus; } else { next.subStatus = sub; }
  return next;
}

/** A stored task as the fns use it. */
export function recordOf(record: StoredRecord<TaskValue>): TaskRecord {
  return { id: record.id, version: record.version, value: record.value, createdAt: record.createdAt, updatedAt: record.updatedAt, updatedBy: record.updatedBy };
}

/** An assignee from its index key (`person:act_1`). */
export function assigneeOf(key: string | null): Assignee | undefined {
  if (key === null) { return undefined; }
  const at = key.indexOf(':');
  const kind = z.enum(ASSIGNEE_KINDS).safeParse(key.slice(0, at));
  return at < 0 || !kind.success ? undefined : { kind: kind.data, id: key.slice(at + 1) };
}

/** A task in a list, from its index row alone. */
export function briefOf(row: IndexRow, extra: { blockedBy?: readonly string[] | undefined; now?: number } = {}): TaskBrief {
  const assignee = assigneeOf(row.assignee);
  const claimed = row.lease_holder !== null && (extra.now === undefined || (row.lease_until ?? 0) >= extra.now);
  return {
    id: row.id,
    name: row.name,
    state: row.state,
    ...(row.sub_status === null ? {} : { subStatus: row.sub_status }),
    board: row.board,
    priority: row.priority,
    ...(row.type === null ? {} : { type: row.type }),
    ...(assignee === undefined ? {} : { assignee }),
    ...(row.due === null ? {} : { due: new Date(row.due) }),
    ...(extra.blockedBy === undefined || extra.blockedBy.length === 0 ? {} : { blockedBy: [...extra.blockedBy] }),
    ready: row.ready,
    ...(row.level === null ? {} : { level: row.level }),
    ...(row.critical ? { critical: true } : {}),
    ...(claimed && row.lease_holder !== null ? { claimedBy: row.lease_holder } : {}),
    version: row.version,
  };
}

/**
 * A `When` text as an instant in a zone: `2026-12-20` is the end of that day there (and `allDay`), `2026-12-20T17:00`
 * that time there, and a text with `Z` or an offset is that instant.
 */
export function instantOf(text: string, zone: string): { at: Date; allDay: boolean } {
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(text)) { return { at: new Date(Date.parse(text)), allDay: false }; }
  const [day = '', time] = text.split('T');
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  const [h = 0, mi = 0, s = 0] = time === undefined ? [23, 59, 59] : time.split(':').map((part) => Math.floor(Number(part)));
  const wall = Date.UTC(y, m - 1, d, h, mi, s, time === undefined ? 999 : 0);
  // the zone's offset at that wall time, asked twice so a change of offset that day lands right
  let at = wall - offsetAt(wall, zone);
  at = wall - offsetAt(at, zone);
  return { at: new Date(at), allDay: time === undefined };
}

/** A zone's offset from UTC at an instant, in ms (east positive). */
export function offsetAt(at: number, zone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(at));
    const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(at / 1000) * 1000;
  } catch {
    return 0;
  }
}

/** What is wrong with a task's type field values: unknown fields, wrong kinds, a choice not offered, a required field missing. */
export function fieldProblems(type: TaskTypeValue | undefined, fields: readonly FieldValue[] | undefined, path: string): InputProblem[] {
  const problems: InputProblem[] = [];
  const defs = new Map((type?.fields ?? []).map((def) => [def.key, def]));
  for (const [i, field] of (fields ?? []).entries()) {
    const def = defs.get(field.field);
    const at = `${path}.fields.${i}`;
    if (def === undefined) {
      problems.push({ path: at, message: type === undefined ? 'this task has no type, so it has no fields' : `${type.label} has no field "${field.field}"; its fields are ${[...defs.keys()].join(', ') || 'none'}` });
      continue;
    }
    const v = field.value;
    const fits = def.kind === 'number' ? typeof v === 'number'
      : def.kind === 'bool' ? typeof v === 'boolean'
        : def.kind === 'date' ? typeof v === 'string' && !Number.isNaN(Date.parse(v))
          : def.kind === 'choice' ? typeof v === 'string' && (def.choices ?? []).includes(v)
            : typeof v === 'string';
    if (!fits) { problems.push({ path: at, message: def.kind === 'choice' ? `${def.label} is one of ${(def.choices ?? []).join(', ')}` : `${def.label} is a ${def.kind}` }); }
  }
  const given = new Set((fields ?? []).map((field) => field.field));
  for (const def of type?.fields ?? []) {
    if (def.required === true && !given.has(def.key)) { problems.push({ path: `${path}.fields`, message: `${def.label} (${def.key}) is required by the type ${type?.label ?? ''}` }); }
  }
  return problems;
}

