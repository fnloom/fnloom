<script setup lang="ts">
/**
 * Compaction settings at one level (a chat, a person, the hub): the threshold, the summary's size (a share of the
 * window or a number of tokens), how long the prompt cache lasts, and "Always use compaction model for compaction". A blank field goes to the next level; under each, what it
 * resolves to now and where that comes from. Save sends the fields; the clear button sends `null` (all to the next level).
 */
import type { CompactionSettings, ResolvedCompaction } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { UiBanner, UiButton, UiInput, UiSegmented, type SegmentOption } from '../../ui/index.ts';
import { resolvedWords, settingsDraft, settingsOf, type SettingsDraft } from '../logic/compaction.ts';

const props = withDefaults(defineProps<{
  value: CompactionSettings | undefined;
  resolved: ResolvedCompaction | undefined;
  busy?: boolean;
  problem?: string;
  /** What the clear button says ("Use your settings", "Use the hub's"). */
  clearLabel?: string;
  testid?: string;
}>(), { busy: false, problem: '', clearLabel: 'Use the defaults', testid: 'compaction-settings' });
const emit = defineEmits<{ save: [settings: CompactionSettings | null] }>();

const draft = ref<SettingsDraft>(settingsDraft(props.value));
watch(() => props.value, (now) => { draft.value = settingsDraft(now); });
const checked = computed(() => settingsOf(draft.value));
const words = computed(() => (props.resolved === undefined ? undefined : resolvedWords(props.resolved)));
const changed = computed(() => JSON.stringify(settingsDraft(props.value)) !== JSON.stringify(draft.value));
const hasOwn = computed(() => props.value !== undefined && Object.keys(props.value).length > 0);
const oldHint = computed(() => `${words.value === undefined ? '' : `${words.value.oldChat}. `}Within this long of a chat’s last answer, compacting can reuse its model’s prompt cache, and a draft’s cost estimate counts it as cached. Each compaction goes the cheapest way by estimate.`);
const alwaysHint = computed(() => `${words.value === undefined ? '' : `${words.value.always}. `}On: the Compaction role’s model writes every summary, whatever the estimates say.`);

const KINDS: readonly SegmentOption<SettingsDraft['sizeKind']>[] = [{ value: 'share', label: '% of window' }, { value: 'tokens', label: 'Tokens' }];
const ALWAYS: readonly SegmentOption<SettingsDraft['always']>[] = [{ value: '', label: 'Default' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }];

function set<K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]): void {
  draft.value = { ...draft.value, [key]: value };
}

function save(): void {
  if (checked.value.ok) { emit('save', Object.keys(checked.value.value).length === 0 ? null : checked.value.value); }
}
</script>

<template>
  <div class="form" :data-testid="testid">
    <UiInput
      :model-value="draft.threshold" type="number" label="Compact at (% of the window)" placeholder="Default" :hint="words?.threshold ?? ''" :data-testid="`${testid}-threshold`"
      @update:model-value="set('threshold', $event)"
    />
    <!-- the unit switch sits on the field's label line, so it lines up with what it changes (not with the hint below) -->
    <div class="size">
      <div class="size-head">
        <span class="size-label" aria-hidden="true">{{ draft.sizeKind === 'share' ? 'Summary size (% of the window)' : 'Summary size (tokens)' }}</span>
        <UiSegmented :model-value="draft.sizeKind" :options="KINDS" label="Size in" data-testid="compaction-size-unit" @update:model-value="set('sizeKind', $event)" />
      </div>
      <UiInput
        hide-label :model-value="draft.size" type="number" :label="draft.sizeKind === 'share' ? 'Summary size (% of the window)' : 'Summary size (tokens)'" placeholder="Default"
        :hint="words?.size ?? ''" :data-testid="`${testid}-size`" @update:model-value="set('size', $event)"
      />
    </div>
    <UiInput
      :model-value="draft.oldChatMinutes" type="number" label="Prompt cache lasts (minutes)" placeholder="Default" :data-testid="`${testid}-old`" :hint="oldHint"
      @update:model-value="set('oldChatMinutes', $event)"
    />
    <div class="size">
      <div class="size-head">
        <span class="size-label" aria-hidden="true">Always use compaction model for compaction</span>
        <UiSegmented :model-value="draft.always" :options="ALWAYS" label="Always use compaction model for compaction" :data-testid="`${testid}-always`" @update:model-value="set('always', $event)" />
      </div>
      <p class="hint">{{ alwaysHint }}</p>
    </div>
    <UiBanner v-if="!checked.ok" tone="warn">{{ checked.problem }}</UiBanner>
    <UiBanner v-else-if="problem !== ''" tone="danger">{{ problem }}</UiBanner>
    <div class="actions">
      <UiButton v-if="hasOwn" size="sm" variant="ghost" :disabled="busy" :data-testid="`${testid}-clear`" @click="emit('save', null)">{{ clearLabel }}</UiButton>
      <UiButton size="sm" variant="primary" :loading="busy" :disabled="!changed || !checked.ok" :data-testid="`${testid}-save`" @click="save">Save</UiButton>
    </div>
  </div>
</template>

<style scoped>
.form { display: grid; gap: var(--space-3); min-width: 0; }
.size { display: grid; gap: var(--space-1); min-width: 0; }
.size-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.size-label { font-size: var(--text-sm); font-weight: var(--weight-medium); }
.hint { margin: 0; font-size: var(--text-sm); line-height: var(--leading-tight); color: var(--text-faint); }
.actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }

</style>
