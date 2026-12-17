<script setup lang="ts">
/**
 * An instance's hub-wide On switch (Admin › Systems: an instance's page, and a single-instance system's overview).
 * Off is for everyone, not one chat: its fns can't be used, its process is stopped (or it is asked to stop) and its
 * connection is refused, across restarts, until an admin turns it on; the card then says who turned it off and when,
 * in the warning tone. What the switch does depends on where it runs (`switchHelp`). A chat's own choice of machines
 * is separate (its settings).
 */
import type { ActorId, InstanceView } from '@fnloom/core';
import { computed } from 'vue';
import { UiBadge, UiCard, UiSwitch } from '../../ui/index.ts';
import { offText, switchHelp } from '../logic/instances.ts';

const props = withDefaults(defineProps<{
  instance: Pick<InstanceView, 'system' | 'instance' | 'off' | 'installed' | 'host'>;
  now: number;
  nameOf: (actor: ActorId) => string;
  busy?: boolean;
}>(), { busy: false });
const emit = defineEmits<{ switch: [on: boolean] }>();
const off = computed(() => props.instance.off !== undefined);
</script>

<template>
  <UiCard :class="{ off }" title="On for the hub" :subtitle="off ? offText(instance, now, nameOf) : 'For every chat and every person'" data-testid="instance-on">
    <template v-if="off" #actions><UiBadge tone="warn" dot data-testid="instance-off-badge">Off (by an admin)</UiBadge></template>
    <UiSwitch
      :model-value="!off" :label="off ? 'Off' : 'On'" :description="switchHelp(instance)" :disabled="busy"
      data-testid="instance-on-switch" @update:model-value="emit('switch', $event)"
    />
  </UiCard>
</template>

<style scoped>
.off { border-color: var(--warn); }
</style>
