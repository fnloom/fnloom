<script setup lang="ts">
/**
 * A model's name where the chat shows a model call (the run tree, an answer's details, an LLM call, a transcript, a
 * subagent's card): its friendly name from the hub's model list, "Auto → Nemotron" for a router's pick, its id on hover.
 * A name the hub hides from the person (blank) reads as `hidden` ("Model call" by default), with no tooltip.
 */
import { computed } from 'vue';
import { useStoresIfAny } from '../../state/stores.ts';
import { useName, useTitle } from '../logic/model-names.ts';

const props = withDefaults(defineProps<{ model: string; provider?: string | undefined; routedTo?: string | undefined; hidden?: string }>(), {
  provider: undefined, routedTo: undefined, hidden: 'Model call',
});
const stores = useStoresIfAny();
const use = computed(() => ({ model: props.model, provider: props.provider ?? '', ...(props.routedTo === undefined ? {} : { routedTo: props.routedTo }) }));
const name = computed(() => useName(use.value, stores?.chat.capabilities.value.value?.models ?? []));
const title = computed(() => useTitle(use.value));
</script>

<template>
  <span class="model-name" :title="title === '' ? undefined : title" data-testid="model-name" :data-hidden="name === '' || undefined">{{ name === '' ? hidden : name }}</span>
</template>
