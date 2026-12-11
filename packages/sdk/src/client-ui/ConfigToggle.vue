<script setup lang="ts">
/** An on/off setting as a config row (`v-model`): its label and what turning it on does. */
import { useConfigParts } from './config-parts.ts';

withDefaults(defineProps<{ label: string; help?: string; disabled?: boolean; testid?: string }>(), { help: '', disabled: false, testid: 'config-toggle' });
const on = defineModel<boolean>({ required: true });
const { Switch } = useConfigParts();
</script>

<template>
  <div class="config-toggle" :data-testid="testid">
    <component :is="Switch" v-model="on" :label="label" :description="help" :disabled="disabled" />
  </div>
</template>
