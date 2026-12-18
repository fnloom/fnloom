<script setup lang="ts">
/**
 * A message of the person's the hub holds until the chat's background runs end ("Wait for these"): a bar above the
 * composer saying how many runs it still waits for and which, then that it sends itself. "Send now" sends it without
 * waiting any longer; "Cancel" calls it off, so the AI never reads it.
 */
import { isSettled, type ChatMessage, type RunId } from '@fnloom/core';
import { computed } from 'vue';
import { UiButton, UiIcon } from '../../ui/index.ts';
import { fnLabel } from '../logic/labels.ts';
import type { RunView } from '../logic/runs.ts';

const props = withDefaults(defineProps<{
  message: ChatMessage;
  /** The runs the chat knows of, by id (a run it doesn't know counts as still going). */
  runs: ReadonlyMap<RunId, RunView>;
  /** Sending it now or calling it off is under way. */
  busy?: boolean;
}>(), { busy: false });
const emit = defineEmits<{ now: []; cancel: [] }>();

/** The runs it still waits for. */
const going = computed(() => (props.message.hold?.runs ?? []).filter((id) => { const run = props.runs.get(id); return run === undefined || !isSettled(run.status); }));
const names = computed(() => [...new Set(going.value.flatMap((id) => { const run = props.runs.get(id); return run === undefined ? [] : [fnLabel(run.fn)]; }))]);
const text = computed(() => {
  const count = going.value.length;
  return count === 0 ? 'The background work has finished; sending…' : `Waiting for ${String(count)} background ${count === 1 ? 'run' : 'runs'}, then sending…`;
});
const excerpt = computed(() => props.message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(' ').trim());
</script>

<template>
  <div class="waiting" role="status" aria-live="polite" data-testid="waiting-message" :data-message="message.id">
    <UiIcon class="icon" name="clock" :size="16" />
    <div class="words">
      <p class="title">{{ text }}</p>
      <p class="detail">
        <span v-if="names.length > 0" class="names">{{ names.join(', ') }}</span>
        <span v-if="excerpt !== ''" class="excerpt">“{{ excerpt }}”</span>
      </p>
    </div>
    <div class="actions">
      <UiButton size="sm" variant="ghost" :disabled="busy" data-testid="waiting-cancel" @click="emit('cancel')">Cancel</UiButton>
      <UiButton size="sm" icon="arrow-right" :disabled="busy" data-testid="waiting-now" @click="emit('now')">Send now</UiButton>
    </div>
  </div>
</template>

<style scoped>
.waiting {
  display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); padding: var(--space-2) var(--space-3); border: 1px solid var(--accent);
  border-radius: var(--radius-lg); background: var(--accent-soft); animation: ui-rise-in var(--medium) var(--ease);
}
.icon { flex: none; color: var(--accent); }
.words { flex: 1 1 200px; min-width: 0; }
.title { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.detail { display: flex; gap: var(--space-2); min-width: 0; margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.names { flex: none; max-width: 50%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.excerpt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.actions { display: flex; flex: none; gap: var(--space-2); margin-left: auto; }
</style>
