<script setup lang="ts" generic="V extends string">
/**
 * The ways one thing can show (a fn call's result as its system's card, in the data viewer, or as its JSON), side by
 * side as a small switch over the slot that draws the chosen one. Only the views that apply are given; the person's
 * last choice is remembered per `place` (`ui/remembered.ts`) and used wherever it applies, else the first view shows.
 * With one view the switch hides.
 */
import { computed } from 'vue';
import UiSegmented from './UiSegmented.vue';
import { rememberedView } from './remembered.ts';
import type { SegmentOption } from './types.ts';

const props = withDefaults(defineProps<{
  views: readonly SegmentOption<V>[];
  /** Where it shows, so the choice is remembered there. */
  place: string;
  /** What shows, for screen readers ("How the result shows"). */
  label: string;
  /** Icons only, for a tight spot. */
  iconOnly?: boolean;
  /** A heading beside the switch ("Args"), so it shares the heading's line. */
  title?: string;
}>(), { iconOnly: false, title: '' });
defineSlots<{ default: (scope: { view: V }) => unknown; tools?: () => unknown }>();

const remembered = rememberedView(props.place === '' ? '' : `views.${props.place}`);
const chosen = computed<V | undefined>(() => props.views.find((view) => view.value === remembered.value)?.value ?? props.views[0]?.value);
function choose(next: V): void { remembered.value = next; }
</script>

<template>
  <div class="ui-views" :data-view="chosen" data-testid="views">
    <div v-if="views.length > 1 || $slots['tools'] || title !== ''" class="switch">
      <span v-if="title !== ''" class="title">{{ title }}</span>
      <UiSegmented v-if="views.length > 1 && chosen !== undefined" :model-value="chosen" :options="views" :label="label" :icon-only="iconOnly" data-testid="views-switch" @update:model-value="choose" />
      <slot name="tools" />
    </div>
    <slot v-if="chosen !== undefined" :view="chosen" />
  </div>
</template>

<style scoped>
.ui-views { display: grid; gap: var(--space-2); min-width: 0; }
.title { margin-right: auto; color: var(--text-dim); font-size: var(--text-xs); font-weight: var(--weight-strong); }
.switch { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); min-width: 0; }
</style>
