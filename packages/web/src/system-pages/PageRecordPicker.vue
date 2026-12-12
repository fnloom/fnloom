<script setup lang="ts">
/**
 * The record picker every system page draws with (`SharedComponents.RecordPicker`, a config page's `ConfigRecords`):
 * the app's picker over one stored type's records (`type`), searched by the hub as the person (`pick` with source
 * `record`), so it offers only records they may see; the values stay record ids. Without the app's stores (a test of
 * a part alone) it offers nothing, and each chip shows its id.
 */
import type { RecordPickerProps } from '@fnloom/sdk';
import HubPicker from '../components/pickers/HubPicker.vue';

withDefaults(defineProps<Omit<RecordPickerProps, 'modelValue'>>(), {
  placeholder: 'Search', hint: '', error: '', hideLabel: false, disabled: false, testid: '',
});
const model = defineModel<readonly string[]>({ required: true });
</script>

<template>
  <HubPicker
    v-model="model" source="record" :type="type" :label="label" :hide-label="hideLabel" :placeholder="placeholder" :hint="hint" :error="error" :max="max"
    :disabled="disabled" :testid="testid"
  />
</template>
