/**
 * The tasks pages' state, over the page host: reads are quiet reads of the system's read fns as the person
 * (`readFn`: `tasks/graph`, `table`, `search`, `get`, `related`, `comments`, `history`, `estimate`,
 * `setup_records`), parsed with the fns' own types; changes are the person's own runs in one "Tasks" chat
 * (`host.runs`), so they have the same approvals and undo as in a chat, and each says how it went as a toast.
 *
 * - `TaskSetup`: the boards (with the person's role), types, categories, players and executors, read once per page.
 * - `TaskActions`: run a fn and read again what it changed; its approvals are answered on the page.
 */
import { parseValue, wireType, type GinType, type PageHost, type PageRuns } from '@fnloom/sdk';
import { Json, JsonObject, QualifiedName } from '@fnloom/core';
import { computed, ref, shallowRef } from 'vue';
import { tasks, type BoardRole, type BoardValue, type CategoryValue, type ExecutorValue, type PlayerValue, type TaskState, type TaskTypeValue } from '../shared/index.ts';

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
      this.problem.value = '';
      this.loaded.value = true;
    } catch (error) {
      this.problem.value = problemText(error, 'The boards and types could not be read.');
    }
  }

  boardName = (id: string): string | undefined => this.boards.value.find((b) => b.id === id)?.value.name;
  typeOf = (key: string | undefined): TaskTypeValue | undefined => (key === undefined ? undefined : this.types.value.find((t) => t.value.key === key)?.value);
  typeName = (key: string): string | undefined => this.typeOf(key)?.label;
  category = (key: string): CategoryValue | undefined => this.categories.value.find((c) => c.value.key === key)?.value;
  categoryName = (key: string): string | undefined => this.category(key)?.label;
  roleOn = (board: string): BoardRole | undefined => this.boards.value.find((b) => b.id === board)?.role;
  /** Whether the person may change tasks on a board (editor or admin). */
  canEdit = (board: string): boolean => { const role = this.roleOn(board); return role === 'editor' || role === 'admin'; };
  /** The states a task of a type may be in (every one when the type names none). */
  statesOf = (type: string | undefined): readonly TaskState[] | undefined => this.typeOf(type)?.states;
}

/** Where an action is: idle, running, or waiting for the person's approval. */
export type ActPhase = 'idle' | 'running' | 'approval';

/** The person's changes, as runs in one "Tasks" chat. */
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
