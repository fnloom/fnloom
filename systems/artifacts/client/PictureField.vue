<script setup lang="ts">
/** The app's input for a value of the type `artifacts/Picture`, in any form: the slot editor's picture input. */
import type { InputViewOf } from '@fnloom/sdk';
import type { artifacts } from '../shared/index.ts';
import PictureInput from './PictureInput.vue';

defineProps<InputViewOf<typeof artifacts, 'Picture'>>();
const emit = defineEmits<{ 'update:modelValue': [value: string | undefined] }>();
</script>

<template>
  <PictureInput :model-value="modelValue" :problems="problems" :readonly="readonly" @update:model-value="emit('update:modelValue', $event)" />
</template>
