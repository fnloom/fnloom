<script setup lang="ts">
/**
 * One part of a config page: a title, one line saying what it is for, and its fields as rows (`ConfigField`,
 * `ConfigToggle`, … in the default slot). `status` sits beside the title (a connection's chip); `actions` under it.
 */
import { useConfigParts } from './config-parts.ts';

withDefaults(defineProps<{ title: string; about?: string; icon?: string; testid?: string }>(), { about: '', icon: '', testid: 'config-section' });
const { Icon } = useConfigParts();
</script>

<template>
  <section class="config-section" :data-testid="testid">
    <header class="head">
      <span v-if="icon !== ''" class="mark" aria-hidden="true"><component :is="Icon" :name="icon" :size="16" /></span>
      <div class="words">
        <div class="top">
          <h3 class="title">{{ title }}</h3>
          <slot name="status" />
        </div>
        <p v-if="about !== ''" class="about">{{ about }}</p>
      </div>
      <div v-if="$slots['actions']" class="actions"><slot name="actions" /></div>
    </header>
    <div class="rows"><slot /></div>
  </section>
</template>

<style scoped>
.config-section { min-width: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow-sm); container-type: inline-size; }
.head { display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--space-3); padding: var(--space-4) var(--space-4) var(--space-3); }
.mark { display: grid; place-items: center; flex: none; width: 32px; height: 32px; border-radius: var(--radius); background: var(--accent-soft); color: var(--accent); }
.words { flex: 1 1 14rem; min-width: 0; }
.top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.about { margin: 2px 0 0; color: var(--text-dim); font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.rows { display: grid; }
.rows > :deep(*) { padding: var(--space-3) var(--space-4); }
.rows > :deep(* + *) { border-top: 1px solid var(--border); }
.rows:empty { display: none; }
</style>
