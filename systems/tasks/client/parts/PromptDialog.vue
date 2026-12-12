<script setup lang="ts">
/** The page's prompt (`TasksContext.ask`): a line of text, such as why a task failed, with OK and Cancel. */
import { computed, ref, watch } from 'vue';
import { useTasks } from '../context.ts';

const { host, prompt } = useTasks();
const { Dialog, Textarea, Button } = host.components;
const text = ref('');
watch(prompt, () => { text.value = ''; });
const open = computed({ get: () => prompt.value !== undefined, set: (value: boolean) => { if (!value) { prompt.value?.answer(undefined); } } });
const ok = computed(() => prompt.value !== undefined && (!prompt.value.required || text.value.trim() !== ''));
</script>

<template>
  <component :is="Dialog" v-model:open="open" :title="prompt?.title ?? ''" data-testid="tasks-prompt">
    <component :is="Textarea" v-model="text" :label="prompt?.label ?? ''" :rows="2" :required="prompt?.required" />
    <template #footer>
      <component :is="Button" variant="ghost" @click="prompt?.answer(undefined)">Cancel</component>
      <component :is="Button" variant="primary" :disabled="!ok" data-testid="tasks-prompt-ok" @click="prompt?.answer(text)">OK</component>
    </template>
  </component>
</template>
