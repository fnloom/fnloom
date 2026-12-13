/**
 * The setup fns (group `setup`): boards, task types, categories, players and executors.
 *
 * - **Boards**: anyone makes their own; a board's admin changes it; only people change who is on a board (an agent's
 *   change of members is refused), and only where the edition shares with other people (`TaskEdition.sharing`).
 * - **Types and categories**: anyone for their own boards, hub admins for shared ones (no board); a person saves them
 *   directly (`type_save`, `category_save`, people only), an agent proposes them and the person approves first
 *   (`type_propose`, `category_propose`, with a preview of what would change).
 * - **Players**: anyone; their owner or an admin changes them.
 * - **Executors**: people only, from the targets the admin allows (`executorTargets`); each is saved with a fn of the
 *   kind `tasks/executor` its runs are runs of (`exec/kind.ts`), its approval mode recorded with `hub/fns_allow_runs`.
 *   Executors on other hubs (target `hub`) are fnloom Enterprise (`TaskEdition.remoteExecutors`).
 */
import { Filter, type PreviewAnswer, type PreviewPart } from '@fnloom/core';
import { encodeValue, type Infer } from '@fnloom/sdk';
import { ExecutorPayload, stored, type SETUP_KINDS, type TasksContract } from '../shared/index.ts';
import type { BoardValue, CategoryValue, ExecutorValue, PlayerValue, TaskTypeValue } from '../shared/types.ts';
import { TASK_STATES } from '../shared/states.ts';
import { defaultSubStatus, subStatusesOf } from '../shared/styles.ts';
import { targetProblems } from './exec/kind.ts';
import type { TaskFns } from './fns.ts';
import { guard } from './fns.ts';
import { boardRows, indexTask } from './records.ts';
import { boardChanged } from './events.ts';
import { invalid, refused, Session, type ServiceDeps, type TaskCtx } from './service.ts';

/** The stored types, as `ctx.data` takes them. */
const { Board, Category, Executor, Player, TaskType } = stored;

type TypeArgs = Infer<TasksContract['defs']['fns']['type_save']['args']>;
type CategoryArgs = Infer<TasksContract['defs']['fns']['category_save']['args']>;

/** The setup fns, built from the clock and the edition. */
export function setupFns(deps: ServiceDeps): Pick<TaskFns, 'setup' | 'board_save' | 'type_save' | 'type_propose' | 'category_save' | 'category_propose' | 'player_save' | 'executor_save' | 'setup_remove'> {
  const open = (ctx: TaskCtx) => new Session(ctx, deps);

  /** Whether the person may change something owned by `owner` on `board` (or shared, with none). */
  const mayChange = async (s: Session, owner: string | undefined, board: string | undefined): Promise<void> => {
    if (s.who.admin) { return; }
    if (board !== undefined) { await s.require(board, 'admin'); return; }
    if (owner !== undefined && owner === s.who.id) { return; }
    throw refused('Only a hub admin changes what every board shares; give a board to make it for that board alone.', 'admins-only');
  };

  const saveType = async (s: Session, args: TypeArgs) => {
    const had = args.id === undefined ? undefined : await s.ctx.data.get(TaskType, args.id);
    if (args.id !== undefined && had === undefined) { throw invalid(`There is no task type ${args.id}.`, [{ path: 'id', message: 'unknown' }]); }
    await mayChange(s, had?.value.owner ?? s.who.id, args.board ?? had?.value.board);
    const clash = await s.typeOf(args.key, args.board);
    if (clash !== undefined && clash.id !== args.id && clash.value.board === args.board) { throw invalid(`A task type "${args.key}" already exists${args.board === undefined ? '' : ' on that board'}: change it (give its id) or pick another key.`, [{ path: 'key', message: 'taken' }]); }
    const value: TaskTypeValue = {
      key: args.key, label: args.label,
      fields: args.fields ?? had?.value.fields ?? [], measures: args.measures ?? had?.value.measures ?? [], doneChecks: args.doneChecks ?? had?.value.doneChecks ?? [],
      review: args.review ?? had?.value.review ?? 'never', owner: had?.value.owner ?? s.who.id,
      ...pick(args, had?.value, ['description', 'icon', 'color', 'instructions', 'states', 'defaultExecutor', 'defaultEstimate', 'board'] as const),
    };
    const problems = typeProblems(value);
    if (problems.length > 0) { throw invalid('The task type doesn\'t hold together.', problems); }
    const saved = await s.ctx.data.save(TaskType, value, args.id === undefined ? {} : { id: args.id });
    return { id: saved.id, key: value.key };
  };

  const saveCategory = async (s: Session, args: CategoryArgs) => {
    const had = args.id === undefined ? undefined : await s.ctx.data.get(Category, args.id);
    if (args.id !== undefined && had === undefined) { throw invalid(`There is no category ${args.id}.`, [{ path: 'id', message: 'unknown' }]); }
    await mayChange(s, had?.value.owner ?? s.who.id, args.board ?? had?.value.board);
    const value: CategoryValue = { key: args.key, label: args.label, owner: had?.value.owner ?? s.who.id, ...pick(args, had?.value, ['color', 'icon', 'parent', 'board'] as const) };
    const saved = await s.ctx.data.save(Category, value, args.id === undefined ? {} : { id: args.id });
    return { id: saved.id, key: value.key };
  };

  return {
    setup: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const kinds = new Set(args.kinds ?? ['boards', 'types', 'categories', 'players', 'executors']);
          const mine = await s.store.boardsOf(s.who.actors);
          if (mine.every((entry) => !entry.owner)) { await s.ownBoard(); }
          const boards = (await s.store.boardsOf(s.who.actors)).map((entry) => ({ id: entry.board.id, name: entry.board.name, role: entry.owner ? 'admin' : entry.roles.join(', '), paused: entry.board.paused }));
          const visible = new Set(boards.map((b) => b.id));
          const fits = (board: string | undefined) => (board === undefined ? true : (args.board === undefined ? visible.has(board) || s.who.admin : board === args.board));
          const list = async <T>(type: Parameters<typeof ctx.data.find<T>>[0]) => (await ctx.data.find(type, { query: { limit: 200 } })).items;
          return ctx.done({
            boards: kinds.has('boards') ? boards.filter((b) => args.board === undefined || b.id === args.board) : [],
            types: kinds.has('types') ? (await list(TaskType)).filter((t) => fits(t.value.board)).map((t) => ({ id: t.id, key: t.value.key, label: t.value.label, ...(t.value.description === undefined ? {} : { description: t.value.description }), fields: t.value.fields.map((f) => `${f.key} (${f.kind})`), doneChecks: t.value.doneChecks.length, review: t.value.review })) : [],
            categories: kinds.has('categories') ? (await list(Category)).filter((c) => fits(c.value.board)).map((c) => ({ id: c.id, key: c.value.key, label: c.value.label, ...(c.value.parent === undefined ? {} : { parent: c.value.parent }) })) : [],
            players: kinds.has('players') ? (await list(Player)).map((p) => ({ id: p.id, name: p.value.name, ...(p.value.about === undefined ? {} : { about: s.fence(p.value.about, p.value.owner, 'player notes', p.id) ?? '' }) })) : [],
            executors: kinds.has('executors') ? (await list(Executor)).filter((e) => fits(e.value.board)).map((e) => ({ id: e.id, name: e.value.name, target: targetWords(e.value), trigger: e.value.trigger, enabled: e.value.enabled })) : [],
            subStatuses: TASK_STATES.flatMap((state) => {
              const texts = subStatusesOf(s.styles, state).map((def) => def.text);
              const fallback = defaultSubStatus(s.styles, state);
              return texts.length === 0 ? [] : [{ state, subStatuses: texts, ...(fallback === undefined ? {} : { default: fallback }) }];
            }),
          });
        });
      },
    },

    board_save: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const had = args.id === undefined ? undefined : await ctx.data.get(Board, args.id);
          if (args.id !== undefined && had === undefined) { throw invalid(`There is no board ${args.id}.`, [{ path: 'id', message: 'unknown' }]); }
          if (had !== undefined && args.id !== undefined) { await s.require(args.id, 'admin'); }
          if (args.members !== undefined) {
            if (s.who.agent) { throw refused('Who is on a board is the person\'s to change: ask them to do it from the board\'s page.', 'people-only'); }
            if (args.members.length > 0 && !deps.edition.sharing) { throw refused('Boards with other people and groups come with fnloom Pro.', 'edition'); }
          }
          const name = args.name ?? had?.value.name;
          if (name === undefined) { throw invalid('A new board needs a name.', [{ path: 'name', message: 'required' }]); }
          await s.spend(1);
          const value: BoardValue = {
            name, owner: had?.value.owner ?? s.who.id, members: args.members ?? had?.value.members ?? [],
            ...pick(args, had?.value, ['description', 'defaultType', 'color', 'spendCap', 'paused', 'dueSoon'] as const),
          };
          const saved = await ctx.data.save(Board, value, args.id === undefined ? {} : { id: args.id });
          const rows = boardRows(saved.id, value);
          await s.store.putBoard(rows.row, rows.members);
          await boardChanged(ctx, saved.id, had?.value, value, s.who.caller);
          return ctx.done({ id: saved.id, name });
        });
      },
    },

    type_save: { async run(args, ctx) { return guard(ctx, async () => ctx.done(await saveType(open(ctx), args))); } },
    type_propose: {
      async run(args, ctx) { return guard(ctx, async () => ctx.done(await saveType(open(ctx), args))); },
      preview: async (args, ctx) => typePreview(args, (await ctx.data.find(TaskType, { query: { filters: [Filter.parse({ field: 'key', op: 'is', value: args.key })], limit: 5 } })).items.find((item) => item.id === args.id || item.value.board === args.board)?.value),
    },
    category_save: { async run(args, ctx) { return guard(ctx, async () => ctx.done(await saveCategory(open(ctx), args))); } },
    category_propose: {
      async run(args, ctx) { return guard(ctx, async () => ctx.done(await saveCategory(open(ctx), args))); },
      preview: (args) => Promise.resolve<PreviewAnswer>({
        preview: { title: `${args.id === undefined ? 'New task category' : 'Change task category'}: ${args.label}`, parts: [{ type: 'text', text: `Key **${args.key}**${args.parent === undefined ? '' : `, under ${args.parent}`}${args.board === undefined ? ', for every board' : `, for board ${args.board}`}.` }], irreversible: false },
      }),
    },

    player_save: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const had = args.id === undefined ? undefined : await ctx.data.get(Player, args.id);
          if (args.id !== undefined && had === undefined) { throw invalid(`There is no player ${args.id}.`, [{ path: 'id', message: 'unknown' }]); }
          if (had !== undefined && had.value.owner !== s.who.id && !s.who.admin) { throw refused('Only whoever added a player, or an admin, changes it.', 'not-owner'); }
          const name = args.name ?? had?.value.name;
          if (name === undefined) { throw invalid('A new player needs a name.', [{ path: 'name', message: 'required' }]); }
          await s.spend(1);
          const value: PlayerValue = { name, owner: had?.value.owner ?? s.who.id, ...pick(args, had?.value, ['about', 'contact', 'notify'] as const) };
          const saved = await ctx.data.save(Player, value, args.id === undefined ? {} : { id: args.id });
          return ctx.done({ id: saved.id, name });
        });
      },
    },

    executor_save: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          const had = args.id === undefined ? undefined : await ctx.data.get(Executor, args.id);
          if (args.id !== undefined && had === undefined) { throw invalid(`There is no executor ${args.id}.`, [{ path: 'id', message: 'unknown' }]); }
          if (had !== undefined && had.value.owner !== s.who.id && !s.who.admin) { throw refused('Only whoever set up an executor, or an admin, changes it.', 'not-owner'); }
          const board = args.board ?? had?.value.board;
          if (board !== undefined) { await s.require(board, 'admin'); }
          const name = args.name ?? had?.value.name;
          const target = args.target ?? had?.value.target;
          if (name === undefined || target === undefined) { throw invalid('A new executor needs a name and a target.', [{ path: name === undefined ? 'name' : 'target', message: 'required' }]); }
          if (!s.limits.executorTargets.includes(target.kind)) { throw refused(`The admin allows only these executor targets: ${s.limits.executorTargets.join(', ')}.`, 'target-not-allowed'); }
          if (target.kind === 'hub' && !deps.edition.remoteExecutors) { throw refused('Executors on other hubs come with fnloom Enterprise.', 'edition'); }
          const missing = targetProblems(target);
          if (missing.length > 0) { throw invalid(missing.join(' '), [{ path: 'target', message: 'incomplete' }]); }
          const value: ExecutorValue = {
            name, target, trigger: args.trigger ?? had?.value.trigger ?? 'on-request', approval: args.approval ?? had?.value.approval ?? 'each',
            limits: args.limits ?? had?.value.limits ?? {}, enabled: args.enabled ?? had?.value.enabled ?? true, owner: had?.value.owner ?? s.who.id,
            ...(board === undefined ? {} : { board }), ...pick(args, had?.value, ['instructions'] as const),
          };
          const saved = await ctx.data.save(Executor, value, args.id === undefined ? {} : { id: args.id });
          // its runs are runs of a saved fn of the kind tasks/executor, as its owner, asking as its approval mode says
          const payload: ExecutorPayload = { executor: saved.id, name, target, approval: value.approval };
          const fn = await ctx.fns.saveFn({
            kind: 'tasks/executor', name: had?.value.fn?.split('/')[1] ?? `executor_${saved.id.replace(/[^a-z0-9]/gi, '').slice(-12).toLowerCase()}`,
            description: `Works on one task as the executor "${name}" (${targetWords(value)}).`, payload: encodeValue(ExecutorPayload, payload), replace: true,
          });
          await ctx.fns.allowRuns({ fn: fn.fn, allow: value.approval === 'never' });
          await ctx.data.save(Executor, { ...value, fn: fn.fn }, { id: saved.id });
          return ctx.done({ id: saved.id, name });
        });
      },
    },

    setup_remove: {
      async run(args, ctx) {
        return guard(ctx, async () => {
          const s = open(ctx);
          if (args.kind === 'boards') {
            await s.require(args.id, 'admin');
            const { rows } = await s.store.find({ boards: [args.id] }, 'created', { offset: 0, limit: 1 });
            if (rows.length > 0) { throw refused('That board still has tasks: move or remove them first.', 'not-empty'); }
            const removed = await ctx.data.remove(Board, args.id);
            await s.store.dropBoard(args.id);
            return ctx.done({ removed });
          }
          const type = args.kind === 'types' ? TaskType : args.kind === 'categories' ? Category : args.kind === 'players' ? Player : Executor;
          const had = await ctx.data.get<{ owner: string; board?: string | undefined }>(type, args.id);
          if (had === undefined) { return ctx.done({ removed: false }); }
          if (had.value.owner !== s.who.id) { await mayChange(s, undefined, had.value.board); }
          // a type or category in use is cleared from its tasks by the hub (the ref's onRemove), as removing one always
          // left them without it; their index follows. A removed player's tasks become unassigned.
          const naming = args.kind === 'types' ? await s.store.tasksNaming('type', args.id)
            : args.kind === 'categories' ? await s.store.tasksNaming('category', args.id)
              : args.kind === 'players' ? await s.store.tasksAssigned(`player:${args.id}`) : [];
          const removed = await ctx.data.remove(type, args.id);
          if (removed) { await afterRemoval(s, args.kind, args.id, naming); }
          return ctx.done({ removed });
        });
      },
    },
  };
}

/**
 * After a type, category or player is removed: each task that named it (the hub cleared the ref) is indexed again, and a
 * task assigned to the removed player loses its assignee (its hidden ref is gone with the player).
 */
async function afterRemoval(s: Session, kind: (typeof SETUP_KINDS)[number], id: string, tasks: readonly string[]): Promise<void> {
  for (const task of tasks) {
    const record = await s.ctx.data.get(stored.Task, task);
    if (record === undefined) { continue; }
    if (kind === 'players' && record.value.assignee?.kind === 'player' && record.value.assignee.id === id) {
      const next = { ...record.value };
      delete next.assignee;
      await s.saveTask(next, { id: task, created: record.createdAt }).catch(() => undefined);
      continue;
    }
    const row = await s.store.row(task);
    await s.store.serial(() => indexTask(s.store, task, record.version, record.value, { created: row?.created ?? record.createdAt, updated: record.updatedAt }));
  }
}

/** The fields of `args` that are given, else the record's, for optional fields of one type. */
function pick<V extends object, const K extends readonly (keyof V)[]>(args: Partial<Pick<V, K[number]>>, had: V | undefined, keys: K): Partial<Pick<V, K[number]>> {
  const out: Partial<Pick<V, K[number]>> = {};
  for (const key of keys) {
    const value = args[key] ?? had?.[key];
    if (value !== undefined) { out[key] = value; }
  }
  return out;
}

/** What is wrong with a task type: keys used twice, a choice field with no choices. */
export function typeProblems(type: TaskTypeValue): Array<{ path: string; message: string }> {
  const problems: Array<{ path: string; message: string }> = [];
  const twice = (list: readonly { key: string }[], path: string) => {
    const seen = new Set<string>();
    for (const [i, item] of list.entries()) {
      if (seen.has(item.key)) { problems.push({ path: `${path}.${i}.key`, message: `"${item.key}" is used twice` }); }
      seen.add(item.key);
    }
  };
  twice(type.fields, 'fields');
  twice(type.measures, 'measures');
  twice(type.doneChecks, 'doneChecks');
  for (const [i, field] of type.fields.entries()) {
    if (field.kind === 'choice' && (field.choices ?? []).length === 0) { problems.push({ path: `fields.${i}.choices`, message: 'a choice field lists its choices' }); }
  }
  for (const [i, m] of type.measures.entries()) {
    if (m.key === 'time' || m.key === 'cost') { problems.push({ path: `measures.${i}.key`, message: 'time and cost are always measured; name another' }); }
  }
  return problems;
}

/** The card an agent's proposed task type shows the person: what it is, and what changes. */
export function typePreview(args: TypeArgs, before: TaskTypeValue | undefined): PreviewAnswer {
  const parts: PreviewPart[] = [
    { type: 'text', text: `${before === undefined ? 'A new task type' : 'A change to the task type'} **${args.label}** (${args.key})${args.board === undefined ? ', for every board' : `, for board ${args.board}`}.${args.description === undefined ? '' : `\n\n${args.description}`}` },
  ];
  const lines: string[] = [];
  if (args.fields !== undefined) { lines.push(`Fields: ${args.fields.map((f) => `${f.label} (${f.kind}${f.required === true ? ', required' : ''})`).join(', ') || 'none'}`); }
  if (args.measures !== undefined) { lines.push(`Measures: ${args.measures.map((m) => m.label).join(', ') || 'none'}`); }
  if (args.doneChecks !== undefined) { lines.push(`Done when: ${args.doneChecks.map((c) => c.check).join('; ') || 'no checks'}`); }
  if (args.review !== undefined) { lines.push(`Review: ${args.review === 'never' ? 'none' : args.review === 'agents' ? 'when an agent finishes one' : 'always'}`); }
  if (lines.length > 0) { parts.push({ type: 'text', text: lines.map((line) => `- ${line}`).join('\n') }); }
  if (args.instructions !== undefined) { parts.push({ type: 'code', language: 'markdown', title: 'How to do one', code: args.instructions }); }
  return { preview: { title: `${before === undefined ? 'New task type' : 'Change task type'}: ${args.label}`, parts, irreversible: false } };
}

/** An executor's target in words. */
function targetWords(executor: ExecutorValue): string {
  const t = executor.target;
  switch (t.kind) {
    case 'fn': return `fn ${t.fn ?? ''}`;
    case 'chat': return `chat ${t.chat ?? ''}`;
    case 'claude': return `Claude Code in ${t.folder ?? ''}`;
    case 'hub': return `${t.tool ?? ''} on ${t.url ?? 'another hub'}`;
  }
}

