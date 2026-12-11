<script setup lang="ts">
/** Settings most people leave alone, folded away under a title (`Advanced`) and a line saying what is in it (`v-model:open`). */
import { useId } from 'vue';
import { useConfigParts } from './config-parts.ts';

withDefaults(defineProps<{ title?: string; summary?: string; testid?: string }>(), { title: 'Advanced', summary: '', testid: 'config-advanced' });
const open = defineModel<boolean>('open', { default: false });
const { Icon } = useConfigParts();
const id = useId();
</script>

<template>
  <section class="config-advanced" :class="{ open }" :data-testid="testid">
    <button type="button" class="toggle" :aria-expanded="open ? 'true' : 'false'" :aria-controls="id" data-testid="config-advanced-toggle" @click="open = !open">
      <component :is="Icon" :name="open ? 'chevron-down' : 'chevron-right'" :size="16" />
      <span class="words"><span class="title">{{ title }}</span><span v-if="summary !== ''" class="summary">{{ summary }}</span></span>
    </button>
    <div v-if="open" :id="id" class="body"><slot /></div>
  </section>
</template>

<style scoped>
.config-advanced { min-width: 0; border: 1px dashed var(--border-strong); border-radius: var(--radius-lg); container-type: inline-size; }
.config-advanced.open { border-style: solid; border-color: var(--border); background: var(--surface); }
.toggle { display: flex; align-items: flex-start; gap: var(--space-2); width: 100%; padding: var(--space-3) var(--space-4); border: 0; background: none; color: var(--text); text-align: left; cursor: pointer; }
.toggle:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius-lg); }
.toggle > :first-child { flex: none; margin-top: 3px; color: var(--text-dim); }
.words { display: grid; gap: 2px; min-width: 0; }
.title { font-weight: var(--weight-strong); }
.summary { color: var(--text-dim); font-size: var(--text-sm); }
.body { display: grid; }
.body > :deep(*) { padding: var(--space-3) var(--space-4); border-top: 1px solid var(--border); }
</style>
