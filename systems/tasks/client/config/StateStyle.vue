<script setup lang="ts">
/**
 * One state on the tasks config page: its colour, icon and name (blank: the built-in one), a preview of its badge,
 * and its sub-statuses: each with its words, its colour (default: the state's), up and down, remove, and which one a
 * task gets when it moves into the state (or none); and a box to add one. Every edit goes through `withSubStatus` and
 * `withStateStyle`, and hands the whole config back (`change`).
 */
import { useConfigParts } from '@fnloom/sdk/client-ui/state';
import { computed, ref } from 'vue';
import { STATE_STYLE_DEFAULTS, type TaskState } from '../../shared/index.ts';
import { stateEntry, withStateStyle, withSubStatus, type SubStatusEdit, type TasksConfig } from '../config.ts';
import ColorField from './ColorField.vue';
import IconField from './IconField.vue';

const props = defineProps<{ config: TasksConfig; state: TaskState; dark: boolean; problemAt: (path: string) => string }>();
const emit = defineEmits<{ change: [config: TasksConfig] }>();
const { Icon, Input, Button } = useConfigParts();

const builtIn = computed(() => STATE_STYLE_DEFAULTS[props.state]);
const entry = computed(() => stateEntry(props.config, props.state));
const index = computed(() => (props.config.states ?? []).findIndex((e) => e.state === props.state));
const color = computed(() => entry.value?.color ?? builtIn.value.color[props.dark ? 1 : 0]);
const subs = computed(() => entry.value?.subStatuses ?? []);
const set = (patch: Parameters<typeof withStateStyle>[2]) => { emit('change', withStateStyle(props.config, props.state, patch)); };
const edit = (change: SubStatusEdit) => { emit('change', withSubStatus(props.config, props.state, change)); };
const adding = ref('');
function add(): void {
  if (adding.value.trim() === '') { return; }
  edit({ kind: 'add', text: adding.value });
  adding.value = '';
}
const isDefault = (text: string) => entry.value?.defaultSubStatus?.trim().toLowerCase() === text.trim().toLowerCase();
const at = (path: string) => (index.value < 0 ? '' : props.problemAt(`states.${String(index.value)}.${path}`));
const labelText = (event: Event): string | undefined => { const value = event.target instanceof HTMLInputElement ? event.target.value.trim() : ''; return value === '' ? undefined : value; };
</script>

<template>
  <div class="state" :data-testid="`tasks-state-${state}`">
    <div class="head">
      <ColorField :model-value="entry?.color" :label="builtIn.label" :fallback="builtIn.color[dark ? 1 : 0]" :testid="`tasks-state-${state}-color`" @update:model-value="set({ color: $event })" />
      <IconField :model-value="entry?.icon" :label="builtIn.label" :fallback="builtIn.icon" :testid="`tasks-state-${state}-icon`" @update:model-value="set({ icon: $event })" />
      <input class="name" :value="entry?.label ?? ''" :placeholder="builtIn.label" maxlength="40" :aria-label="`What ${builtIn.label.toLowerCase()} is called`" :data-testid="`tasks-state-${state}-label`" @change="set({ label: labelText($event) })">
      <span class="preview" :style="{ '--tint': color }" aria-hidden="true"><component :is="Icon" :name="entry?.icon ?? builtIn.icon" :size="12" />{{ entry?.label ?? builtIn.label }}</span>
    </div>
    <ol v-if="subs.length > 0" class="subs" :aria-label="`${builtIn.label}’s sub-statuses`">
      <li v-for="(sub, i) in subs" :key="i" class="sub" :data-testid="`tasks-state-${state}-sub`">
        <ColorField :model-value="sub.color" :label="sub.text || 'Sub-status'" :fallback="color" @update:model-value="edit({ kind: 'color', at: i, color: $event })" />
        <input class="sub-text" :value="sub.text" maxlength="80" :aria-label="`Sub-status ${i + 1}`" :class="{ bad: at(`subStatuses.${i}.text`) !== '' || at(`subStatuses.${i}`) !== '' }" @change="edit({ kind: 'text', at: i, text: ($event.target as HTMLInputElement).value })">
        <label class="default" :title="`A task moving into ${builtIn.label.toLowerCase()} gets this one`">
          <input type="radio" :name="`default-${state}`" :checked="isDefault(sub.text)" @change="edit({ kind: 'default', text: sub.text })">Default
        </label>
        <span class="moves">
          <button type="button" class="tiny" :disabled="i === 0" :aria-label="`Move ${sub.text} up`" @click="edit({ kind: 'move', at: i, by: -1 })"><component :is="Icon" name="chevron-up" :size="14" /></button>
          <button type="button" class="tiny" :disabled="i === subs.length - 1" :aria-label="`Move ${sub.text} down`" @click="edit({ kind: 'move', at: i, by: 1 })"><component :is="Icon" name="chevron-down" :size="14" /></button>
          <button type="button" class="tiny" :aria-label="`Remove ${sub.text}`" @click="edit({ kind: 'remove', at: i })"><component :is="Icon" name="x" :size="14" /></button>
        </span>
        <p v-if="at(`subStatuses.${i}.text`) || at(`subStatuses.${i}`)" class="problem">{{ at(`subStatuses.${i}.text`) || at(`subStatuses.${i}`) }}</p>
      </li>
      <li class="sub none-default">
        <label class="default"><input type="radio" :name="`default-${state}`" :checked="!entry?.defaultSubStatus" @change="edit({ kind: 'default', text: undefined })">No default: a task moving here has no sub-status</label>
      </li>
    </ol>
    <p v-if="at('defaultSubStatus')" class="problem">{{ at('defaultSubStatus') }}</p>
    <form class="add" @submit.prevent="add">
      <component :is="Input" v-model="adding" size="sm" :label="`Add a sub-status to ${builtIn.label.toLowerCase()}`" hide-label :placeholder="subs.length === 0 ? `Add a sub-status (such as “Waiting on vendor”)` : 'Add a sub-status'" :data-testid="`tasks-state-${state}-add`" />
      <component :is="Button" type="submit" size="sm" variant="secondary" icon="plus" :disabled="adding.trim() === ''">Add</component>
    </form>
  </div>
</template>

<style scoped>
.state { display: grid; gap: var(--space-2); padding: var(--space-3) 0; border-top: 1px solid var(--border); min-width: 0; }
.state:first-child { border-top: 0; padding-top: 0; }
/* Fixed tracks, so every state's swatch, icon, name box and badge line up whatever its badge says. */
.head { display: grid; grid-template-columns: auto auto minmax(0, 1fr) 7rem; align-items: center; gap: var(--space-2); min-width: 0; }
.head .preview { justify-self: start; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
.name, .sub-text { flex: 1 1 8rem; min-width: 0; padding: 4px 8px; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); font: inherit; font-size: var(--text-sm); }
.name:focus, .sub-text:focus { outline: none; border-color: var(--accent); box-shadow: var(--ring); }
.sub-text.bad { border-color: var(--danger); }
.preview { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: var(--radius-full); background: color-mix(in srgb, var(--tint) 16%, transparent); color: color-mix(in srgb, var(--tint) 72%, var(--text)); font-size: var(--text-xs); font-weight: var(--weight-medium); white-space: nowrap; }
.subs { display: grid; gap: 4px; margin: 0 0 0 var(--space-4); padding: 0 0 0 var(--space-3); border-inline-start: 2px solid var(--border); list-style: none; }
.sub { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); min-width: 0; }
.default { display: inline-flex; align-items: center; gap: 4px; color: var(--text-dim); font-size: var(--text-xs); cursor: pointer; }
.none-default { padding-top: 2px; }
.moves { display: inline-flex; gap: 1px; }
.tiny { display: inline-grid; place-items: center; width: 26px; height: 26px; padding: 0; border: 0; border-radius: var(--radius-sm); background: none; color: var(--text-dim); cursor: pointer; }
.tiny:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
.tiny:disabled { opacity: 0.35; cursor: default; }
.problem { flex-basis: 100%; margin: 0; color: var(--danger); font-size: var(--text-xs); }
.add { display: flex; gap: var(--space-2); align-items: center; margin-inline-start: var(--space-4); padding-inline-start: calc(var(--space-3) + 2px); }
.add > :first-child { flex: 1 1 auto; min-width: 0; }
@media (max-width: 520px) {
  .subs, .add { margin-inline-start: var(--space-1); }
}
</style>
