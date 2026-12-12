<script setup lang="ts">
/**
 * The board view: a column per state (the usual ones, or the states the filters chose) with how many tasks are in
 * each, optionally in swimlanes by assignee or category (`?lanes=`). Drag a card to another column to move it along
 * the allowed moves (a column it can't go to says why, and failed asks for the reason); on a phone the columns scroll
 * sideways one at a time and each card's Move to… does the same.
 */
import { computed, ref } from 'vue';
import type { TaskRow, TaskState } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { boardOf, columnsFor, LANE_KINDS, LANE_LABELS, nextStates } from '../logic/board.ts';
import { assigneeLabel, dueWords, isAgentAssignee, STATE_LABELS } from '../logic/format.ts';
import { useFilters, useTaskGraph } from '../loaders.ts';
import FilterBar from './FilterBar.vue';
import QuickActions from './QuickActions.vue';
import ScrollX from './ScrollX.vue';
import StateBadge from './StateBadge.vue';

const tasks = useTasks();
const { host, setup, me, now } = tasks;
const { Select, LoadState, Icon } = host.components;
const filters = useFilters();
const graph = useTaskGraph(filters);
const lanesText = host.query.bind('lanes', 'none');
const lanes = computed(() => LANE_KINDS.find((k) => k === lanesText.value) ?? 'none');
const laneChoices = LANE_KINDS.map((k) => ({ value: k, label: LANE_LABELS[k] }));
const columns = computed(() => columnsFor(filters.value.states));
const layout = computed(() => boardOf(graph.tasks.value, columns.value, lanes.value, { category: setup.categoryName, me }));
const count = computed(() => (graph.loaded.value ? `${String([...layout.value.counts.values()].reduce((a, b) => a + b, 0))} tasks` : ''));

const dragging = ref<TaskRow | undefined>(undefined);
const over = ref('');
/** Whether the card being dragged may go to a column (its moves, narrowed by its type). */
const allowed = (state: TaskState): boolean => dragging.value !== undefined && nextStates(dragging.value.state, setup.statesOf(dragging.value.type)).includes(state);
async function drop(state: TaskState): Promise<void> {
  const task = dragging.value;
  dragging.value = undefined;
  over.value = '';
  if (task === undefined || task.state === state) { return; }
  await tasks.move(task, state);
}
const color = (key: string) => setup.category(key)?.color ?? 'var(--text-faint)';
</script>

<template>
  <section class="board-view" data-testid="tasks-board">
    <FilterBar :count="count">
      <component :is="Select" v-model="lanesText" :options="laneChoices" label="Lanes" hide-label size="sm" data-testid="board-lanes" />
    </FilterBar>
    <component :is="LoadState" :loading="graph.loading.value" :problem="graph.problem.value" :ready="graph.loaded.value" :empty="false" @retry="graph.reload">
      <span />
    </component>
    <div v-if="graph.loaded.value" class="columns-box">
      <ScrollX label="Board columns">
        <div class="board" :style="{ '--columns': columns.length }">
          <div class="heads">
            <div v-for="state in columns" :key="state" class="head" :data-testid="`column-${state}`">
              <span>{{ STATE_LABELS[state] }}</span>
              <span class="wip" :aria-label="`${layout.counts.get(state) ?? 0} tasks`">{{ layout.counts.get(state) ?? 0 }}</span>
            </div>
          </div>
          <section v-for="lane in layout.lanes" :key="lane.key" class="lane" :aria-label="lane.label">
            <h3 v-if="lanes !== 'none'" class="lane-title">{{ lane.label }} <span class="wip">{{ lane.count }}</span></h3>
            <div class="cells">
              <ul
                v-for="state in columns" :key="state" class="cell" :class="{ over: over === `${lane.key}/${state}`, can: dragging && allowed(state), cannot: dragging && dragging.state !== state && !allowed(state) }"
                :aria-label="STATE_LABELS[state]" :data-testid="`cell-${state}`"
                @dragover.prevent="over = `${lane.key}/${state}`" @dragleave="over = ''" @drop.prevent="drop(state)"
              >
                <li
                  v-for="task in lane.cells.get(state) ?? []" :key="task.id" class="card" :draggable="setup.canEdit(task.board)" data-testid="board-card"
                  @dragstart="dragging = task" @dragend="dragging = undefined; over = ''" @click="tasks.openTask(task.id)"
                >
                  <button type="button" class="name" @click.stop="tasks.openTask(task.id)">{{ task.name }}</button>
                  <StateBadge v-if="task.blocked || task.critical || (task.ready && task.state === 'open')" :state="task.state" :blocked="task.blocked" :ready="task.ready" :critical="task.critical" hide-state />
                  <div v-if="task.categories.length > 0" class="cats">
                    <span v-for="c in task.categories" :key="c" class="cat"><span class="dot" :style="{ background: color(c) }" />{{ setup.categoryName(c) ?? c }}</span>
                  </div>
                  <p class="meta">
                    <span><component :is="Icon" :name="isAgentAssignee(task.assignee) ? 'cpu' : 'user'" :size="13" /> {{ assigneeLabel(task.assignee, me) }}</span>
                    <span v-if="dueWords(task, now)" :class="{ late: dueWords(task, now)?.late }">{{ dueWords(task, now)?.text }}</span>
                  </p>
                  <QuickActions class="actions" :task="task" />
                </li>
              </ul>
            </div>
          </section>
        </div>
      </ScrollX>
    </div>
  </section>
</template>

<style scoped>
.board-view { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
.columns-box { min-width: 0; max-width: 100%; }
.board { --col: 17rem; display: grid; gap: var(--space-2); width: max-content; min-width: 100%; }
.heads, .cells { display: grid; grid-template-columns: repeat(var(--columns), minmax(var(--col), 1fr)); gap: var(--space-2); }
.head { display: flex; justify-content: space-between; align-items: center; padding: var(--space-2) var(--space-3); border-radius: var(--radius); background: var(--surface-2); font-weight: var(--weight-medium); font-size: var(--text-sm); }
.wip { min-width: 1.5rem; padding: 0 6px; border-radius: var(--radius-full); background: var(--surface-3); color: var(--text-dim); font-size: var(--text-xs); text-align: center; }
.lane { display: grid; gap: var(--space-1); }
.lane-title { display: flex; gap: var(--space-2); align-items: center; margin: var(--space-2) 0 0; font-size: var(--text-sm); color: var(--text-dim); }
.cell { display: grid; align-content: start; gap: var(--space-2); min-height: 4rem; margin: 0; padding: var(--space-1); list-style: none; border-radius: var(--radius); background: color-mix(in srgb, var(--surface-2) 50%, transparent); }
.cell.can { outline: 2px dashed var(--border-strong); outline-offset: -2px; }
.cell.cannot { opacity: 0.55; }
.cell.over.can { outline-color: var(--accent); background: var(--accent-soft); }
.card { display: grid; gap: var(--space-1); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); box-shadow: var(--shadow-sm); cursor: grab; min-width: 0; }
.card:active { cursor: grabbing; }
.name { justify-self: start; padding: 0; border: 0; background: none; color: var(--text); font: inherit; font-weight: var(--weight-medium); text-align: start; cursor: pointer; overflow-wrap: anywhere; }
.name:hover { color: var(--accent); }
.cats { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.cat { display: inline-flex; align-items: center; gap: 4px; font-size: var(--text-xs); color: var(--text-dim); }
.dot { width: 8px; height: 8px; border-radius: 50%; }
.meta { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); margin: 0; font-size: var(--text-xs); color: var(--text-dim); }
.meta span { display: inline-flex; align-items: center; gap: 4px; }
.late { color: var(--danger); font-weight: var(--weight-medium); }
@media (max-width: 720px) { .board { --col: min(78vw, 17rem); } }
</style>
