<script setup lang="ts">
/**
 * A run's Stop as one small button, for a list row that has no room for the whole bar (the runs browser): it stops the
 * run and everything still going under it at once, spins until the run has stopped, and says why in its tooltip when
 * the hub refused. Shown only while the run is going and its fn lets it be stopped; the hub still checks the person
 * may (their own run, or an admin). Outside the app (no stores) it shows nothing.
 */
import { isSettled, type AllowedOperations, type RunId, type RunStatus } from '@fnloom/core';
import { computed, watch } from 'vue';
import { UiIconButton } from '../../ui/index.ts';
import { useStoresIfAny } from '../../state/stores.ts';

const props = defineProps<{ run: RunId; status: RunStatus; allowed: AllowedOperations | undefined; label: string }>();
const emit = defineEmits<{ stopped: [] }>();

const stores = useStoresIfAny();
const state = computed(() => stores?.runControls.state(props.run));
const busy = computed(() => state.value?.asking === 'cancel' || state.value?.pending === 'cancel');
const shown = computed(() => stores !== undefined && !isSettled(props.status) && props.allowed?.cancel === true);
const title = computed(() => (busy.value ? 'Stopping…' : state.value?.problem || `Stop ${props.label} and what it started`));

watch(() => props.status, (status) => { stores?.runControls.heard(props.run, status); });

async function stop(): Promise<void> {
  if (stores === undefined || busy.value) { return; }
  if (await stores.runControls.act(props.run, 'cancel')) { emit('stopped'); }
}
</script>

<template>
  <UiIconButton
    v-if="shown" size="sm" icon="stop" :label="title" :disabled="busy" :class="{ busy }" :data-busy="busy ? 'true' : undefined"
    data-testid="run-row-stop" :data-controls-run="run" @click="stop"
  />
</template>

<style scoped>
.busy { opacity: 0.6; animation: ui-pulse 1.2s var(--ease-in-out) infinite; }
</style>
