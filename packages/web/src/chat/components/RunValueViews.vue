<script setup lang="ts">
/**
 * A fn call's args or result, every way that applies, with a small switch between them (the person's last choice
 * remembered per `place`):
 *
 * - the result's Card: its fn's own in-chat component when its system has one (`client({ fns })`), else its system's
 *   result component (`client({ results })`), else rows in the result view (with the visuals that fit them), else a
 *   read file's text as code; none of them, and there is no Card;
 * - the args' Form: the fn's args drawn by their gin type, so systems' components draw their named types;
 * - Viewer: the data viewer (`UiDataView`), with the args' field labels from the fn's type;
 * - Source: the JSON, highlighted.
 */
import type { GinTypeDef, Json } from '@fnloom/core';
import { computed } from 'vue';
import GinValueView from '../../gin/GinValueView.vue';
import { ginFields } from '../../gin/data-fields.ts';
import TableResult from '../../components/tables/TableResult.vue';
import { showsRows } from '../../components/tables/tables.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import { UiCodeBlock, UiDataView, UiViews, type SegmentOption } from '../../ui/index.ts';
import { fileCodeOf } from '../logic/file-code.ts';
import { fnLabel } from '../logic/labels.ts';
import { runResult, type RunView } from '../logic/runs.ts';
import RendererHost from './RendererHost.vue';

/** One way to show it. */
type View = 'card' | 'form' | 'viewer' | 'source';

const props = withDefaults(defineProps<{
  run: RunView;
  part: 'args' | 'result';
  /** Where it shows (the run's details, the run page), so the choice is remembered there. */
  place: string;
  /** The fn's args type, when the browser knows it. */
  argsType?: GinTypeDef | undefined;
}>(), { argsType: undefined });
const emit = defineEmits<{ inspect: [] }>();

const stores = useStoresIfAny();
const label = computed(() => fnLabel(props.run.fn));
const value = computed<Json | undefined>(() => (props.part === 'args' ? props.run.args : runResult(props.run)));
/** The session state its fn's renderer reads, when it ran in the open chat. */
const state = computed(() => {
  const session = stores?.chat.current.value;
  return session === undefined ? {} : stores?.chat.thread(session).stateOf(props.run.id) ?? {};
});
/** The system's own component for the call: its fn renderer, else its result renderer (once done). */
const custom = computed(() => {
  if (props.part !== 'result' || stores === undefined) { return undefined; }
  return stores.chat.renderers.fnView(props.run, state.value) ?? stores.chat.renderers.resultView(props.run, label.value);
});
const rows = computed(() => props.part === 'result' && custom.value === undefined && props.run.status === 'done' && showsRows(value.value));
const fileCode = computed(() => (props.part === 'result' && custom.value === undefined && !rows.value && props.run.status === 'done' ? fileCodeOf(props.run.args, value.value) : undefined));
const fields = computed(() => (props.part === 'args' ? ginFields(props.argsType) : undefined));

const views = computed<SegmentOption<View>[]>(() => [
  ...(custom.value !== undefined || rows.value || fileCode.value !== undefined ? [{ value: 'card' as const, label: 'Card', icon: 'layers' as const }] : []),
  ...(props.part === 'args' && props.argsType !== undefined && value.value !== undefined ? [{ value: 'form' as const, label: 'Form', icon: 'list' as const }] : []),
  ...(value.value === undefined ? [] : [{ value: 'viewer' as const, label: 'Viewer', icon: 'braces' as const }, { value: 'source' as const, label: 'Source', icon: 'code' as const }]),
]);
const what = computed(() => (props.part === 'args' ? 'Args' : 'Result'));
</script>

<template>
  <UiViews :views="views" :place="`${place}.${part}`" :label="`How the ${part === 'args' ? 'args show' : 'result shows'}`" :data-testid="`run-${part}-views`">
    <template #default="{ view }">
      <template v-if="view === 'card'">
        <RendererHost v-if="custom" :view="custom" :label="label" @inspect="emit('inspect')" />
        <TableResult v-else-if="rows" :value="value ?? null" :fn="run.fn" :args="run.args" :title="label" :view-key="`${place}-${run.id}`" />
        <UiCodeBlock v-else-if="fileCode" :code="fileCode.code" :language="fileCode.language" :filename="fileCode.path" :max-height="480" />
      </template>
      <div v-else-if="view === 'form' && argsType" data-testid="run-args-typed"><GinValueView :type="argsType" :model-value="value" readonly label="Args" /></div>
      <UiDataView v-else :value="value" :fields="fields" :label="what" :mode="view === 'source' ? 'source' : 'viewer'" :toggle="false" />
    </template>
  </UiViews>
  <p v-if="views.length === 0" class="dim">{{ part === 'args' ? 'No args.' : 'No result yet.' }}</p>
</template>

<style scoped>
.dim { margin: 0; color: var(--text-faint); font-size: var(--text-sm); }
</style>
