<script setup lang="ts">
/** A connection's state as a chip: connected, needs sign-in, error, checking (pulsing), not checked or off. */
import { computed } from 'vue';
import { STATUS_WORDS, type ConfigStatusKind } from './config-kit.ts';
import { useConfigParts } from './config-parts.ts';

const props = withDefaults(defineProps<{ status: ConfigStatusKind; label?: string }>(), { label: '' });
const { Badge } = useConfigParts();
const look = computed(() => STATUS_WORDS[props.status]);
</script>

<template>
  <component :is="Badge" :tone="look.tone" dot :live="status === 'checking'" :data-status="status" data-testid="config-status">{{ label === '' ? look.word : label }}</component>
</template>
