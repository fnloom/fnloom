<script setup lang="ts">
/**
 * A line in the chat where the person changed a setting that changes what the model gets (a `settings-change` note):
 * "Changed the chat's instructions", "Switched model to X". Opened, it shows each change old → new, a text's as its
 * changed lines. The model is told the same with the person's next message. For someone the hub hides model names
 * from, a model change says only that the model changed.
 */
import { changeLine, type ChatMessage, type SettingChange } from '@fnloom/core';
import { computed, ref } from 'vue';
import { UiIcon, fullTime } from '../../ui/index.ts';
import PlainDiff from './PlainDiff.vue';

const props = withDefaults(defineProps<{ message: ChatMessage; who?: string; modelsShown?: boolean; flash?: boolean }>(), { who: '', modelsShown: true, flash: false });
const open = ref(false);

/** The changes, a model's name left out for someone who may not see it. */
const changes = computed<SettingChange[]>(() => props.message.parts.flatMap((part) => (part.type === 'settings-change' ? part.changes : []))
  .map((change) => (change.setting === 'model' && !props.modelsShown ? { setting: change.setting, label: change.label } : change)));
const line = computed(() => (changes.value.length === 1 && changes.value[0]?.setting === 'model' && !props.modelsShown ? 'Switched model' : changeLine(changes.value)));
const isText = (change: SettingChange): boolean => change.setting === 'instructions';
</script>

<template>
  <div :id="`m-${message.id}`" class="change" :class="{ flash }" data-testid="settings-change" :title="message.createdAt > 0 ? fullTime(message.createdAt) : undefined" tabindex="-1">
    <button type="button" class="line touch-target" :aria-expanded="open ? 'true' : 'false'" data-testid="settings-change-toggle" @click="open = !open">
      <UiIcon class="icon" name="settings" :size="14" />
      <span class="text">{{ who === '' ? line : `${who}: ${line}` }}</span>
      <UiIcon class="chevron" :name="open ? 'chevron-down' : 'chevron-right'" :size="14" />
    </button>
    <ul v-if="open" class="list" data-testid="settings-change-list">
      <li v-for="change in changes" :key="change.setting" class="item" :data-setting="change.setting">
        <span class="label">{{ change.label }}</span>
        <PlainDiff v-if="isText(change)" :change="{ before: change.from ?? '', after: change.to ?? '' }" />
        <span v-else class="values">
          <span class="from">{{ change.from ?? 'The agent’s own' }}</span>
          <UiIcon name="arrow-right" :size="12" />
          <span class="to">{{ change.to ?? 'The agent’s own' }}</span>
        </span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.change { display: grid; justify-items: center; gap: var(--space-1); width: 100%; max-width: min(72ch, 100%); margin: 0 auto; animation: ui-fade-in var(--medium) var(--ease); }
.change:focus { outline: none; }
.line {
  display: inline-flex; align-items: center; gap: var(--space-2); max-width: 100%; min-height: 32px; padding: 0 var(--space-3); border: 1px dashed var(--border-strong);
  border-radius: var(--radius-full); background: transparent; color: var(--text-dim); font-size: var(--text-xs);
}
.line:hover { color: var(--text); background: var(--surface-2); }
.line:focus-visible { outline: none; box-shadow: var(--ring); }
.icon, .chevron { flex: none; color: var(--text-faint); }
.text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list { display: grid; gap: var(--space-2); width: 100%; margin: 0; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); list-style: none; font-size: var(--text-sm); }
.item { display: grid; gap: var(--space-1); min-width: 0; }
.label { font-weight: var(--weight-medium); }
.values { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); color: var(--text-dim); overflow-wrap: anywhere; }
.to { color: var(--text); }
.flash { animation: ui-flash 1.6s var(--ease); }
</style>
