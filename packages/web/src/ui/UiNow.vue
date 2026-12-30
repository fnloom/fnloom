<script setup lang="ts">
/**
 * The time now for what is inside it alone (its slot's `now`): only this part redraws as the clock ticks, not the
 * page around it. A running row's elapsed time counts up each second this way while the rest of a long list stands
 * still. Uses the page's shared clock of `every` ms (`useNow`), and moves to another as `every` changes.
 */
import { computed, onBeforeUnmount, onMounted, watch } from 'vue';
import { clockNow, joinClock, leaveClock } from './now.ts';

const props = withDefaults(defineProps<{ every?: number }>(), { every: 30_000 });
defineSlots<{ default: (scope: { now: number }) => unknown }>();

const clock = computed(() => clockNow(props.every));
let joined: number | undefined;
const join = (every: number): void => {
  if (joined === every) { return; }
  if (joined !== undefined) { leaveClock(joined); }
  joined = every;
  joinClock(every);
};
onMounted(() => { join(props.every); });
watch(() => props.every, (every) => { if (joined !== undefined) { join(every); } });
onBeforeUnmount(() => {
  if (joined !== undefined) { leaveClock(joined); }
  joined = undefined;
});
</script>

<template>
  <slot :now="clock.value" />
</template>
