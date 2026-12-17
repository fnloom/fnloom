<script setup lang="ts">
/**
 * What a call waiting for approval runs with, every way that applies, with a small switch between them (the
 * person's last choice remembered for approval cards): Fields (each field's name and value, long values clamped), Form
 * (the args drawn by the fn's gin type, so systems' components draw their named types), Viewer (the data viewer, with
 * the type's field labels) and Source (the JSON).
 */
import type { GinTypeDef, Json } from '@fnloom/core';
import { computed } from 'vue';
import ArgList from '../../chat/components/ArgList.vue';
import GinValueView from '../../gin/GinValueView.vue';
import { ginFields } from '../../gin/data-fields.ts';
import { UiDataView, UiViews, type SegmentOption } from '../../ui/index.ts';

type View = 'fields' | 'form' | 'viewer' | 'source';

const props = withDefaults(defineProps<{ args: Json | undefined; type?: GinTypeDef | undefined; max?: number }>(), { type: undefined, max: 4000 });

const views = computed<SegmentOption<View>[]>(() => [
  { value: 'fields', label: 'Fields', icon: 'list' },
  ...(props.type === undefined ? [] : [{ value: 'form' as const, label: 'Form', icon: 'edit' as const }]),
  { value: 'viewer', label: 'Viewer', icon: 'braces' },
  { value: 'source', label: 'Source', icon: 'code' },
]);
const fields = computed(() => ginFields(props.type));
</script>

<template>
  <UiViews :views="views" place="approval.args" label="How the args show" icon-only class="approval-args">
    <template #default="{ view }">
      <ArgList v-if="view === 'fields'" :args="args" :max="max" />
      <GinValueView v-else-if="view === 'form' && type" :type="type" :model-value="args" readonly label="Args" />
      <UiDataView v-else :value="args" :fields="fields" label="Args" :mode="view === 'source' ? 'source' : 'viewer'" :toggle="false" :max-height="360" />
    </template>
  </UiViews>
</template>

<style scoped>
/* the switch sits at the top right, small, so the args stay the first thing read */
.approval-args :deep(.switch) { justify-content: flex-end; }
</style>
