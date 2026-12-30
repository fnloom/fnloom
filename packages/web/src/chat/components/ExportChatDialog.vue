<script setup lang="ts">
/**
 * Export chat (the chat menu's Export chat…): Markdown, to read, or JSON, the whole chat to keep or import into
 * another hub; with "Include attached files", a zip of both with the files the chat holds.
 */
import type { ChatExportFormat } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { UiBanner, UiButton, UiDialog, UiSegmented, UiSwitch } from '../../ui/index.ts';
import type { SegmentOption } from '../../ui/types.ts';

const props = withDefaults(defineProps<{ title: string; busy?: boolean; problem?: string }>(), { busy: false, problem: '' });
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ export: [format: ChatExportFormat, files: boolean] }>();

const FORMATS: readonly SegmentOption<ChatExportFormat>[] = [
  { value: 'markdown', label: 'Markdown', icon: 'file' },
  { value: 'json', label: 'JSON', icon: 'code' },
];
/** What each format is for. */
const ABOUT: Readonly<Record<ChatExportFormat, string>> = {
  markdown: 'The conversation to read or share: each message under who wrote it and when, with the files and fns it used named.',
  json: 'The whole chat, every message and what ran, to keep or to import into another hub.',
};

const format = ref<ChatExportFormat>('markdown');
const files = ref(false);
// a new chat's dialog starts plain
watch(open, (now) => { if (now) { format.value = 'markdown'; files.value = false; } });

const label = computed(() => (files.value ? 'Export zip' : format.value === 'json' ? 'Export JSON' : 'Export Markdown'));
</script>

<template>
  <UiDialog v-model:open="open" :title="`Export “${props.title}”`" width="460px" data-testid="export-chat-dialog">
    <div class="body">
      <UiSegmented v-model="format" :options="FORMATS" label="Format" data-testid="export-format" />
      <p class="about" data-testid="export-about">{{ files ? 'A zip with the chat as Markdown and JSON, and the files it holds.' : ABOUT[format] }}</p>
      <UiSwitch v-model="files" label="Include attached files" description="Download a zip: the chat as Markdown and JSON, with its files beside them." data-testid="export-files" />
      <UiBanner v-if="problem !== ''" tone="danger">{{ problem }}</UiBanner>
    </div>
    <template #footer>
      <UiButton variant="ghost" @click="open = false">Cancel</UiButton>
      <UiButton variant="primary" icon="download" :loading="busy" data-testid="export-confirm" @click="emit('export', format, files)">{{ label }}</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.body { display: flex; flex-direction: column; gap: var(--space-3); }
.about { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
