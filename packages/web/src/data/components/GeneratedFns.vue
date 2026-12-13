<script setup lang="ts">
/**
 * What "Generate fns" made for a stored type: how many, then each fn with whether it is new, changed or as it was,
 * and how to call it; the fns asked for that weren't made say why. They are saved query fns anyone can call (each
 * reads as the person who calls it), found by fn search like any other.
 */
import { computed } from 'vue';
import { UiBadge, UiDialog } from '../../ui/index.ts';
import { MADE_WORDS, madeWords, type FnsMade } from '../logic/ask.ts';

const props = defineProps<{ made: FnsMade; label: string }>();
const open = defineModel<boolean>('open', { required: true });

const tone = { created: 'ok', updated: 'accent', unchanged: 'neutral' } as const;
const summary = computed(() => madeWords(props.made));
</script>

<template>
  <UiDialog v-model:open="open" :title="`Fns for ${label}`" :description="summary" width="640px" data-testid="generated-fns">
    <ul class="list">
      <li v-for="one in made.fns" :key="one.fn" class="fn" data-testid="generated-fn" :data-status="one.status">
        <span class="top">
          <code class="name">{{ one.fn }}</code>
          <UiBadge :tone="tone[one.status]">{{ MADE_WORDS[one.status] }}</UiBadge>
        </span>
        <code class="signature">{{ one.signature }}</code>
      </li>
    </ul>
    <template v-if="made.skipped && made.skipped.length > 0">
      <h3 class="skipped-title">Not made</h3>
      <ul class="list">
        <li v-for="one in made.skipped" :key="one.name" class="fn" data-testid="generated-fn-skipped">
          <code class="name">{{ one.name }}</code>
          <span class="why">{{ one.why }}</span>
        </li>
      </ul>
    </template>
    <p class="hint">Anyone can call these fns; each reads as the person who calls it. Find them by searching fns, or ask the agent to use them.</p>
  </UiDialog>
</template>

<style scoped>
.list { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); list-style: none; overflow: hidden; }
.list > li + li { border-top: 1px solid var(--border); }
.fn { display: grid; gap: var(--space-1); padding: var(--space-2) var(--space-3); min-width: 0; }
.top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-1) var(--space-2); min-width: 0; }
.name { color: var(--text); font-family: var(--mono); font-size: var(--text-sm); overflow-wrap: anywhere; }
.signature { color: var(--text-dim); font-family: var(--mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
.why { color: var(--text-dim); font-size: var(--text-sm); }
.skipped-title { margin: var(--space-4) 0 var(--space-2); font-size: var(--text-sm); font-weight: var(--weight-strong); }
.hint { margin: var(--space-3) 0 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
