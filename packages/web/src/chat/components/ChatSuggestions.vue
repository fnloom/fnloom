<script setup lang="ts">
/**
 * Chat suggestions under the last answer: the short next messages the hub offered after an agent's turn, as buttons.
 * Picking one sends it as the person's message (and they go away). They wrap onto more lines on a phone; each is a
 * button in the tab order, and the group is labelled for screen readers.
 */
import { UiIcon } from '../../ui/index.ts';

defineProps<{ texts: readonly string[]; disabled?: boolean }>();
const emit = defineEmits<{ pick: [text: string] }>();
</script>

<template>
  <div v-if="texts.length > 0" class="suggestions" role="group" aria-label="Suggested replies" data-testid="chat-suggestions">
    <span class="label" aria-hidden="true"><UiIcon name="sparkles" :size="12" /> Suggested</span>
    <ul class="items">
      <li v-for="text in texts" :key="text">
        <button type="button" class="item" :disabled="disabled" data-testid="chat-suggestion" @click="emit('pick', text)">{{ text }}</button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.suggestions { display: grid; gap: var(--space-1); min-width: 0; padding: var(--space-1) 0 var(--space-2); animation: ui-rise-in var(--medium) var(--ease); }
.label { display: inline-flex; align-items: center; gap: 4px; color: var(--text-faint); font-size: var(--text-xs); }
.items { display: flex; flex-wrap: wrap; gap: var(--space-2); min-width: 0; margin: 0; padding: 0; list-style: none; }
.items li { min-width: 0; max-width: 100%; }
.item {
  max-width: 100%; min-height: 36px; padding: var(--space-1) var(--space-3); border: 1px solid var(--border-strong); border-radius: var(--radius-lg);
  background: var(--surface); color: var(--text); font: inherit; font-size: var(--text-sm); line-height: 1.35; text-align: left; overflow-wrap: anywhere; cursor: pointer;
  transition: background-color var(--fast) var(--ease), border-color var(--fast) var(--ease);
}
.item:hover:not(:disabled) { border-color: var(--accent); background: var(--accent-soft); }
.item:focus-visible { outline: none; box-shadow: var(--ring); }
.item:disabled { opacity: 0.6; cursor: default; }
@media (pointer: coarse) { .item { min-height: 44px; } }
</style>
