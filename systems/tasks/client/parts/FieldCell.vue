<script setup lang="ts">
/**
 * One field of a task as a cell of the details grid: a small label above its value. A field the person may change is
 * a button: a click (or Enter) opens its editor in place (`editing`, the `edit` slot), which Escape closes; a fact
 * nobody changes (who made it, when it was done) is plain text. `wide` takes two columns (categories, a long field).
 */
import { useTasks } from '../context.ts';

const props = defineProps<{ label: string; editable?: boolean; editing?: boolean; wide?: boolean; empty?: boolean; testid?: string }>();
const emit = defineEmits<{ open: []; close: [] }>();
defineSlots<{ default?: () => unknown; edit?: () => unknown }>();
const { host } = useTasks();
const { Icon } = host.components;
</script>

<template>
  <div class="cell" :class="{ wide, editing }" :data-testid="testid">
    <span class="label">{{ label }}</span>
    <div v-if="editing" class="editor" @keydown.esc.stop="emit('close')">
      <slot name="edit" />
    </div>
    <button v-else-if="editable" type="button" class="value edit" :class="{ empty }" :aria-label="`${props.label}: change`" @click="emit('open')">
      <span class="text"><slot /></span>
      <component :is="Icon" name="edit" :size="13" class="pen" />
    </button>
    <div v-else class="value" :class="{ empty }"><slot /></div>
  </div>
</template>

<style scoped>
.cell { display: grid; align-content: start; gap: 2px; min-width: 0; padding: var(--space-2) var(--space-2) 6px; border-radius: var(--radius); background: var(--surface-2); }
.cell.wide { grid-column: span 2; }
.cell.editing { background: var(--surface); box-shadow: inset 0 0 0 1px var(--accent); }
.label { color: var(--text-dim); font-size: var(--text-xs); line-height: 1.3; }
.value { display: flex; align-items: center; gap: 4px; min-width: 0; min-height: 1.6rem; font-size: var(--text-sm); color: var(--text); overflow-wrap: anywhere; }
.value.empty { color: var(--text-faint); }
.edit { width: 100%; margin: 0 -4px; padding: 0 4px; border: 0; border-radius: var(--radius-sm); background: none; font: inherit; font-size: var(--text-sm); text-align: start; cursor: pointer; }
.edit:hover, .edit:focus-visible { background: var(--surface-3); }
.edit:focus-visible { outline: none; box-shadow: var(--ring); }
.text { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; flex: 1 1 auto; min-width: 0; }
.pen { flex-shrink: 0; color: var(--text-faint); opacity: 0; transition: opacity 0.12s; }
.edit:hover .pen, .edit:focus-visible .pen { opacity: 1; }
.editor { display: grid; gap: var(--space-1); min-width: 0; padding-top: 2px; }
@media (hover: none) { .pen { opacity: 0.45; } }
</style>
