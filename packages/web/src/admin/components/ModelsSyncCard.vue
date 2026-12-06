<script setup lang="ts">
/**
 * The daily model list on Admin › Models: how old the hub's model list (prices, limits, new and deprecated models) is
 * by its own date, a warning when fnloom.com couldn't be reached, Sync now (the primary action once the list is out
 * of date or the last try failed), and the switch for the daily update. Turned off by `FNLOOM_MODELS_SYNC=off`, Sync
 * now is disabled with the reason beside it, and the switch says so and can't turn it on.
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
        size="sm" icon="refresh" :variant="words.urge ? 'primary' : 'secondary'" :loading="busy || view.syncing" :disabled="view.envOff"
        :title="words.blocked" data-testid="models-sync-now"
        @click="emit('sync')"
      >
        Sync now
      </UiButton>
    </div>
    <p v-if="words.blocked" class="blocked" data-testid="models-sync-blocked">{{ words.blocked }}</p>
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
.blocked { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
