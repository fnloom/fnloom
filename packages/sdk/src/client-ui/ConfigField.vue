<script setup lang="ts">
/**
 * One field of a config page as a row: its label and help on the left, its control on the right (above one another on
 * a phone, or with `stack` for a wide control such as a list), and its problem under the control. On a first run the
 * problem waits until the field is edited (an input or change inside it) or Save is pressed (`useShownProblem`).
 */
import { useId } from 'vue';
import { useConfigParts, useShownProblem } from './config-parts.ts';

const props = withDefaults(defineProps<{ label: string; help?: string; problem?: string; required?: boolean; stack?: boolean; testid?: string }>(), {
  help: '', problem: '', required: false, stack: false, testid: 'config-field',
});
const { Icon } = useConfigParts();
const id = useId();
const { shown, touch } = useShownProblem(() => props.problem);
</script>

<template>
  <div class="config-field" :class="{ stack, invalid: shown !== '' }" :data-testid="testid" role="group" :aria-labelledby="`${id}-label`" @input.capture="touch" @change.capture="touch">
    <div class="words">
      <span :id="`${id}-label`" class="label">{{ label }}<span v-if="required" class="required" aria-hidden="true"> *</span></span>
      <p v-if="help !== ''" class="help">{{ help }}</p>
    </div>
    <div class="control">
      <slot />
      <p v-if="shown !== ''" class="problem" role="alert" data-testid="config-problem"><component :is="Icon" name="warning" :size="14" />{{ shown }}</p>
    </div>
  </div>
</template>

<style scoped>
.config-field { display: grid; gap: var(--space-2); min-width: 0; }
.words, .control { display: grid; gap: var(--space-1); align-content: start; min-width: 0; }
.label { font-weight: var(--weight-medium); }
.required { color: var(--danger); }
.help { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.problem { display: flex; align-items: flex-start; gap: var(--space-1); margin: 0; color: var(--danger); font-size: var(--text-sm); }
.problem > :first-child { flex: none; margin-top: 2px; }
@container (min-width: 600px) {
  .config-field:not(.stack) { grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: var(--space-5); align-items: start; }
}
</style>
