<script setup lang="ts">
/**
 * The request cost warning above the message box (`chat/state/request-cost.ts`): a quiet pill, "This request may be
 * above the $X threshold". Hovering it shows the estimate's details as a tooltip; tapping it opens them under the
 * words (the model, the input, cached and output tokens, and why the cache counted). Its × hides it for this draft.
 * Someone shown no cost figures gets the words without any, and nothing to open.
 */
import { ref, useId } from 'vue';
import { UiIcon, UiIconButton } from '../../ui/index.ts';
import type { CostWarningView } from '../state/request-cost.ts';

const props = defineProps<{ warning: CostWarningView }>();
const emit = defineEmits<{ dismiss: [] }>();

const id = useId();
const open = ref(false);
</script>

<template>
  <div class="cost-warning" role="status" data-testid="cost-warning">
    <div class="pill">
      <UiIcon name="warning" :size="14" class="mark" />
      <button
        v-if="props.warning.details.length > 0" type="button" class="words" :title="props.warning.details.join('\n')" :aria-expanded="open" :aria-controls="`${id}-details`"
        data-testid="cost-warning-text" @click="open = !open"
      >
        {{ props.warning.text }}
      </button>
      <span v-else class="words" data-testid="cost-warning-text">{{ props.warning.text }}</span>
      <UiIconButton size="sm" icon="x" label="Hide this warning for this message" data-testid="cost-warning-dismiss" @click="emit('dismiss')" />
    </div>
    <ul v-if="open && props.warning.details.length > 0" :id="`${id}-details`" class="details" data-testid="cost-warning-details">
      <li v-for="line in props.warning.details" :key="line">{{ line }}</li>
    </ul>
  </div>
</template>

<style scoped>
.cost-warning { display: grid; justify-items: start; gap: var(--space-1); min-width: 0; max-height: var(--room, none); overflow-y: auto; }
.pill {
  display: flex; align-items: center; gap: var(--space-1); max-width: 100%; min-width: 0; padding: 2px 2px 2px var(--space-2);
  border: 1px solid var(--border); border-left: 3px solid var(--warn); border-radius: var(--radius); background: var(--surface-2); box-shadow: var(--shadow-sm);
  color: var(--text-dim); font-size: var(--text-sm); animation: ui-rise-in var(--fast) var(--ease);
}
.mark { flex: none; color: var(--warn); }
.words { min-width: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: start; overflow-wrap: anywhere; }
button.words { cursor: pointer; text-decoration: underline dotted; text-underline-offset: 3px; }
button.words:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-sm); }
.details {
  display: grid; gap: 2px; max-width: 100%; margin: 0; padding: var(--space-2) var(--space-3); list-style: none; border: 1px solid var(--border); border-radius: var(--radius);
  background: var(--surface); box-shadow: var(--shadow-sm); color: var(--text-dim); font-size: var(--text-xs); font-variant-numeric: tabular-nums;
}
</style>
