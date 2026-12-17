<script setup lang="ts">
/**
 * A call its approver changed before it ran (`Run.edited`, `Approval.edited`): "Edited by <person>" and what changed,
 * arg by arg, the value as sent struck through above the one that ran. Shown on the chat's run card, the run's page and
 * an approval card the edit brought back for a fresh look. `compact` keeps it to its line and the first few changes.
 */
import { argsChanges, type Json } from '@fnloom/core';
import { computed } from 'vue';
import { usePickerSources } from '../pickers/sources.ts';
import { useActorNames } from '../../state/actor-names.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import { UiIcon } from '../../ui/index.ts';

const props = withDefaults(defineProps<{
  /** Who edited, and the args as first sent. */
  edited: { readonly by: string; readonly before: Json };
  /** The args that run (or ran). */
  after: Json | undefined;
  /** The first few changes only. */
  compact?: boolean;
}>(), { compact: false });

/** Changes shown before "and N more". */
const FIRST = 3;
/** The longest value shown whole. */
const CHARS = 240;

const stores = useStoresIfAny();
const me = computed(() => stores?.session.user.value?.id);
const { nameOf } = useActorNames(usePickerSources().source('person'), () => (props.edited.by === me.value ? [] : [props.edited.by]));
const who = computed(() => (props.edited.by === me.value ? 'you' : nameOf(props.edited.by)));
const changes = computed(() => (props.after === undefined ? [] : argsChanges(props.edited.before, props.after)));
const shown = computed(() => (props.compact ? changes.value.slice(0, FIRST) : changes.value));

function text(value: Json | undefined): string {
  if (value === undefined) { return '(none)'; }
  const written = typeof value === 'string' ? value : JSON.stringify(value);
  return written.length > CHARS ? `${written.slice(0, CHARS)}…` : written;
}
</script>

<template>
  <section class="edited" data-testid="run-edited" aria-label="Changed before it ran">
    <p class="head"><UiIcon name="edit" :size="13" /><span>Edited by <strong>{{ who }}</strong> before it ran</span></p>
    <ul v-if="shown.length > 0" class="changes">
      <li v-for="change in shown" :key="change.path" class="change" data-testid="run-edited-change">
        <span class="path">{{ change.path === '' ? 'args' : change.path }}</span>
        <span v-if="change.before !== undefined" class="before">{{ text(change.before) }}</span>
        <span v-if="change.after !== undefined" class="after">{{ text(change.after) }}</span>
      </li>
      <li v-if="shown.length < changes.length" class="more">and {{ changes.length - shown.length }} more</li>
    </ul>
  </section>
</template>

<style scoped>
.edited { display: grid; gap: var(--space-1); min-width: 0; padding: var(--space-2) var(--space-3); border-left: 2px solid var(--accent); border-radius: var(--radius-sm); background: var(--accent-soft); }
.head { display: flex; align-items: center; gap: var(--space-1); margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.head strong { color: var(--text); font-weight: var(--weight-medium); }
.changes { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.change { display: grid; gap: 2px; min-width: 0; }
.path { color: var(--text-dim); font-family: var(--mono); font-size: var(--text-xs); }
.before, .after { padding: 1px var(--space-2); border-radius: var(--radius-sm); font-family: var(--mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
.before { background: var(--danger-soft); color: var(--text-dim); text-decoration: line-through; }
.after { background: var(--ok-soft); color: var(--text); }
.more { color: var(--text-faint); font-size: var(--text-xs); }
</style>
