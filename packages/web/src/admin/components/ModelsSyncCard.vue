<script setup lang="ts">
/**
 * The daily model list on Admin › Models: when the hub's model list (prices, limits, new and deprecated models) was
 * last updated from fnloom.com, a warning when it couldn't be reached, Sync now (always there; the primary action once
 * the list is over a day old or the last try failed), and the switch for the daily update. Turned off by
 * `FNLOOM_MODELS_SYNC=off`, the switch says so and can't turn it on.
 */
import type { ModelsSyncView } from '@fnloom/core';
import { computed } from 'vue';
import { UiBanner, UiButton, UiSwitch } from '../../ui/index.ts';
import { modelsSyncWords } from '../logic/models-sync.ts';

const props = defineProps<{ view: ModelsSyncView; now: number; busy?: boolean; saving?: boolean }>();
const emit = defineEmits<{ sync: []; enabled: [enabled: boolean] }>();

const words = computed(() => modelsSyncWords(props.view, props.now));
</script>

<template>
  <section class="models-sync" data-testid="models-sync">
    <div class="line">
      <p class="updated" data-testid="models-sync-updated">{{ words.updated }}</p>
      <UiButton
        size="sm" icon="refresh" :variant="words.urge ? 'primary' : 'secondary'" :loading="busy || view.syncing" data-testid="models-sync-now"
        @click="emit('sync')"
      >
        Sync now
      </UiButton>
    </div>
    <UiBanner v-if="words.warning" tone="warn" data-testid="models-sync-warning">{{ words.warning }}</UiBanner>
    <UiSwitch
      :model-value="view.enabled" :disabled="saving || view.envOff" label="Update the model list daily"
      :description="`New models, prices and limits from fnloom.com, and models their providers stopped listing marked deprecated. ${words.schedule}`"
      data-testid="models-sync-switch" @update:model-value="emit('enabled', $event)"
    />
  </section>
</template>

<style scoped>
.models-sync { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); }
.updated { margin: 0; min-width: 0; }
</style>
