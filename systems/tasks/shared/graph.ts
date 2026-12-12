/**
 * The task graph's algorithms, pure: what blocks a task, which tasks are ready, the levels of undone tasks (Kahn's
 * algorithm), the critical path and slack (a forward and a backward pass), and the refusal of a relation that would
 * close a loop, with the loop's path. The server feeds them rows of its store (`server/store.ts`), never every record.
 *
 * **The order a graph implies** (the dependency graph, `waitEdges`): an edge `u → v` means `v` waits for `u`.
 * - `blocks(a, b)`: `a → b` (finish-to-start, the only kind for now).
 * - `parent(p, c)`: `c → p`: a parent finishes after its children (it can't be done with open children).
 * - Inherited: a child inherits its ancestors' blockers, so `blocks(a, p)` also gives `a → d` for every descendant `d`
 *   of `p`.
 *
 * A done or cancelled task no longer holds anyone up (a cancelled blocker unblocks, decided), so levels and the
 * critical path run over undone tasks only; loops are refused on the structure itself, whatever the states.
 */
import { isClosed, type TaskState } from './states.ts';

/** The relation kinds (decided): how one task stands to another. */
export const RELATION_KINDS = ['parent', 'blocks', 'related', 'duplicate', 'repeat', 'discovered'] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

/** How each kind reads, `from` first: "A is the parent of B", "A blocks B". */
export const RELATION_WORDS: Readonly<Record<RelationKind, string>> = {
  parent: 'is the parent of',
  blocks: 'blocks',
  related: 'is related to',
  duplicate: 'duplicates',
  repeat: 'is a repeat of',
  discovered: 'was found while doing',
};

/** Kinds read the same both ways: kept once, with the smaller id first. */
export const SYMMETRIC_KINDS: readonly RelationKind[] = ['related'];
/** Kinds that order work: a loop in them is refused. */
export const ORDERING_KINDS: readonly RelationKind[] = ['parent', 'blocks'];

/** One relation: `from` stands in `kind` to `to` (`RELATION_WORDS`). */
export interface Relation {
  readonly from: string;
  readonly to: string;
  readonly kind: RelationKind;
}

/** A relation as kept: symmetric kinds with the smaller id first, so one pair is one row. */
export function normalRelation(relation: Relation): Relation {
  if (SYMMETRIC_KINDS.includes(relation.kind) && relation.to < relation.from) {
    return { from: relation.to, to: relation.from, kind: relation.kind };
  }
  return relation;
}

/** What the algorithms read of a task: its state, its name for messages, and its numbers in milliseconds. */
export interface GraphTask {
  readonly id: string;
  readonly state: TaskState;
  readonly name?: string | undefined;
  /** The time it is expected to take, in ms. */
  readonly estimate?: number | undefined;
  /** The earliest it may start (ms since 1970). */
  readonly start?: number | undefined;
  /** When it is due (ms since 1970). */
  readonly due?: number | undefined;
}

/** Why one task waits for another in the dependency graph. */
export type WaitReason = 'blocks' | 'child' | 'inherited';

/** One edge of the dependency graph: `to` waits for `from`, because of `why` (`via` names the ancestor an inherited blocker blocks). */
export interface WaitEdge {
  readonly from: string;
  readonly to: string;
  readonly why: WaitReason;
  readonly via?: string;
}

/** A task's blocker as `blockersOf` gives it: directly, or through an ancestor it inherits it from. */
export interface Blocker {
  readonly id: string;
  /** The ancestor it blocks, when the task inherits it. */
  readonly via?: string;
}

/** Tasks and their relations, indexed for the algorithms. */
export class TaskGraph {
  readonly tasks: ReadonlyMap<string, GraphTask>;
  readonly #parent = new Map<string, string>();
  readonly #children = new Map<string, string[]>();
  readonly #blockers = new Map<string, string[]>();
  readonly #dependents = new Map<string, string[]>();
  readonly #relations: readonly Relation[];
  #effective = new Map<string, readonly Blocker[]>();

  constructor(tasks: Iterable<GraphTask>, relations: Iterable<Relation>) {
    this.tasks = new Map([...tasks].map((task) => [task.id, task]));
    this.#relations = [...relations];
    for (const relation of this.#relations) {
      if (relation.kind === 'parent') {
        this.#parent.set(relation.to, relation.from);
        push(this.#children, relation.from, relation.to);
      } else if (relation.kind === 'blocks') {
        push(this.#blockers, relation.to, relation.from);
        push(this.#dependents, relation.from, relation.to);
      }
    }
  }

  /** Every relation, as given. */
  get relations(): readonly Relation[] { return this.#relations; }

  /** The task's parent, if it has one. */
  parentOf(id: string): string | undefined { return this.#parent.get(id); }
  /** The task's children. */
  childrenOf(id: string): readonly string[] { return this.#children.get(id) ?? []; }
  /** What blocks the task directly. */
  directBlockers(id: string): readonly string[] { return this.#blockers.get(id) ?? []; }
  /** What the task blocks directly. */
  directDependents(id: string): readonly string[] { return this.#dependents.get(id) ?? []; }

  /** The task's ancestors, nearest first (stops at a loop rather than running forever). */
  ancestors(id: string): string[] {
    const found: string[] = [];
    const seen = new Set([id]);
    for (let at = this.#parent.get(id); at !== undefined && !seen.has(at); at = this.#parent.get(at)) {
      found.push(at);
      seen.add(at);
    }
    return found;
  }

  /** The task's descendants, breadth first. */
  descendants(id: string): string[] {
    return walk(id, (at) => this.childrenOf(at));
  }

  /** Everything that blocks the task: its own blockers and those of its ancestors (which it inherits). */
  blockersOf(id: string): readonly Blocker[] {
    const cached = this.#effective.get(id);
    if (cached !== undefined) { return cached; }
    const found = new Map<string, Blocker>();
    for (const blocker of this.directBlockers(id)) { found.set(blocker, { id: blocker }); }
    for (const ancestor of this.ancestors(id)) {
      for (const blocker of this.directBlockers(ancestor)) {
        if (!found.has(blocker)) { found.set(blocker, { id: blocker, via: ancestor }); }
      }
    }
    const list = [...found.values()];
    this.#effective.set(id, list);
    return list;
  }

  /** The task's blockers that are still open: a task not in the graph counts as open, so nothing is wrongly ready. */
  openBlockers(id: string): readonly Blocker[] {
    return this.blockersOf(id).filter((blocker) => {
      const task = this.tasks.get(blocker.id);
      return task === undefined || !isClosed(task.state);
    });
  }

  /** Whether an open blocker holds the task up (blocked is worked out, never set). */
  isBlocked(id: string): boolean {
    return this.openBlockers(id).length > 0;
  }

  /** The task's children that are still open: a parent waits for them before it is ready or done. */
  openChildren(id: string): string[] {
    return this.childrenOf(id).filter((child) => {
      const task = this.tasks.get(child);
      return task === undefined || !isClosed(task.state);
    });
  }

  /**
   * Whether the task is ready to work on now: it is `open`, nothing open blocks it (its own blockers or its
   * ancestors'), and it has no open children (a parent comes after its children).
   */
  isReady(id: string): boolean {
    const task = this.tasks.get(id);
    return task !== undefined && task.state === 'open' && !this.isBlocked(id) && this.openChildren(id).length === 0;
  }

  /** The ready tasks among `ids` (every task when absent), in the order given. */
  ready(ids?: Iterable<string>): string[] {
    return [...(ids ?? this.tasks.keys())].filter((id) => this.isReady(id));
  }

  /** The dependency graph's edges (`to` waits for `from`), over every task. */
  waitEdges(): WaitEdge[] {
    const edges: WaitEdge[] = [];
    const ids = new Set<string>([...this.tasks.keys(), ...this.#parent.keys(), ...this.#blockers.keys()]);
    for (const id of ids) {
      for (const blocker of this.blockersOf(id)) {
        edges.push(blocker.via === undefined ? { from: blocker.id, to: id, why: 'blocks' } : { from: blocker.id, to: id, why: 'inherited', via: blocker.via });
      }
      const parent = this.#parent.get(id);
      if (parent !== undefined) { edges.push({ from: id, to: parent, why: 'child' }); }
    }
    return edges;
  }

  /**
   * The loop a new `parent` or `blocks` relation would close, as the dependency edges around it, or undefined when it
   * closes none. Every other kind closes no loop. A second parent, or a task as its own parent or blocker, is refused
   * by `relationProblem` before this is asked.
   */
  loopWith(candidate: Relation): WaitEdge[] | undefined {
    if (!ORDERING_KINDS.includes(candidate.kind)) { return undefined; }
    const next = new TaskGraph(this.tasks.values(), [...this.#relations, candidate]);
    return findLoop(next.waitEdges());
  }

  /**
   * What is wrong with adding a relation, in words a model can act on, or undefined when it may be added. Refuses a
   * task related to itself, a second parent (the tree has one parent per task), a relation already there, and a loop
   * in the order (with its path, so the caller can see which link to drop).
   */
  relationProblem(candidate: Relation): string | undefined {
    const relation = normalRelation(candidate);
    if (relation.from === relation.to) { return `A task can't be ${RELATION_WORDS[relation.kind]} itself.`; }
    if (this.#relations.some((r) => r.from === relation.from && r.to === relation.to && r.kind === relation.kind)) {
      return `${this.nameOf(relation.from)} already ${RELATION_WORDS[relation.kind]} ${this.nameOf(relation.to)}.`;
    }
    if (relation.kind === 'parent') {
      const had = this.#parent.get(relation.to);
      if (had !== undefined) {
        return `${this.nameOf(relation.to)} already has a parent (${this.nameOf(had)}): a task has one parent. Remove that relation first, or keep it.`;
      }
    }
    const loop = this.loopWith(relation);
    return loop === undefined ? undefined : `That would make a loop, so nothing could ever start: ${this.loopWords(loop)}. Drop one of these links instead.`;
  }

  /** A loop in words: "A blocks B, B is part of C, C blocks A". */
  loopWords(loop: readonly WaitEdge[]): string {
    return loop.map((edge) => {
      if (edge.why === 'blocks') { return `${this.nameOf(edge.from)} blocks ${this.nameOf(edge.to)}`; }
      if (edge.why === 'child') { return `${this.nameOf(edge.to)} waits for its child ${this.nameOf(edge.from)}`; }
      return `${this.nameOf(edge.from)} blocks ${this.nameOf(edge.via ?? edge.to)}, so also its descendant ${this.nameOf(edge.to)}`;
    }).join(', ');
  }

  /** A task's name and id for messages: `"Write the brief" (rec_1)`. */
  nameOf(id: string): string {
    const name = this.tasks.get(id)?.name;
    return name === undefined ? id : `"${name}" (${id})`;
  }

  /**
   * The undone tasks (every task not done or cancelled) grouped into levels by Kahn's algorithm: level 0 waits for
   * nothing undone, level n waits only for tasks of levels below n. Tasks of one level can be worked at once.
   * `stuck` lists any task left in a loop (never, while loops are refused).
   */
  levels(): Levels {
    const undone = [...this.tasks.values()].filter((task) => !isClosed(task.state)).map((task) => task.id);
    return kahn(undone, this.waitEdges());
  }

  /**
   * The critical path and slack of the undone tasks: a forward pass (earliest start and finish, from `now`, a task's
   * own `start` and what it waits for) and a backward pass (latest start and finish without moving the last finish).
   * `duration` gives a task's expected time in ms (its estimate, or a stand-in); tasks with slack 0 are critical.
   */
  criticalPath(input: { readonly now: number; readonly duration: (task: GraphTask) => number }): CriticalPath {
    return criticalPath(this, input);
  }
}

/** Undone tasks by level, and any left in a loop. */
export interface Levels {
  readonly levels: string[][];
  readonly stuck: string[];
  /** Each task's level. */
  readonly levelOf: ReadonlyMap<string, number>;
}

/** Kahn's algorithm over `ids` and the edges among them: levels, and what is left in a loop. */
export function kahn(ids: readonly string[], edges: readonly WaitEdge[]): Levels {
  const inside = new Set(ids);
  const incoming = new Map<string, number>(ids.map((id) => [id, 0]));
  const out = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const edge of edges) {
    if (!inside.has(edge.from) || !inside.has(edge.to)) { continue; }
    // one wait per pair, however many reasons it has
    const key = `${edge.from}\n${edge.to}`;
    if (seen.has(key)) { continue; }
    seen.add(key);
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
    push(out, edge.from, edge.to);
  }
  const levels: string[][] = [];
  const levelOf = new Map<string, number>();
  let current = ids.filter((id) => incoming.get(id) === 0);
  while (current.length > 0) {
    levels.push(current);
    const next: string[] = [];
    for (const id of current) {
      levelOf.set(id, levels.length - 1);
      for (const to of out.get(id) ?? []) {
        const left = (incoming.get(to) ?? 0) - 1;
        incoming.set(to, left);
        if (left === 0) { next.push(to); }
      }
    }
    current = next;
  }
  return { levels, stuck: ids.filter((id) => !levelOf.has(id)), levelOf };
}

/** One task's place in the schedule, in ms since 1970 (slack and lateness in ms). */
export interface Timing {
  readonly es: number;
  readonly ef: number;
  readonly ls: number;
  readonly lf: number;
  /** How long it can slip without moving the last finish. */
  readonly slack: number;
  /** On the critical path: no slack. */
  readonly critical: boolean;
  /** How long after its due date it is expected to finish (0 when on time or with no due date). */
  readonly lateBy: number;
}

/** The critical path of the undone tasks. */
export interface CriticalPath {
  readonly timings: ReadonlyMap<string, Timing>;
  /** When the last undone task is expected to finish. */
  readonly finish: number;
  /** The longest chain, first to last: the tasks that set the finish. */
  readonly path: string[];
  /** Tasks left in a loop, which have no timing. */
  readonly stuck: string[];
}

/** The forward and backward pass over the graph's undone tasks. */
function criticalPath(graph: TaskGraph, input: { readonly now: number; readonly duration: (task: GraphTask) => number }): CriticalPath {
  const { levels, stuck } = graph.levels();
  const order = levels.flat();
  const inside = new Set(order);
  const preds = new Map<string, Set<string>>();
  const succs = new Map<string, Set<string>>();
  for (const edge of graph.waitEdges()) {
    if (!inside.has(edge.from) || !inside.has(edge.to)) { continue; }
    add(preds, edge.to, edge.from);
    add(succs, edge.from, edge.to);
  }
  const length = (id: string): number => {
    const task = graph.tasks.get(id);
    return task === undefined ? 0 : Math.max(0, input.duration(task));
  };
  const es = new Map<string, number>();
  const ef = new Map<string, number>();
  for (const id of order) {
    const own = graph.tasks.get(id)?.start;
    let start = Math.max(input.now, own ?? input.now);
    for (const pred of preds.get(id) ?? []) { start = Math.max(start, ef.get(pred) ?? start); }
    es.set(id, start);
    ef.set(id, start + length(id));
  }
  const finish = order.reduce((max, id) => Math.max(max, ef.get(id) ?? max), input.now);
  const ls = new Map<string, number>();
  const lf = new Map<string, number>();
  for (const id of [...order].reverse()) {
    let latest = finish;
    for (const succ of succs.get(id) ?? []) { latest = Math.min(latest, ls.get(succ) ?? latest); }
    lf.set(id, latest);
    ls.set(id, latest - length(id));
  }
  const timings = new Map<string, Timing>();
  for (const id of order) {
    const e = es.get(id) ?? input.now;
    const l = ls.get(id) ?? e;
    const slack = l - e;
    const due = graph.tasks.get(id)?.due;
    const end = ef.get(id) ?? e;
    timings.set(id, { es: e, ef: end, ls: l, lf: lf.get(id) ?? end, slack, critical: slack <= 0, lateBy: due !== undefined && end > due ? end - due : 0 });
  }
  return { timings, finish, path: longestChain(order, preds, timings), stuck };
}

/** The chain that sets the finish: from the critical task that ends last, back through critical tasks that end as it starts. */
function longestChain(order: readonly string[], preds: ReadonlyMap<string, ReadonlySet<string>>, timings: ReadonlyMap<string, Timing>): string[] {
  let last: string | undefined;
  for (const id of order) {
    const timing = timings.get(id);
    if (timing === undefined || !timing.critical) { continue; }
    if (last === undefined || timing.ef > (timings.get(last)?.ef ?? -Infinity)) { last = id; }
  }
  const chain: string[] = [];
  const seen = new Set<string>();
  for (let at = last; at !== undefined && !seen.has(at);) {
    chain.unshift(at);
    seen.add(at);
    const start = timings.get(at)?.es;
    at = [...(preds.get(at) ?? [])].find((pred) => timings.get(pred)?.critical === true && timings.get(pred)?.ef === start);
  }
  return chain;
}

/** A loop in a set of edges, as the edges around it in order, or undefined when there is none (depth first, three colours). */
export function findLoop(edges: readonly WaitEdge[]): WaitEdge[] | undefined {
  const out = new Map<string, WaitEdge[]>();
  for (const edge of edges) { push(out, edge.from, edge); }
  const colour = new Map<string, 'grey' | 'black'>();
  const stack: WaitEdge[] = [];
  const visit = (id: string): WaitEdge[] | undefined => {
    colour.set(id, 'grey');
    for (const edge of out.get(id) ?? []) {
      const seen = colour.get(edge.to);
      if (seen === 'grey') {
        const from = stack.findIndex((step) => step.from === edge.to);
        return [...(from === -1 ? [] : stack.slice(from)), edge];
      }
      if (seen === undefined) {
        stack.push(edge);
        const found = visit(edge.to);
        if (found !== undefined) { return found; }
        stack.pop();
      }
    }
    colour.set(id, 'black');
    return undefined;
  };
  for (const id of out.keys()) {
    if (colour.has(id)) { continue; }
    const found = visit(id);
    if (found !== undefined) { return found; }
  }
  return undefined;
}

/** Breadth-first walk from a node (the node itself left out), each node once. */
export function walk(start: string, next: (id: string) => readonly string[], depth = Infinity): string[] {
  const found: string[] = [];
  const seen = new Set([start]);
  let frontier = [start];
  for (let level = 0; level < depth && frontier.length > 0; level++) {
    const after: string[] = [];
    for (const id of frontier) {
      for (const to of next(id)) {
        if (seen.has(to)) { continue; }
        seen.add(to);
        found.push(to);
        after.push(to);
      }
    }
    frontier = after;
  }
  return found;
}

function push<V>(map: Map<string, V[]>, key: string, value: V): void {
  const list = map.get(key);
  if (list === undefined) { map.set(key, [value]); } else { list.push(value); }
}

function add(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key);
  if (set === undefined) { map.set(key, new Set([value])); } else { set.add(value); }
}
