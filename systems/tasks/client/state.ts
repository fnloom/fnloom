/**
 * The tasks pages' state, over the page host: reads are quiet reads of the system's read fns as the person
 * (`readFn`: `tasks/graph`, `table`, `search`, `get`, `related`, `comments`, `history`, `estimate`,
 * `setup_records`), parsed with the fns' own types; changes are the person's own runs in one "Tasks" chat
 * (`host.runs`), so they have the same approvals and undo as in a chat, and each says how it went as a toast.
 *
 * - `TaskSetup`: the boards (with the person's role), types, categories, players and executors, read once per page,
 *   with the config's styles: `look` is how a state, priority, marker, relation, type, category or sub-status looks
 *   (`styleOf`, in the page's theme).
 * - `TaskActions`: run a fn and read again what it changed; its approvals are answered on the page.
 */
import { parseValue, wireType, type GinType, type PageHost, type PageRuns } from '@fnloom/sdk';
import { Json, JsonObject, QualifiedName } from '@fnloom/core';
import { computed, ref, shallowRef } from 'vue';
import { styleOf, subStatusesOf, tasks, type BoardRole, type BoardValue, type CategoryValue, type ExecutorValue, type PlayerValue, type Style, type StyleKind, type StyleSource, type SubStatusDef, type TaskState, type TaskStyles, type TaskTypeValue } from '../shared/index.ts';

/** The contract's fn definitions, for their arg and return types. */
export const FNS = tasks.defs.fns;

const typeSaveArgs: GinType = FNS.type_save.args;
const executorSaveArgs: GinType = FNS.executor_save.args;
/** The args types of saving a task type and an executor, for the setup page's editor (the app's `ValueEditor`). */
export const TYPE_ARGS: unknown = wireType(typeSaveArgs);
export const EXECUTOR_ARGS: unknown = wireType(executorSaveArgs);

/** A problem in words: the error's message, else the fallback. */
export function problemText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== '' ? error.message : fallback;
}

/** A setup record as the pages keep it. */
export interface SetupRecord<T> { readonly id: string; readonly version: number; readonly value: T }
export interface BoardRecord extends SetupRecord<BoardValue> { readonly role: BoardRole }

/** The read fns the pages call. */
export type ReadFn = 'graph' | 'table' | 'search' | 'get' | 'related' | 'comments' | 'history' | 'estimate' | 'setup_records' | 'levels' | 'critical_path' | 'repeats';
/** What a read fn gives, parsed. */
export type ReadResult<K extends ReadFn> = (typeof FNS)[K]['returns'] extends GinType<infer T> ? T : never;

/** Read one of the system's read fns quietly as the person, and parse its answer with the fn's return type. */
export async function readTasks<K extends ReadFn>(host: Pick<PageHost, 'hub'>, fn: K, args: Record<string, unknown>): Promise<ReadResult<K>> {
  const answer = await host.hub.caller('readFn').call({ fn: QualifiedName.parse(`tasks/${fn}`), args: JsonObject.parse(args) });
  const type: GinType<ReadResult<K>> = FNS[fn].returns as GinType<ReadResult<K>>; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- FNS[fn]'s own return type, which K's union can't narrow
  return parseValue(type, answer);
}

/** The setup lists, read once; names and colours for ids. */
export class TaskSetup {
  readonly #host: Pick<PageHost, 'hub'>;
  readonly boards = shallowRef<readonly BoardRecord[]>([]);
  readonly types = shallowRef<readonly SetupRecord<TaskTypeValue>[]>([]);
  readonly categories = shallowRef<readonly SetupRecord<CategoryValue>[]>([]);
  readonly players = shallowRef<readonly SetupRecord<PlayerValue>[]>([]);
  readonly executors = shallowRef<readonly SetupRecord<ExecutorValue>[]>([]);
  /** The tasks config's styles and sub-statuses (as saved; `look` fills the defaults). */
  readonly styles = shallowRef<TaskStyles>({});
  /** Whether the page is dark (built-in colours have a light and a dark one); the page keeps it current. */
  readonly dark = ref(false);
  readonly loaded = ref(false);
  readonly problem = ref('');

  constructor(host: Pick<PageHost, 'hub'>) {
    this.#host = host;
  }

  async load(): Promise<void> {
    try {
      const answer = await readTasks(this.#host, 'setup_records', {});
      this.boards.value = answer.boards;
      this.types.value = answer.types;
      this.categories.value = answer.categories;
      this.players.value = answer.players;
      this.executors.value = answer.executors;
      this.styles.value = answer.styles;
      this.problem.value = '';
      this.loaded.value = true;
    } catch (error) {
      this.problem.value = problemText(error, 'The boards and types could not be read.');
    }
  }

  boardName = (id: string): string | undefined => this.boards.value.find((b) => b.id === id)?.value.name;
  /** A type by id (what a task names), else by key. */
  typeOf = (ref: string | undefined): TaskTypeValue | undefined => (ref === undefined ? undefined : (this.types.value.find((t) => t.id === ref) ?? this.types.value.find((t) => t.value.key === ref))?.value);
  typeName = (ref: string): string | undefined => this.typeOf(ref)?.label;
  /** A category by id (what a task names), else by key (a category's parent). */
  category = (ref: string): CategoryValue | undefined => (this.categories.value.find((c) => c.id === ref) ?? this.categories.value.find((c) => c.value.key === ref))?.value;
  categoryName = (ref: string): string | undefined => this.category(ref)?.label;
  /** The id of the type a key names for a board: the board's own, else the shared one (a board's default type is a key). */
  typeIdFor = (key: string | undefined, board: string | undefined): string | undefined => {
    if (key === undefined) { return undefined; }
    const same = this.types.value.filter((t) => t.value.key === key && (t.value.board === undefined || t.value.board === board));
    return (same.find((t) => t.value.board !== undefined) ?? same[0])?.id;
  };
  roleOn = (board: string): BoardRole | undefined => this.boards.value.find((b) => b.id === board)?.role;
  /** Whether the person may change tasks on a board (editor or admin). */
  canEdit = (board: string): boolean => { const role = this.roleOn(board); return role === 'editor' || role === 'admin'; };
  /** Where looks come from: the config's styles, and the types' and categories' own colours and icons. */
  readonly source = computed((): StyleSource => ({
    styles: this.styles.value,
    types: this.types.value.map((t) => ({ id: t.id, key: t.value.key, label: t.value.label, color: t.value.color, icon: t.value.icon })),
    categories: this.categories.value.map((c) => ({ id: c.id, key: c.value.key, label: c.value.label, color: c.value.color, icon: c.value.icon })),
  }));
  /** How something looks, in the page's theme (`styleOf`). */
  look = (kind: StyleKind, key: string, state?: TaskState): Style => styleOf(this.source.value, kind, key, { dark: this.dark.value, ...(state === undefined ? {} : { state }) });
  /** A state's name, as the config calls it. */
  stateLabel = (state: TaskState): string => this.look('state', state).label;
  /** The sub-statuses a state lists, in order. */
  subStatusesOf = (state: TaskState): SubStatusDef[] => subStatusesOf(this.styles.value, state);
  /** The states a task of a type may be in (every one when the type names none). */
  statesOf = (type: string | undefined): readonly TaskState[] | undefined => this.typeOf(type)?.states;
}

/**
 * People's and groups' names for actor ids (who made a task, who claimed it, who moved it), asked of the hub's
 * pickers (`pick`, the `person` then the `group` source) once per new id. The person themselves is "You"; an id the
 * hub can't name for them (an agent fn's name, a player) stays as it is, or takes the name the page already knows.
 */
export class ActorNames {
  readonly #host: Pick<PageHost, 'hub'>;
  readonly #me: string;
  readonly #myName: string;
  readonly #asked = new Set<string>();
  readonly names = shallowRef<ReadonlyMap<string, string>>(new Map());

  constructor(host: Pick<PageHost, 'hub'>, me: { readonly id: string; readonly name: string }) {
    this.#host = host;
    this.#me = me.id;
    this.#myName = me.name;
  }

  /** Look up the ids not asked yet (quietly: a name is a nicety, never a reason to fail the page). */
  async want(ids: readonly string[]): Promise<void> {
    const wanted = [...new Set(ids)].filter((id) => id !== '' && id !== this.#me && !this.#asked.has(id) && !id.includes('/'));
    if (wanted.length === 0) { return; }
    for (const id of wanted) { this.#asked.add(id); }
    const next = new Map(this.names.value);
    let left = wanted;
    for (const source of ['person', 'group'] as const) {
      if (left.length === 0) { break; }
      try {
        const options = await this.#host.hub.caller('pick').call({ source, values: left.slice(0, 200) });
        for (const option of options) { if (option.missing !== true && option.label !== '' && option.label !== option.value) { next.set(option.value, option.label); } }
      } catch {
        // the ids stay as they are
      }
      left = left.filter((id) => !next.has(id));
    }
    this.names.value = next;
  }

  /** An actor's name: "You" for the person, the hub's name once known, else `known` (a name the page has), else the id. */
  nameOf = (actor: string, known?: string): string => {
    if (actor === this.#me) { return 'You'; }
    return this.names.value.get(actor) ?? known ?? actor;
  };

  /** An actor's own name, the person's too (who made a task reads better as a name than as "You"). */
  fullName = (actor: string, known?: string): string => (actor === this.#me ? this.#myName : this.nameOf(actor, known));
}

/** Where an action is: idle, running, or waiting for the person's approval. */
export type ActPhase = 'idle' | 'running' | 'approval';

/** The person's changes, as their own runs (outside any chat; one that asks first waits in their inbox). */
export class TaskActions {
  readonly #host: Pick<PageHost, 'runs' | 'notify'>;
  #runs: PageRuns | undefined;
  readonly phase = ref<ActPhase>('idle');
  readonly acting = ref('');
  readonly runsRef = shallowRef<PageRuns | undefined>(undefined);
  readonly approval = computed(() => this.runsRef.value?.approvals[0]);

  constructor(host: Pick<PageHost, 'runs' | 'notify'>) {
    this.#host = host;
  }

  #chat(): PageRuns {
    if (this.#runs === undefined) {
      this.#runs = this.#host.runs({ title: () => 'Tasks' });
      this.runsRef.value = this.#runs;
    }
    return this.#runs;
  }

  /** Run a fn as the person; true when it went through. `quiet` leaves the success toast out. */
  async run(fn: string, args: Record<string, unknown>, label: string, options: { readonly quiet?: boolean } = {}): Promise<{ ok: true; output: Json } | { ok: false; problem: string }> {
    this.phase.value = 'running';
    this.acting.value = label;
    try {
      const outcome = await this.#chat().run(QualifiedName.parse(fn), Json.parse(args), { waiting: () => { this.phase.value = 'approval'; } });
      if (outcome.ok) {
        if (options.quiet !== true) { this.#host.notify.ok(label); }
      } else {
        this.#host.notify.error(`${label}: not done`, outcome.problem);
      }
      return outcome;
    } catch (error) {
      const problem = problemText(error, 'It could not be sent.');
      this.#host.notify.error(`${label}: not done`, problem);
      return { ok: false, problem };
    } finally {
      this.phase.value = 'idle';
      this.acting.value = '';
    }
  }

  close(): void {
    this.#runs?.close();
  }
}
