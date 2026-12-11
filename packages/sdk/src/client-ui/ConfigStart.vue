<script setup lang="ts">
/** First-run guidance at the top of a config page: "Start here: …", a line or two, numbered steps, and an action. */
import { useConfigParts } from './config-parts.ts';

withDefaults(defineProps<{ title: string; body?: string; steps?: readonly string[]; icon?: string; testid?: string }>(), { body: '', steps: () => [], icon: 'sparkles', testid: 'config-start' });
const { Icon } = useConfigParts();
</script>

<template>
  <section class="config-start" :data-testid="testid">
    <span class="mark" aria-hidden="true"><component :is="Icon" :name="icon" :size="20" /></span>
    <div class="words">
      <h3 class="title">{{ title }}</h3>
      <p v-if="body !== ''" class="body">{{ body }}</p>
      <ol v-if="steps.length > 0" class="steps"><li v-for="step in steps" :key="step">{{ step }}</li></ol>
      <div v-if="$slots['default']" class="actions"><slot /></div>
    </div>
  </section>
</template>

<style scoped>
.config-start { display: flex; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--accent); border-radius: var(--radius-lg); background: var(--accent-soft); }
.mark { display: grid; place-items: center; flex: none; width: 36px; height: 36px; border-radius: var(--radius-full); background: var(--accent); color: var(--on-accent); }
.words { display: grid; gap: var(--space-2); min-width: 0; }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.body { margin: 0; color: var(--text); }
.steps { display: grid; gap: var(--space-1); margin: 0; padding-left: var(--space-5); color: var(--text); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
