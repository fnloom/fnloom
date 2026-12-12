<script setup lang="ts">
/**
 * Records of one stored type as a config row (`type`, `tasks/Task`): the records the admin may see, searched by their
 * words as they type, each picked one a chip with its title; the config keeps their ids (`rec_…`). `max` 1 picks one
 * record (`v-model` is still a list: one id, or none). Drawn with the app's record picker (`SharedComponents.RecordPicker`).
 */
import { computed } from 'vue';
import ConfigField from './ConfigField.vue';
import { useConfigParts } from './config-parts.ts';

const props = withDefaults(defineProps<{
  label: string; type: string; help?: string; problem?: string; required?: boolean; max?: number | undefined; placeholder?: string; testid?: string;
}>(), { help: '', problem: '', required: false, max: undefined, placeholder: '', testid: 'config-records' });
const model = defineModel<readonly string[]>({ required: true });
const { RecordPicker } = useConfigParts();

const words = computed(() => (props.placeholder !== '' ? props.placeholder : props.max === 1 ? 'Search for one' : 'Search'));
</script>

<template>
  <ConfigField :label="label" :help="help" :problem="problem" :required="required" :testid="testid">
    <component
      :is="RecordPicker" v-model="model" :type="type" :label="label" hide-label :placeholder="words" :testid="`${testid}-picker`"
      v-bind="max === undefined ? {} : { max }"
    />
  </ConfigField>
</template>
