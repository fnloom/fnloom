<script setup lang="ts">
/**
 * The quiet row under the composer: the agent answering (a menu switches it), how far it may go with fns (a menu of
 * the chat's fn modes: none, read, write, delete, auto), the model it answers with (opening the model picker to change it), how many systems the chat uses (and how many are offline), background work, Compare (an A/B compare of the draft), and the
 * cost and budget meter. It keeps to one line and never cuts a word short: when the words don't fit (a phone, a narrow
 * column, a long model name), they give way to icons and numbers, each saying what it is in its tooltip and to a screen
 * reader. Someone a chat is shared with
 * (`owner` false) sees only what they may use: not the agent, fn mode, model or systems, which are its owner's.
 */
import type { ChatFnMode, QualifiedName, SessionCost } from '@fnloom/core';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { UiIcon, UiMenu, type MenuItem } from '../../ui/index.ts';
import { FN_MODE_CHOICES, FN_MODE_HINTS, FN_MODE_WORDS } from '../logic/modes.ts';
import type { BudgetMeter as Meter } from '../logic/session.ts';
import BudgetMeter from './BudgetMeter.vue';

const props = withDefaults(defineProps<{
  agent: string;
  /** The agents the chat can switch to, the current one first. */
  agents?: readonly { readonly fn: QualifiedName; readonly name: string }[];
  /** How far the agent may go with fns here. */
  fnMode: ChatFnMode;
  /** The model the agent answers with, in words. */
  model?: string;
  /** Why the model needs a look (it is deprecated): the chip turns to a warning with this as its tooltip. */
  modelWarning?: string | undefined;
  systems: { readonly total: number; readonly offline: number };
  background: number;
  spent: number;
  meter?: Meter | undefined;
  /** The chat's whole cost with its breakdown, for the cost's popover. */
  cost?: SessionCost | undefined;
  compact: boolean;
  /** The person owns the chat, so its settings are theirs to change. */
  owner?: boolean;
}>(), { agents: () => [], model: '', modelWarning: undefined, meter: undefined, cost: undefined, owner: true });

const emit = defineEmits<{ settings: []; model: []; background: []; agent: [fn: QualifiedName]; fnMode: [mode: ChatFnMode]; compare: [] }>();

/**
 * The fn mode menu: every mode with what it allows (on hover), the current one checked. The ceilings (Read only, Up
 * to write, Up to delete) say they only limit; Auto and Full access, which decide for the person, come after a line.
 */
const modeItems = computed<MenuItem<ChatFnMode>[]>(() => FN_MODE_CHOICES.flatMap((mode): MenuItem<ChatFnMode>[] => [
  ...(mode === 'auto' ? [{ kind: 'separator' as const }] : []),
  { value: mode, label: FN_MODE_WORDS[mode].label, icon: mode === props.fnMode ? 'check' : 'shield', about: FN_MODE_WORDS[mode].about, ...(FN_MODE_HINTS[mode] === undefined ? {} : { hint: FN_MODE_HINTS[mode] }) },
]));

function chooseMode(mode: ChatFnMode): void {
  if (mode !== props.fnMode) { emit('fnMode', mode); }
}

/** The agent menu: every agent (the current one checked), then the chat's settings. */
const agentItems = computed<MenuItem<QualifiedName | 'settings'>[]>(() => [
  ...props.agents.map((a, at) => ({ value: a.fn, label: a.name, icon: at === 0 ? 'check' as const : 'sparkles' as const })),
  ...(props.agents.length > 0 ? [{ kind: 'separator' as const }] : []),
  { value: 'settings', label: 'Chat settings…', icon: 'settings' },
]);

/** The row, measured so its words give way to icons rather than be cut short. */
const row = ref<HTMLElement>();
/** The words don't fit: icons and numbers only. */
const dense = ref(false);
/** The width the row needs with its words, as last measured with them shown. */
let needs = 0;
function fit(): void {
  const el = row.value;
  if (el === undefined) { return; }
  if (!dense.value) {
    needs = el.scrollWidth;
    if (el.scrollWidth > el.clientWidth + 1) { dense.value = true; }
  } else if (el.clientWidth >= needs) {
    dense.value = false;
    void nextTick(fit);
  }
}
let observer: ResizeObserver | undefined;
onMounted(() => {
  fit();
  if (typeof ResizeObserver === 'function' && row.value !== undefined) {
    // the row's own width, and each item's (the cost and meter fill in after the row is drawn)
    observer = new ResizeObserver(() => { fit(); });
    observer.observe(row.value);
    for (const child of row.value.children) { observer.observe(child); }
  }
});
onBeforeUnmount(() => { observer?.disconnect(); });
// new words (another agent, model or count): measure again with the words shown
watch(() => [props.agent, props.model, props.fnMode, props.systems.total, props.systems.offline, props.background, props.compact, props.owner], () => {
  dense.value = false;
  void nextTick(fit);
});
const words = computed(() => !props.compact && !dense.value);

function chooseAgent(value: QualifiedName | 'settings'): void {
  if (value === 'settings') { emit('settings'); return; }
  if (value !== props.agents[0]?.fn) { emit('agent', value); }
}
</script>

<template>
  <div ref="row" class="meta" :class="{ compact, dense }" data-testid="composer-meta" :data-dense="dense || undefined">
    <template v-if="owner">
      <UiMenu :items="agentItems" label="Who answers" side="top" align="start" @select="chooseAgent">
        <template #trigger="{ toggle, attrs }">
          <button type="button" class="item agent" :title="`${agent} answers here`" v-bind="attrs" :aria-label="`${agent} answers here`" data-testid="agent-picker" @click="toggle">
            <UiIcon name="sparkles" :size="14" />
            <span v-if="!dense" class="text">{{ agent }}</span>
            <UiIcon name="chevron-down" :size="12" />
          </button>
        </template>
      </UiMenu>
      <UiMenu :items="modeItems" label="What the agent may do" side="top" align="start" @select="chooseMode">
        <template #trigger="{ toggle, attrs }">
          <button
            type="button" class="item mode" :class="{ warn: fnMode === 'delete' }" :title="`${FN_MODE_WORDS[fnMode].label}: ${FN_MODE_WORDS[fnMode].about}`" v-bind="attrs"
            :aria-label="`What the agent may do: ${FN_MODE_WORDS[fnMode].label}`" data-testid="fn-mode-picker" :data-mode="fnMode" @click="toggle"
          >
            <UiIcon name="shield" :size="14" />
            <span v-if="!dense" class="text">{{ FN_MODE_WORDS[fnMode].label }}</span>
            <UiIcon name="chevron-down" :size="12" />
          </button>
        </template>
      </UiMenu>
      <button
        v-if="model !== '' && (!compact || modelWarning !== undefined)" type="button" class="item model" :class="{ warn: modelWarning !== undefined }"
        :title="modelWarning ?? `Answers with ${model}`" :aria-label="modelWarning ?? `Answers with ${model}`" data-testid="model-chip" :data-deprecated="modelWarning !== undefined || undefined"
        @click="emit('model')"
      >
        <UiIcon :name="modelWarning === undefined ? 'cpu' : 'warning'" :size="14" />
        <span v-if="!dense" class="text">{{ model }}</span>
      </button>
      <button
        type="button" class="item" :class="{ warn: systems.offline > 0 }" :title="`${systems.total} systems, ${systems.offline} offline`"
        :aria-label="`${systems.total} systems, ${systems.offline} offline`" data-testid="systems-count" @click="emit('settings')"
      >
        <UiIcon name="server" :size="14" />
        <span class="text">{{ systems.total }}<span v-if="words"> system{{ systems.total === 1 ? '' : 's' }}</span><span v-if="systems.offline > 0"> · {{ systems.offline }}<span v-if="words"> offline</span></span></span>
      </button>
    </template>
    <button v-if="background > 0" type="button" class="item" :title="`${background} in the background`" :aria-label="`${background} in the background`" data-testid="background-count" @click="emit('background')">
      <UiIcon name="to-background" :size="14" />
      <span class="text">{{ background }}<span v-if="words"> in background</span></span>
    </button>
    <button
      type="button" class="item" title="Compare answers: send this message to 2 to 4 variants of the chat’s settings and choose one" aria-label="Compare answers"
      data-testid="compare-open" @click="emit('compare')"
    >
      <UiIcon name="columns" :size="14" />
      <span v-if="words" class="text">Compare</span>
    </button>
    <!-- the chat's turn limits (`TurnLimitsChip`), when the chat view gives them -->
    <slot name="limits" />
    <span class="spacer" />
    <BudgetMeter :spent="spent" :meter="meter" :compact="compact" :cost="cost" />
  </div>
</template>

<style scoped>
.meta { display: flex; align-items: center; gap: var(--space-1); min-width: 0; overflow: hidden; }
.item {
  /* squeezed on a narrow row it keeps at least its icon, a target a finger can still hit */
  display: inline-flex; align-items: center; gap: 6px; min-width: 24px; height: 28px; padding: 0 var(--space-2); border: 0; border-radius: var(--radius-full);
  background: transparent; color: var(--text-faint); font-size: var(--text-xs); white-space: nowrap;
}
.item:hover { background: var(--surface-2); color: var(--text-dim); }
.item:focus-visible { outline: none; box-shadow: var(--ring); }
.item.warn { color: var(--warn); }
/* each item keeps its full width, so a row that doesn't fit overflows (and turns dense) rather than squeezing words */
.item { flex: none; }
/* never cut short: when words don't fit the row turns dense (icons and numbers) instead */
.text { min-width: 0; }

.spacer { flex: 1; }
</style>
