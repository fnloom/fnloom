<script setup lang="ts">
/**
 * The model a plan's run uses (`model` of `hub/ctx_plan`, `hub/ctx_plan_expand`, `hub/ctx_plan_research`): blank for
 * the default (`fallback` says which), else a model picked with the app's model picker over the person's chat models
 * (deprecated ones hidden unless shown; one zero data retention rules out shown disabled with why). The model is kept
 * by its name as the hub lists it.
 */
import { computed, onMounted, ref } from 'vue';
import ModelPicker from '../../../chat/components/ModelPicker.vue';
import type { ModelPick } from '../../../chat/logic/session.ts';
import { useStores } from '../../../state/stores.ts';
import { UiButton } from '../../../ui/index.ts';

const props = withDefaults(defineProps<{ fallback: string; label?: string; testid?: string }>(), { label: 'Model', testid: 'plan-model' });
const model = defineModel<string>({ required: true });

const { chat } = useStores();
/** The person's chat models (with zero data retention's blocks), as the chat's own picker has them. */
const models = computed(() => chat.capabilities.value.value?.models ?? []);
const picking = ref(false);
const name = computed(() => models.value.find((one) => one.id === model.value || `${one.provider}/${one.id}` === model.value)?.name ?? model.value);
onMounted(() => { if (chat.capabilities.value.value === undefined) void chat.prepareRenderers(); });

function pick(choice: ModelPick): void {
  model.value = choice === 'default' ? '' : choice.slice('model:'.length);
  picking.value = false;
}
</script>

<template>
  <fieldset class="model" :data-testid="props.testid">
    <legend>{{ label }}</legend>
    <div class="line">
      <span v-if="model === ''" class="dim" :data-testid="`${props.testid}-default`">{{ fallback }}</span>
      <code v-else :data-testid="`${props.testid}-name`">{{ name }}</code>
      <UiButton size="sm" variant="ghost" :data-testid="`${props.testid}-pick`" @click="picking = !picking">{{ picking ? 'Close' : 'Change' }}</UiButton>
      <UiButton v-if="model !== '' && !picking" size="sm" variant="ghost" :data-testid="`${props.testid}-clear`" @click="model = ''">Use the default</UiButton>
    </div>
    <ModelPicker v-if="picking" :models="models" :current="model === '' ? 'default' : `model:${model}`" :own-choice="false" :limit="100" list-height="min(300px, 40vh)" @pick="pick" />
  </fieldset>
</template>

<style scoped>
.model { display: grid; gap: var(--space-2); min-width: 0; margin: 0; padding: 0; border: 0; }
legend { margin-bottom: var(--space-1); padding: 0; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; font-size: var(--text-sm); }
.dim { color: var(--text-dim); font-size: var(--text-xs); }
code { overflow-wrap: anywhere; }
</style>
