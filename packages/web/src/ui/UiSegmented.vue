<script setup lang="ts" generic="T extends string">
/**
 * A small set of mutually exclusive choices shown side by side (a radio group). `v-model` is the chosen option's
 * value; arrow keys move between options. An option's `count` shows as a small number on its top-right corner (and in
 * its name for screen readers), hidden when 0.
 */
import UiIcon from './UiIcon.vue';
import { roveFocus } from './keys.ts';
import type { SegmentOption } from './types.ts';

const props = withDefaults(defineProps<{
  options: readonly SegmentOption<T>[];
  label: string;
  /** Show only the options' icons (each keeps its words as its name and tooltip), for a crowded toolbar. */
  iconOnly?: boolean;
}>(), { iconOnly: false });
const model = defineModel<T>({ required: true });

/** The words a screen reader says: the label alone for an icon-only option, with its count when it has one. */
function nameOf(option: SegmentOption<T>): string | undefined {
  const count = option.count ?? 0;
  if (count > 0) { return `${option.label} (${String(count)})`; }
  return props.iconOnly && option.icon ? option.label : undefined;
}
/** A count as the corner shows it: 99+ past 99. */
const countText = (count: number): string => (count > 99 ? '99+' : String(count));

function choose(at: number): void {
  const option = props.options[at];
  if (option) { model.value = option.value; }
}
</script>

<template>
  <div class="ui-segmented" role="radiogroup" data-roving :aria-label="label">
    <button
      v-for="(option, index) in options" :key="option.value" type="button" role="radio" class="option"
      :aria-checked="model === option.value ? 'true' : 'false'" :tabindex="model === option.value ? 0 : -1"
      :aria-label="nameOf(option)" :data-count="(option.count ?? 0) > 0 ? option.count : undefined" :title="iconOnly && option.icon ? option.label : undefined"
      @click="model = option.value" @keydown="roveFocus($event, index, '[role=radio]', 'both', choose)"
    >
      <UiIcon v-if="option.icon" :name="option.icon" :size="16" />
      <span v-if="!iconOnly || !option.icon">{{ option.label }}</span>
      <span v-if="(option.count ?? 0) > 0" class="count" aria-hidden="true">{{ countText(option.count ?? 0) }}</span>
    </button>
  </div>
</template>

<style scoped>
/* as wide as its options (never stretched by a grid around it); given a width, the options share it evenly */
.ui-segmented { display: inline-flex; flex-wrap: wrap; gap: 2px; width: fit-content; max-width: 100%; padding: 3px; border-radius: var(--radius); background: var(--surface-2); border: 1px solid var(--border); }
.option {
  position: relative; display: inline-flex; flex: 1 1 auto; align-items: center; justify-content: center; gap: var(--space-2); height: calc(var(--control) - 8px); padding: 0 var(--space-3);
  border: 0; border-radius: calc(var(--radius) - 3px); background: transparent; color: var(--text-dim); font-size: var(--text-sm); font-weight: var(--weight-medium);
  transition: background-color var(--fast) var(--ease), color var(--fast) var(--ease), box-shadow var(--fast) var(--ease);
}
.option:hover { color: var(--text); }
.option[aria-checked='true'] { background: var(--surface); color: var(--text); box-shadow: var(--shadow-sm); }
.option:focus-visible { outline: none; box-shadow: var(--ring); }
.count {
  position: absolute; top: -7px; right: -6px; z-index: 1; min-width: 18px; height: 18px; padding: 0 5px; border-radius: var(--radius-full);
  background: var(--accent); color: var(--on-accent); box-shadow: 0 0 0 2px var(--surface); font-size: 11px; font-weight: var(--weight-strong); line-height: 18px; text-align: center;
  pointer-events: none;
}
</style>
