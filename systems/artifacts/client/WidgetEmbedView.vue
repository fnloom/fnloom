<script setup lang="ts">
/**
 * A widget embedded in a document, drawn live: run once through `draw` (the widgets system's `widgets/draw`, as the
 * person) and shown with the app's result view, so it is the same chart the widget draws anywhere. Without `draw`
 * (the chat card) it is named, with where to see it live. Exports freeze it with the data of that moment.
 */
import { RESULT_VIEW } from '@fnloom/sdk';
import type { Json } from '@fnloom/core';
import { inject, ref, shallowRef, watch } from 'vue';
import { widgetTitle, type WidgetEmbed } from '../shared/index.ts';

const props = defineProps<{
  embed: WidgetEmbed;
  draw?: ((embed: WidgetEmbed) => Promise<{ result: Json; title: string } | { problem: string }>) | undefined;
}>();

const resultView = inject(RESULT_VIEW, undefined);
const result = shallowRef<Json | undefined>(undefined);
const title = ref(widgetTitle(props.embed));
const problem = ref('');
const loading = ref(false);

async function load(): Promise<void> {
  if (props.draw === undefined) { return; }
  loading.value = true;
  try {
    const drawn = await props.draw(props.embed);
    if ('problem' in drawn) { problem.value = drawn.problem; result.value = undefined; } else { result.value = drawn.result; title.value = props.embed.title ?? drawn.title; problem.value = ''; }
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'The widget could not be drawn.';
  } finally {
    loading.value = false;
  }
}
watch(() => JSON.stringify(props.embed), () => { void load(); }, { immediate: true });
</script>

<template>
  <figure class="widget" data-testid="artifact-widget" :data-widget="title">
    <component :is="resultView" v-if="result !== undefined && resultView" :value="result" :title="title" :view-key="`artifact-widget:${title}`" />
    <p v-else-if="problem !== ''" class="note problem">{{ title }}: {{ problem }}</p>
    <p v-else-if="loading" class="note">Drawing {{ title }}…</p>
    <p v-else class="note">Widget: {{ title }} (drawn live on the Artifacts page, frozen into exports)</p>
  </figure>
</template>

<style scoped>
.widget { margin: 0; min-width: 0; }
.note { margin: 0; padding: var(--space-3); border: 1px dashed var(--border); border-radius: var(--radius); color: var(--text-dim); font-size: var(--text-sm); }
.problem { color: var(--danger); }
</style>
