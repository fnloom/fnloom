<script setup lang="ts">
/**
 * An icon for the tasks config: a button showing the icon (the built-in one, `fallback`, until one is picked) that
 * opens a grid of the icons on offer (`TASK_ICONS`), with Default to go back (`v-model` is the name, or undefined).
 */
import { useConfigParts } from '@fnloom/sdk/client-ui/state';
import { ref } from 'vue';
import { TASK_ICONS } from './icons.ts';

defineProps<{ label: string; fallback: string; testid?: string }>();
const icon = defineModel<string | undefined>({ required: true });
const { Icon, Popover } = useConfigParts();
const open = ref(false);
const anchor = ref<HTMLElement | null>(null);
const pick = (name: string | undefined) => { icon.value = name; open.value = false; };
</script>

<template>
  <span class="icon-field" :data-testid="testid">
    <button ref="anchor" type="button" class="current" :class="{ custom: icon !== undefined }" :aria-label="`${label} icon: ${icon ?? `${fallback} (default)`}`" :aria-expanded="open" @click="open = !open">
      <component :is="Icon" :name="icon ?? fallback" :size="16" />
    </button>
    <component :is="Popover" v-model:open="open" :anchor="anchor" :label="`${label} icon`" role="listbox">
      <div class="grid" role="presentation">
        <button type="button" class="opt default" :aria-pressed="icon === undefined" @click="pick(undefined)"><component :is="Icon" :name="fallback" :size="16" /><span>Default</span></button>
        <button v-for="name in TASK_ICONS" :key="name" type="button" class="opt" :aria-pressed="icon === name" :aria-label="name" :title="name" @click="pick(name)"><component :is="Icon" :name="name" :size="16" /></button>
      </div>
    </component>
  </span>
</template>

<style scoped>
.icon-field { display: inline-flex; }
.current { display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); color: var(--text-dim); cursor: pointer; }
.current.custom { color: var(--text); border-color: var(--border-strong); }
.current:focus-visible { outline: none; box-shadow: var(--ring); }
.grid { display: grid; grid-template-columns: repeat(8, 32px); gap: 2px; padding: var(--space-1); max-width: min(92vw, 20rem); }
.opt { display: inline-grid; place-items: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: var(--radius-sm); background: none; color: var(--text); cursor: pointer; }
.opt:hover { background: var(--surface-2); }
.opt[aria-pressed='true'] { background: var(--accent-soft); color: var(--accent); }
.opt.default { grid-column: span 3; display: inline-flex; gap: 6px; width: auto; padding: 0 6px; justify-content: start; font-size: var(--text-xs); }
@media (max-width: 400px) { .grid { grid-template-columns: repeat(7, 32px); } }
</style>
