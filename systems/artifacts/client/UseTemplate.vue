<script setup lang="ts">
/**
 * Make an artifact from a template: a name, then a form of the template's slots, beside how the template looks. The agent
 * can write it instead (a new chat that starts with the copy and what is left to fill); that is the main choice when
 * nothing must be given.
 */
import type { Json, ResourceUri } from '@fnloom/core';
import type { PageHost } from '@fnloom/sdk';
import { computed, ref } from 'vue';
import ArtifactPreview from './ArtifactPreview.vue';
import { FROM_TEMPLATE, type Library, type Opened } from './library.ts';
import { filling, formSlots, sampleSource } from './templates.ts';
import TemplateThumb from './TemplateThumb.vue';

const props = defineProps<{ template: Opened; library: Library; host: PageHost; draw: (id: string) => Promise<ResourceUri> }>();
const emit = defineEmits<{ made: [id: string]; cancel: []; open: [] }>();
const { Input, Button, Form, Banner } = props.host.components;
const settings = computed(() => props.template.value.template);
const slots = computed(() => formSlots(settings.value?.slots));
const how = computed(() => filling(settings.value));
const title = ref('');
const busy = ref<'form' | 'agent' | ''>('');
const problem = ref('');
const sample = computed(() => sampleSource(props.template.value, props.template.value.source));
/** It gives only its look: nothing in it is copied. */
const lookOnly = computed(() => settings.value?.uses === 'look');
const name = computed(() => (title.value.trim() === '' ? props.template.value.title : title.value.trim()));

/** Do one thing at a time, saying why when it fails. */
async function doing(what: 'form' | 'agent', work: () => Promise<void>): Promise<void> {
  if (busy.value !== '') { return; }
  busy.value = what;
  problem.value = '';
  try {
    await work();
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'That didn\'t work.';
  } finally {
    busy.value = '';
  }
}

const make = (values: Json): Promise<void> => doing('form', async () => {
  const made = await props.library.fromTemplate(props.template.id, name.value, values);
  if (!made.ok) { problem.value = made.problem; return; }
  props.host.notify.ok('Made', `${name.value} is in your artifacts.`);
  emit('made', made.id);
});
const ask = (): Promise<void> => doing('agent', () => props.host.openChat({ title: name.value, run: { fn: FROM_TEMPLATE, args: { template: props.template.id, title: name.value, fill: 'model' } } }));
</script>

<template>
  <div class="use">
    <div class="fill">
      <Input v-model="title" label="Name" :placeholder="template.value.title" data-testid="template-title" />
      <div class="agent">
        <p>{{ how.formFirst ? 'Rather not fill this in? A chat opens with a copy, and the agent fills it from what you tell it.' : lookOnly ? 'The agent writes it with you, in this look: a chat opens to say what it is about.' : 'The agent writes it with you: a chat opens with a copy to work on.' }}</p>
        <Button :variant="how.formFirst ? 'secondary' : 'primary'" icon="sparkles" :loading="busy === 'agent'" data-testid="template-agent" @click="ask">{{ lookOnly ? 'Write with the agent' : 'Fill with the agent' }}</Button>
      </div>
      <Form v-if="how.form" :type="slots" submit-label="Make it" @submit="make" @cancel="emit('cancel')" />
      <div v-else class="buttons">
        <Button variant="ghost" @click="emit('cancel')">Cancel</Button>
        <Button variant="secondary" :icon="lookOnly ? 'plus' : 'copy'" :loading="busy === 'form'" data-testid="template-copy" @click="make({})">{{ lookOnly ? 'Start empty' : 'Copy it as it is' }}</Button>
      </div>
      <Banner v-if="problem !== ''" tone="danger" data-testid="template-problem">{{ problem }}</Banner>
    </div>
    <section class="look" aria-label="How it looks">
      <div class="bar">
        <span class="label">{{ lookOnly ? 'Its look, on words made up to show it' : how.form ? 'With sample values' : 'The template' }}</span>
        <Button size="sm" variant="ghost" icon="edit" data-testid="template-open" @click="emit('open')">Open the template</Button>
      </div>
      <TemplateThumb v-if="template.value.kind === 'sheet'" class="picture" :template="template" :draw="draw" />
      <div v-else class="paper"><ArtifactPreview :kind="template.value.kind" :source="sample" compact /></div>
      <p v-if="settings?.guide !== undefined" class="guide">{{ settings.guide }}</p>
    </section>
  </div>
</template>

<style scoped>
.use { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: start; gap: var(--space-6, 2rem); }
.fill { display: grid; gap: var(--space-4); min-width: 0; }
.agent { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); padding: var(--space-3); border-radius: var(--radius); background: var(--surface-2); }
.agent p { flex: 1 1 14rem; margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.buttons { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
.look { display: grid; gap: var(--space-2); min-width: 0; }
.bar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
.label { color: var(--text-faint); font-size: var(--text-xs); }
.paper, .picture { max-height: 70vh; overflow: auto; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.paper { padding: var(--space-4); }
.picture { height: auto; min-height: 11rem; }
.guide { margin: 0; color: var(--text-dim); font-size: var(--text-sm); white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 760px) {
  .use { grid-template-columns: minmax(0, 1fr); }
  .paper { max-height: 40vh; }
}
</style>
