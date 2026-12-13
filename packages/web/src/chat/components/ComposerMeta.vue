<script setup lang="ts">
/**
 * The quiet row under the composer: the agent answering (a menu switches it), how far it may go with fns (a menu of
 * the chat's fn modes: none, read, write, delete, auto), the model its next turn will use ("Model: Claude Sonnet 5.5",
 * or "Model: Auto → Nemotron" when it is chosen automatically, with the ids on hover; opening the model picker to change
 * it; left out when the hub hides model names from the person), how many systems the chat uses (and how many are offline), background work, Compare (an A/B compare of the draft), and the
 * cost and budget meter. It keeps to one line and never cuts a word short: when the words don't fit (a phone, a narrow
 * column, a long model name), they give way to icons and numbers, each saying what it is in its tooltip and to a screen
 * reader. A compact row (a phone, already full) leaves the model out unless it warns: each answer's tag names it there.
 * Someone a chat is shared with (`owner` false) sees only what they may use: not the agent, fn mode or systems, which are its owner's,
 * and the model only to read, not to change.
 */
import type { ChatFnMode, QualifiedName, SessionCost } from '@fnloom/core';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { UiIcon, UiMenu, type MenuItem } from '../../ui/index.ts';
import { FN_MODE_CHOICES, FN_MODE_HINTS, FN_MODE_LOOKS, FN_MODE_WORDS, fnModeTone } from '../logic/modes.ts';
import type { BudgetMeter as Meter } from '../logic/session.ts';
import BudgetMeter from './BudgetMeter.vue';

const props = withDefaults(defineProps<{
  agent: string;
  /** The agents the chat can switch to, the current one first. */
  agents?: readonly { readonly fn: QualifiedName; readonly name: string }[];
  /** How far the agent may go with fns here. */
  fnMode: ChatFnMode;
  /** The model the next turn will use, in words (blank: none shown, as when the hub hides model names). */
  model?: string;
  /** More about it for its tooltip: its id, and how it is chosen. */
  modelTitle?: string;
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
}>(), { agents: () => [], model: '', modelTitle: '', modelWarning: undefined, meter: undefined, cost: undefined, owner: true });

const emit = defineEmits<{ settings: []; model: []; background: []; agent: [fn: QualifiedName]; fnMode: [mode: ChatFnMode]; compare: [] }>();

/**
 * The fn mode menu: every mode with its own icon and what it allows (on hover), the current one checked. The ceilings
 * (Read only, Up to write, Up to delete) say they only limit; Auto and Full access, which decide for the person, come
 * after a line, and Full access reads as the risk it is.
 */
const modeItems = computed<MenuItem<ChatFnMode>[]>(() => FN_MODE_CHOICES.flatMap((mode): MenuItem<ChatFnMode>[] => [
  ...(mode === 'auto' ? [{ kind: 'separator' as const }] : []),
  { value: mode, label: FN_MODE_WORDS[mode].label, icon: mode === props.fnMode ? 'check' : FN_MODE_LOOKS[mode].icon, ...(mode === 'full' ? { danger: true } : {}), about: FN_MODE_WORDS[mode].about, ...(FN_MODE_HINTS[mode] === undefined ? {} : { hint: FN_MODE_HINTS[mode] }) },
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

/**
 * The row, measured so its words give way to icons rather than be cut short, a step at a time: first every word but the
 * model's and the fn mode's short name ("Full", "Read"; the agent, systems and Compare keep their icons and tooltips),
 * then the model's "Model:" label, then its name, and last the fn mode's short name (its own icon and tone still say it).
 */
const row = ref<HTMLElement>();
/** The steps: every word; the model's ("Model: …") and the mode's short name; the model's name and the mode's; the mode's; icons and numbers only. */
const LAST_STEP = 4;
/** How far the words gave way (a step of `LAST_STEP`). */
const squeeze = ref(0);
/** The words don't fit: icons and numbers only (but for the model's name and the fn mode's short name, while they fit). */
const dense = computed(() => squeeze.value > 0);
/** The width the row needs at each step, as last measured there. */
const needs: number[] = [0, 0, 0, 0];
function fit(): void {
  const el = row.value;
  if (el === undefined) { return; }
  const level = squeeze.value;
  if (level < LAST_STEP) {
    needs[level] = el.scrollWidth;
    if (el.scrollWidth > el.clientWidth + 1) {
      squeeze.value = level + 1;
      void nextTick(fit);
      return;
    }
  }
  // room again for the step before
  if (level > 0 && el.clientWidth >= (needs[level - 1] ?? Infinity)) {
    squeeze.value = level - 1;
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
  squeeze.value = 0;
  void nextTick(fit);
});
const words = computed(() => !props.compact && !dense.value);
/** The fn mode's words on its button: its label, its short name once the row is dense, none at the last step. */
const modeText = computed(() => (squeeze.value === 0 ? FN_MODE_WORDS[props.fnMode].label : squeeze.value < LAST_STEP ? FN_MODE_WORDS[props.fnMode].short : ''));
/** The model chip's tooltip: the model, then its id and how it is chosen. */
const modelTip = computed(() => [`Model: ${props.model}`, props.modelTitle].filter((part) => part !== '').join('\n'));

function chooseAgent(value: QualifiedName | 'settings'): void {
  if (value === 'settings') { emit('settings'); return; }
  if (value !== props.agents[0]?.fn) { emit('agent', value); }
}
</script>

<template>
  <div ref="row" class="meta" :class="{ compact, dense }" data-testid="composer-meta" :data-dense="dense || undefined" :data-squeeze="squeeze">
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
            type="button" class="item mode" :class="fnModeTone(fnMode)" :title="`${FN_MODE_WORDS[fnMode].label}: ${FN_MODE_WORDS[fnMode].about}`" v-bind="attrs"
            :aria-label="`What the agent may do: ${FN_MODE_WORDS[fnMode].label}`" data-testid="fn-mode-picker" :data-mode="fnMode" @click="toggle"
          >
            <UiIcon :name="FN_MODE_LOOKS[fnMode].icon" :size="14" />
            <span v-if="modeText !== ''" class="text" data-testid="fn-mode-label">{{ modeText }}</span>
            <UiIcon name="chevron-down" :size="12" />
          </button>
        </template>
      </UiMenu>
    </template>
    <component
      :is="owner ? 'button' : 'span'" v-if="model !== '' && (!compact || modelWarning !== undefined)" :type="owner ? 'button' : undefined" class="item model" :class="{ warn: modelWarning !== undefined, still: !owner }"
      :title="modelWarning ?? modelTip" :aria-label="modelWarning ?? modelTip" data-testid="model-chip" :data-deprecated="modelWarning !== undefined || undefined"
      @click="owner && emit('model')"
    >
      <UiIcon :name="modelWarning === undefined ? 'cpu' : 'warning'" :size="14" />
      <span v-if="squeeze < LAST_STEP - 1" class="text"><span v-if="squeeze < 2" class="label">Model: </span>{{ model }}</span>
    </component>
    <template v-if="owner">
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
    <BudgetMeter :spent="spent" :meter="meter" :compact="compact || dense" :cost="cost" />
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
/* Full access: every call goes ahead, so it stays red and tinted, words or not */
.item.danger { color: var(--danger); background: var(--danger-soft); }
.item.danger:hover { color: var(--danger); }
/* each item keeps its full width, so a row that doesn't fit overflows (and turns dense) rather than squeezing words */
.item { flex: none; }
/* never cut short: when words don't fit the row turns dense (icons and numbers) instead */
.text { min-width: 0; }

.spacer { flex: 1; }
.model .label { color: var(--text-faint); }
.model.still { cursor: default; }
.model.still:hover { background: transparent; color: var(--text-faint); }
</style>
