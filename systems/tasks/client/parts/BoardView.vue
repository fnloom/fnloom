<script setup lang="ts">
/**
 * The board view: columns by any field of a task (`?columns=`: the state by default, or sub-status, assignee, category,
 * type, priority, board, executor or due, or a choice field of the task type's own, `field:<key>`, offered when the
 * board is filtered to one type or every shown task's type has it) and optional swimlanes by another (`?lanes=`), each column and lane with its
 * count. The board scrolls in one box both ways: the column headers stay at its top as it scrolls down, and the lanes
 * move sideways together with their titles kept at the left. Drag a card to another column or lane to set that field
 * (a state along the allowed moves, asking for the reason a failure needs; a category swapped for another); a cell
 * it can't go to says why. On a phone the columns and lanes pickers are in the Filters sheet, and each card's
 * Move to… changes its state.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { TASK_STATES, type TaskRow } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { boardOf, choiceFields, columnsFor, dropChange, fieldGrouping, fieldOf, NONE, GROUP_KINDS, groupingFrom, groupingLabel, groupsOf, type DropChange, type Grouping, type Group, type GroupNames, type LaneGrouping } from '../logic/board.ts';
import { assigneeLabel, dueWords, isAgentAssignee } from '../logic/format.ts';
import { useFilters, useTaskGraph } from '../loaders.ts';
import FilterBar from './FilterBar.vue';
import QuickActions from './QuickActions.vue';
import ScrollX from './ScrollX.vue';
import StateBadge from './StateBadge.vue';

const tasks = useTasks();
const { host, setup, me, now, actions } = tasks;
const { Select, LoadState, Icon } = host.components;
const filters = useFilters();
const graph = useTaskGraph(filters);
const columnsText = host.query.bind('columns', 'state');
const lanesText = host.query.bind('lanes', 'none');
const states = computed(() => columnsFor(filters.value.states));
/**
 * The task type choice fields the board can group by: the filter's type's when it picks one, else those every shown
 * task's type has (a task without a type has none). The rows carry each task's field values.
 */
const fields = computed(() => {
  const picked = filters.value.types;
  if (picked.length === 1) { return choiceFields([setup.typeOf(picked[0])]); }
  const shown = graph.tasks.value.filter((task) => states.value.includes(task.state));
  return choiceFields([...new Set(shown.map((task) => task.type))].map((type) => setup.typeOf(type)));
});
const groupings = computed((): Grouping[] => [...GROUP_KINDS, ...fields.value.map((field) => fieldGrouping(field.key))]);
const columnKind = computed((): Grouping => groupingFrom(columnsText.value, fields.value) ?? 'state');
const laneKind = computed((): LaneGrouping => { const lane = groupingFrom(lanesText.value, fields.value); return lane === undefined || lane === columnKind.value ? 'none' : lane; });
const label = (grouping: Grouping): string => groupingLabel(grouping, fields.value);
/** The pickers' choices: "Columns: priority" in the bar (no label shown), "Priority" under the sheet's label. */
const columnChoices = (sheet: boolean) => groupings.value.map((k) => ({ value: k, label: sheet ? label(k) : `Columns: ${label(k).toLowerCase()}` }));
const laneChoices = (sheet: boolean) => [{ value: 'none', label: sheet ? 'None' : 'No lanes' }, ...groupings.value.filter((k) => k !== columnKind.value).map((k) => ({ value: k, label: sheet ? label(k) : `Lanes: ${label(k).toLowerCase()}` }))];
const names = computed((): GroupNames => ({
  category: setup.categoryName, type: setup.typeName, board: setup.boardName, executor: (id) => setup.executors.value.find((e) => e.id === id)?.value.name,
  state: setup.stateLabel, priority: (p) => setup.look('priority', p).label, styles: setup.styles.value,
  me, now: now.value, fields: fields.value,
  known: {
    category: setup.categories.value.filter((c) => c.value.board === undefined || filters.value.board === undefined || c.value.board === filters.value.board).map((c) => c.id),
    type: setup.types.value.filter((t) => t.value.board === undefined || filters.value.board === undefined || t.value.board === filters.value.board).map((t) => t.id),
    executor: setup.executors.value.filter((e) => e.value.board === undefined || filters.value.board === undefined || e.value.board === filters.value.board).map((e) => e.id),
    board: filters.value.board === undefined ? setup.boards.value.map((b) => b.id) : [],
  },
}));
const layout = computed(() => boardOf(graph.tasks.value, states.value, columnKind.value, laneKind.value, names.value));
const shownTasks = computed(() => new Set(layout.value.lanes.flatMap((lane) => [...lane.cells.values()].flatMap((cell) => cell.map((t) => t.id)))).size);
const count = computed(() => (graph.loaded.value ? `${String(shownTasks.value)} tasks` : ''));
const setViews = computed(() => (columnKind.value === 'state' ? 0 : 1) + (laneKind.value === 'none' ? 0 : 1));

// ── dragging: a card's own column and lane, and what a drop on a cell would do ──
const dragging = ref<{ task: TaskRow; column: Group; lane: Group } | undefined>(undefined);
const over = ref('');
function dropsOn(column: Group, lane: Group): DropChange[] | string {
  const drag = dragging.value;
  if (drag === undefined) { return []; }
  const allowed = setup.statesOf(drag.task.type);
  // a sub-status is checked against the state the same drop moves it to
  const after = columnKind.value === 'state' ? TASK_STATES.find((s) => s === column.key) : laneKind.value === 'state' ? TASK_STATES.find((s) => s === lane.key) : undefined;
  const context = { styles: setup.styles.value, after, stateLabel: setup.stateLabel, fields: fields.value };
  const changes = [dropChange(drag.task, columnKind.value, drag.column, column, allowed, context), dropChange(drag.task, laneKind.value, drag.lane, lane, allowed, context)].filter((c): c is DropChange => c !== undefined)
    // a state move first: it resets the sub-status, which the other change may then set
    .sort((a, b) => (a.kind === 'move' ? 0 : 1) - (b.kind === 'move' ? 0 : 1));
  const refused = changes.find((c) => c.kind === 'refused');
  if (refused !== undefined) { return refused.problem; }
  if (changes.some((c) => c.kind === 'update' && typeof c.fields['board'] === 'string' && !setup.canEdit(c.fields['board']))) { return 'You can’t add tasks to that board.'; }
  return changes;
}
/** Why a card can't go to a cell ('' when it can, or it is its own cell). */
const whyNot = (column: Group, lane: Group): string => { const d = dropsOn(column, lane); return typeof d === 'string' ? d : ''; };
const isOwn = (column: Group, lane: Group): boolean => dragging.value !== undefined && dragging.value.column.key === column.key && dragging.value.lane.key === lane.key;
/** While a card is dragged, the page's live reads wait (the board isn't redrawn under the drag). */
let release: (() => void) | undefined;
watch(dragging, (drag) => {
  if (drag !== undefined && release === undefined) { release = tasks.hold(); }
  if (drag === undefined) { release?.(); release = undefined; }
});
onBeforeUnmount(() => { release?.(); });
function startDrag(task: TaskRow, column: Group, lane: Group): void {
  dragging.value = { task, column, lane };
}
async function drop(column: Group, lane: Group): Promise<void> {
  const drag = dragging.value;
  const changes = dropsOn(column, lane);
  dragging.value = undefined;
  over.value = '';
  if (drag === undefined) { return; }
  if (typeof changes === 'string') { host.notify.error(`"${drag.task.name}" can't go there`, changes); return; }
  for (const change of changes) {
    if (change.kind === 'move') {
      if (!(await tasks.move(drag.task, change.to))) { return; }
    } else if (change.kind === 'update') {
      const outcome = await actions.run('tasks/update', { tasks: [{ id: drag.task.id, ...change.fields }] }, `${drag.task.name}: ${change.label}`);
      tasks.changed();
      if (!outcome.ok) { return; }
    }
  }
}
/** A column head's colour mark: a state's, a priority's or a sub-status's configured colour. */
function headTint(column: Group): Record<string, string> {
  const kind = columnKind.value;
  if (column.key === NONE || fieldOf(kind) !== undefined || (kind !== 'state' && kind !== 'priority' && kind !== 'subStatus' && kind !== 'type' && kind !== 'category')) { return {}; }
  return { '--mark': setup.look(kind, kind === 'subStatus' ? column.label : column.key).color };
}
const cellKey = (column: Group, lane: Group) => `${lane.key}/${column.key}`;
const color = (key: string) => setup.category(key)?.color ?? 'var(--text-faint)';
/** The lane a card is in, for its drag (a lane of tasks in several categories: the one it is drawn in). */
const laneGroup = (lane: Group): Group => lane;
const columnOf = (task: TaskRow, column: Group): Group => groupsOf(task, columnKind.value, names.value).find((g) => g.key === column.key) ?? column;
</script>

<template>
  <section class="board-view" data-testid="tasks-board">
    <FilterBar :count="count" :view-count="setViews">
      <template #default="{ sheet }">
        <component :is="Select" :model-value="columnKind" :options="columnChoices(sheet)" label="Columns" :hide-label="!sheet" :size="sheet ? 'md' : 'sm'" data-testid="board-columns" @update:model-value="(v: string) => { columnsText.value = v; }" />
        <component :is="Select" :model-value="laneKind" :options="laneChoices(sheet)" label="Lanes" :hide-label="!sheet" :size="sheet ? 'md' : 'sm'" data-testid="board-lanes" @update:model-value="(v: string) => { lanesText.value = v; }" />
      </template>
    </FilterBar>
    <component :is="LoadState" :loading="graph.loading.value" :problem="graph.problem.value" :ready="graph.loaded.value" :empty="false" @retry="graph.reload">
      <span />
    </component>
    <ScrollX v-if="graph.loaded.value" class="scroller" label="Board columns" both data-testid="board-scroller">
      <div class="board" :style="{ '--columns': layout.columns.length }" :class="{ laned: laneKind !== 'none' }">
        <div class="heads" data-testid="board-heads">
          <div v-for="column in layout.columns" :key="column.key" class="head" :class="{ unlisted: column.unlisted }" :style="headTint(column)" :data-testid="`column-${column.key}`">
            <span class="head-label">{{ column.label }}</span>
            <span class="wip" :aria-label="`${layout.counts.get(column.key) ?? 0} tasks`">{{ layout.counts.get(column.key) ?? 0 }}</span>
          </div>
        </div>
        <section v-for="lane in layout.lanes" :key="lane.key" class="lane" :aria-label="lane.label" data-testid="board-lane">
          <h3 v-if="laneKind !== 'none'" class="lane-title" :class="{ unlisted: lane.unlisted }"><span class="lane-name">{{ lane.label }}</span> <span class="wip">{{ lane.count }}</span></h3>
          <div class="cells">
            <ul
              v-for="column in layout.columns" :key="column.key" class="cell"
              :class="{ over: over === cellKey(column, lane), can: dragging && !isOwn(column, lane) && !whyNot(column, lane), cannot: dragging && !isOwn(column, lane) && whyNot(column, lane) }"
              :aria-label="laneKind === 'none' ? column.label : `${column.label}, ${lane.label}`" :data-testid="`cell-${column.key}`"
              @dragover.prevent="over = cellKey(column, lane)" @dragleave="over = ''" @drop.prevent="drop(column, lane)"
            >
              <li v-if="dragging && !isOwn(column, lane) && whyNot(column, lane) && over === cellKey(column, lane)" class="why" role="status">{{ whyNot(column, lane) }}</li>
              <li
                v-for="task in lane.cells.get(column.key) ?? []" :key="task.id" class="card" :draggable="setup.canEdit(task.board)" data-testid="board-card"
                @dragstart="startDrag(task, columnOf(task, column), laneGroup(lane))" @dragend="dragging = undefined; over = ''" @click="tasks.openTask(task.id)"
              >
                <button type="button" class="name" @click.stop="tasks.openTask(task.id)">{{ task.name }}</button>
                <StateBadge v-if="columnKind !== 'state' || task.subStatus || task.blocked || task.critical || (task.ready && task.state === 'open')" :state="task.state" :blocked="task.blocked" :ready="task.ready" :critical="task.critical" :hide-state="columnKind === 'state' || laneKind === 'state'" :sub-status="columnKind === 'subStatus' || laneKind === 'subStatus' ? undefined : task.subStatus" :unlisted="task.subStatusUnlisted" />
                <div v-if="task.categories.length > 0 && columnKind !== 'category' && laneKind !== 'category'" class="cats">
                  <span v-for="c in task.categories" :key="c" class="cat"><span class="dot" :style="{ background: color(c) }" />{{ setup.categoryName(c) ?? c }}</span>
                </div>
                <p class="meta">
                  <span v-if="columnKind !== 'assignee' && laneKind !== 'assignee'"><component :is="Icon" :name="isAgentAssignee(task.assignee) ? 'cpu' : 'user'" :size="13" /> {{ assigneeLabel(task.assignee, me) }}</span>
                  <span v-if="dueWords(task, now)" :class="{ late: dueWords(task, now)?.late }">{{ dueWords(task, now)?.text }}</span>
                </p>
                <QuickActions class="actions" :task="task" />
              </li>
            </ul>
          </div>
        </section>
      </div>
    </ScrollX>
  </section>
</template>

<style scoped>
.board-view { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
/* one box scrolls both ways: the heads stick to its top, the lane titles to its left */
.scroller { max-height: max(24rem, calc(100dvh - var(--topbar, 56px) - 13rem)); border-radius: var(--radius); }
.board { --col: 17rem; display: grid; gap: var(--space-2); width: max-content; min-width: 100%; padding-bottom: var(--space-2); }
.heads, .cells { display: grid; grid-template-columns: repeat(var(--columns), minmax(var(--col), 1fr)); gap: var(--space-2); }
.heads { position: sticky; top: 0; z-index: 2; padding-bottom: var(--space-1); background: var(--bg, var(--surface)); }
.head { display: flex; justify-content: space-between; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); border-radius: var(--radius); background: var(--surface-2); font-weight: var(--weight-medium); font-size: var(--text-sm); }
.head[style*='--mark'] { box-shadow: inset 0 3px 0 var(--mark); }
.head.unlisted, .lane-title.unlisted { color: var(--text-faint); font-style: italic; }
.head-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wip { min-width: 1.5rem; padding: 0 6px; border-radius: var(--radius-full); background: var(--surface-3); color: var(--text-dim); font-size: var(--text-xs); font-weight: var(--weight-medium); text-align: center; }
.lane { display: grid; gap: var(--space-1); }
.laned .lane { padding-top: var(--space-1); border-top: 1px solid var(--border); }
/* kept clear of the scroller's left fade once the lanes scroll */
.lane-title { position: sticky; left: var(--space-5, 1.5rem); z-index: 1; display: inline-flex; gap: var(--space-2); align-items: center; justify-self: start; max-width: min(100%, 80vw); margin: 0; padding: 2px var(--space-2) 2px 0; background: var(--bg, var(--surface)); font-size: var(--text-sm); color: var(--text); }
.lane-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cell { position: relative; display: grid; align-content: start; gap: var(--space-2); min-height: 4rem; margin: 0; padding: var(--space-1); list-style: none; border-radius: var(--radius); background: color-mix(in srgb, var(--surface-2) 50%, transparent); }
.cell.can { outline: 2px dashed var(--border-strong); outline-offset: -2px; }
.cell.cannot { opacity: 0.55; }
.cell.over.can { outline-color: var(--accent); background: var(--accent-soft); }
.why { padding: var(--space-2); border-radius: var(--radius-sm); background: var(--surface); color: var(--text-dim); font-size: var(--text-xs); box-shadow: var(--shadow-sm); }
.card { display: grid; gap: var(--space-1); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); box-shadow: var(--shadow-sm); cursor: grab; min-width: 0; }
.card:active { cursor: grabbing; }
.name { justify-self: start; padding: 0; border: 0; background: none; color: var(--text); font: inherit; font-weight: var(--weight-medium); text-align: start; cursor: pointer; overflow-wrap: anywhere; }
.name:hover { color: var(--accent); }
.cats { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.cat { display: inline-flex; align-items: center; gap: 4px; font-size: var(--text-xs); color: var(--text-dim); }
.dot { width: 8px; height: 8px; border-radius: 50%; }
.meta { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); margin: 0; font-size: var(--text-xs); color: var(--text-dim); }
.meta:empty { display: none; }
.meta span { display: inline-flex; align-items: center; gap: 4px; }
.late { color: var(--danger); font-weight: var(--weight-medium); }
@media (max-width: 720px) {
  .board { --col: min(78vw, 17rem); }
  .scroller { max-height: max(22rem, calc(100dvh - var(--topbar, 56px) - 10rem)); }
}
</style>
