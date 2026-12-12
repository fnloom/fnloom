<script setup lang="ts">
/**
 * The context list's quick filters above it: one status at a time (every status, or active, hidden, not applicable,
 * waiting for approval or waiting for removal), each with how many items have it, and who asked the questions items
 * answer (anyone, a person, a system, research). Both are the list's own query (`v-model`), so a pill in the search box
 * and these always agree: choosing here writes a `status is …` or `askedBy is …` filter, and a written filter shows
 * here. The status chips scroll sideways in their own strip on a phone.
 */
import { computed, ref } from 'vue';
import { UiSelect, useMoreEdges } from '../../ui/index.ts';
import type { SearchQuery } from '../../ui/search.ts';
import { STATUS_WORDS } from '../logic/context.ts';
import { ASKED_WORDS, fieldIs, FILTER_STATUSES, withFieldIs } from '../logic/review.ts';

const props = defineProps<{ statusCounts: ReadonlyMap<string, number> | undefined; askerCounts: ReadonlyMap<string, number> | undefined }>();
const model = defineModel<SearchQuery>({ required: true });

const status = computed(() => fieldIs(model.value, 'status'));
const total = computed(() => (props.statusCounts === undefined ? undefined : [...props.statusCounts.values()].reduce((sum, count) => sum + count, 0)));
/** The chip strip, faded at an end with more chips beyond it. */
const strip = ref<HTMLElement | null>(null);
const edges = useMoreEdges(strip);
const chips = computed(() => [
  { value: undefined, label: 'All', count: total.value },
  ...FILTER_STATUSES.map((value) => ({ value, label: STATUS_WORDS[value], count: props.statusCounts?.get(value) ?? (props.statusCounts === undefined ? undefined : 0) })),
]);

const ANYONE = 'anyone';
const asker = computed({
  get: () => fieldIs(model.value, 'askedBy') ?? ANYONE,
  set: (value: string) => { model.value = withFieldIs(model.value, 'askedBy', value === ANYONE ? undefined : value); },
});
const askerOptions = computed(() => [
  { value: ANYONE, label: 'Asked by anyone' },
  ...Object.entries(ASKED_WORDS).map(([value, label]) => {
    const count = props.askerCounts?.get(value);
    return { value, label: count === undefined ? `Asked by ${label.toLowerCase()}` : `Asked by ${label.toLowerCase()} (${count.toLocaleString()})` };
  }),
]);

function choose(value: string | undefined): void {
  model.value = withFieldIs(model.value, 'status', value);
}
</script>

<template>
  <div class="status-filter" data-testid="status-filter">
    <div ref="strip" class="chips edge-fade" :data-more="edges || undefined" role="group" aria-label="Status">
      <button
        v-for="chip in chips" :key="chip.value ?? 'all'" type="button" class="chip" :aria-pressed="status === chip.value ? 'true' : 'false'"
        :data-status="chip.value ?? 'all'" data-testid="status-chip" @click="choose(chip.value)"
      >
        <span>{{ chip.label }}</span>
        <span v-if="chip.count !== undefined" class="count">{{ chip.count.toLocaleString() }}</span>
      </button>
    </div>
    <UiSelect v-model="asker" :options="askerOptions" label="Asked by" hide-label size="sm" class="asker" data-testid="asker-filter" />
  </div>
</template>

<style scoped>
.status-filter { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
.chips { display: flex; gap: var(--space-1); flex: 1 1 auto; min-width: 0; overflow-x: auto; scrollbar-width: thin; padding-bottom: 2px; }
.chip {
  display: inline-flex; flex: none; align-items: center; gap: var(--space-1); height: 30px; padding: 0 var(--space-3); border: 1px solid var(--border);
  border-radius: var(--radius-full); background: var(--surface); color: var(--text-dim); font: inherit; font-size: var(--text-sm); white-space: nowrap; cursor: pointer;
  transition: background var(--fast) var(--ease), color var(--fast) var(--ease), border-color var(--fast) var(--ease);
}
.chip:hover { background: var(--surface-2); color: var(--text); }
.chip:focus-visible { outline: none; box-shadow: var(--ring); }
.chip[aria-pressed='true'] { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.count { color: var(--text-faint); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.chip[aria-pressed='true'] .count { color: inherit; }
.asker { flex: 0 1 220px; min-width: 0; }
@media (max-width: 559.98px) {
  .asker { flex: 1 1 100%; }
}
</style>
