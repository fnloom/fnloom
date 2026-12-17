<script setup lang="ts">
/**
 * The app's data viewer on a system page (`components.DataView`): a value or JSON text as the app shows data everywhere
 * (`UiDataView`), its fields read by the labels and docs of `type` (a gin type definition) when the page gives one.
 */
import type { DataViewProps } from '@fnloom/sdk';
import { computed } from 'vue';
import { ginFields } from '../gin/data-fields.ts';
import { UiDataView } from '../ui/index.ts';

const props = withDefaults(defineProps<DataViewProps>(), { text: undefined, label: 'Data', place: '', compact: false, maxHeight: 480 });
const fields = computed(() => ginFields(props.type));
</script>

<template>
  <UiDataView :value="value" :text="text" :fields="fields" :label="label" :place="place === '' ? '' : `page.${place}`" :compact="compact" :max-height="maxHeight" />
</template>
