<script setup lang="ts">
/**
 * The Gantt view: the widgets timeline's gantt (`ChartVisual`, family `timeline`, style `gantt`) fed by `tasks/table`,
 * every channel bound by name (`GANTT_BINDING`): bars from each task's earliest start, dependency arrows, the critical
 * path in a strong colour, progress, due marks (red when late), today's line, and rows under their top task. A click
 * on a bar opens the task. On a phone the chart scrolls sideways inside its own box while the names stay put.
 */
import { columnFacts } from '@fnloom/core';
import ChartVisual from '@fnloom/system-widgets/chart-visual';
import { computed } from 'vue';
import { useTasks } from '../context.ts';
import { GANTT_BINDING, withGroups } from '../logic/gantt.ts';
import { useFilters, useTaskTable } from '../loaders.ts';
import { usePalette } from '../theme.ts';
import FilterBar from './FilterBar.vue';

const tasks = useTasks();
const { LoadState } = tasks.host.components;
const filters = useFilters();
const read = useTaskTable(filters);
const palette = usePalette();
const table = computed(() => (read.table.value === undefined ? undefined : withGroups(read.table.value)));
const facts = computed(() => (table.value === undefined ? undefined : columnFacts(table.value)));
const count = computed(() => (table.value === undefined ? '' : `${String(table.value.rows.length)} tasks${table.value.truncated ? '+' : ''}`));
const idAt = computed(() => table.value?.columns.findIndex((c) => c.name === 'id') ?? -1);
function drill(row: number): void {
  const id = table.value?.rows[row]?.[idAt.value];
  if (typeof id === 'string') { tasks.openTask(id); }
}
const opener = computed(() => ({ label: 'Open', has: () => true, open: (row: readonly unknown[]) => { const id = row[idAt.value]; if (typeof id === 'string') { tasks.openTask(id); } } }));
</script>

<template>
  <section class="gantt-view" data-testid="tasks-gantt">
    <FilterBar :count="count" />
    <component :is="LoadState" :loading="read.loading.value" :problem="read.problem.value" :ready="read.loaded.value" :empty="(table?.rows.length ?? 0) === 0" empty-title="Nothing to plan" empty-body="No tasks match these filters." empty-icon="timeline" @retry="read.reload">
      <!-- the chart scrolls sideways inside its own scroller, which draws its own fades at the edges with more -->
      <div v-if="table && facts" class="chart edge-fade">
        <ChartVisual :table="table" :facts="facts" :bind="GANTT_BINDING" chart-style="gantt" :palette="palette" family="timeline" title="Tasks on a timeline" :opener="opener" @drill="drill" />
      </div>
    </component>
  </section>
</template>

<style scoped>
.gantt-view { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
.chart { min-width: 0; padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
</style>
