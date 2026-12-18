<script setup lang="ts">
/**
 * Runs moved to the background, as a thin strip above the composer: each one chip with its live status dot, its fn's
 * name and its time. Tapping a chip goes to that call in the chat (or opens its run when the call isn't on screen),
 * never the fn's window. It scrolls sideways rather than grow; on a phone, more than one collapses to "2 running", which
 * opens the chips in a few rows. Each chip has a small menu beside it with the run's own Stop, Pause and Resume
 * (`RunControlsBar`: what Stop also stops, "Stopping…" until it has), what there is to watch live (`RunWatch`: "Watch the
 * plan", "Watch the agent") and Go to it. A run that hosts an agent's chat (a subagent, a plan's research) has Open on its chip too.
 * At the end, "Wait for these" (`wait`): the next message waits for every run here to end before the AI is asked; the hub holds it.
 */
import { isSettled, type RunId } from '@fnloom/core';
import { computed, ref } from 'vue';
import { UiButton, UiIcon, UiPopover } from '../../ui/index.ts';
import RunControlsBar from './RunControlsBar.vue';
import { formatDuration } from '../logic/format.ts';
import { fnLabel } from '../logic/labels.ts';
import { runElapsed, runText, shownStatus, type RunView } from '../logic/runs.ts';
import RunDot from './RunDot.vue';
import RunWatch from './RunWatch.vue';
import SubagentOpenLink from './limits/SubagentOpenLink.vue';

const props = withDefaults(defineProps<{
  runs: readonly RunView[];
  now: number;
  /** A phone: several runs fold to one "N running" chip. */
  compact?: boolean;
  /** "Wait for these" is on: the next message waits for these runs (`v-model:wait`); absent, it isn't offered. */
  wait?: boolean | undefined;
}>(), { compact: false, wait: undefined });
const emit = defineEmits<{ open: [run: RunId]; 'update:wait': [wait: boolean] }>();
const waitTitle = computed(() => (props.wait === true
  ? 'Your next message waits until these finish, then goes to the AI. Tap to send it straight away instead.'
  : 'Make your next message wait until these finish before the AI is asked'));

const expanded = ref(false);
const folded = computed(() => props.compact && props.runs.length > 1 && !expanded.value);

/** The chip whose menu is open, and each chip's place to anchor it. */
const menu = ref<RunId | undefined>(undefined);
const anchors = new Map<RunId, HTMLElement>();
const menuRun = computed(() => props.runs.find((run) => run.id === menu.value));
const menuOpen = computed({ get: () => menuRun.value !== undefined, set: (open) => { if (!open) { menu.value = undefined; } } });

function anchor(run: RunId, el: unknown): void {
  if (el instanceof HTMLElement) { anchors.set(run, el); } else { anchors.delete(run); }
}

function toggleMenu(run: RunId): void {
  menu.value = menu.value === run ? undefined : run;
}

function goTo(run: RunId): void {
  menu.value = undefined;
  emit('open', run);
}
</script>

<template>
  <div v-if="runs.length > 0" class="strip" :class="{ wrap: compact && expanded }" role="region" aria-label="Background work" data-testid="background-strip">
    <span class="label">Background</span>
    <button v-if="folded" type="button" class="chip" data-testid="background-folded" :aria-expanded="'false'" @click="expanded = true">
      <RunDot :status="shownStatus(runs[0]!)" />
      <span class="name">{{ runs.length }} running</span>
      <UiIcon name="chevron-up" :size="12" />
    </button>
    <ul v-else class="runs">
      <li v-for="run in runs" :key="run.id" :ref="(el) => anchor(run.id, el)" class="item">
        <button type="button" class="chip" :data-run="run.id" :title="`${fnLabel(run.fn)}: ${runText(run)}`" :aria-label="`Go to ${fnLabel(run.fn)}: ${runText(run)}`" @click="emit('open', run.id)">
          <RunDot :status="shownStatus(run)" />
          <span class="name">{{ fnLabel(run.fn) }}</span>
          <span v-if="runElapsed(run, now) !== undefined" class="time">{{ formatDuration(runElapsed(run, now) ?? 0) }}</span>
        </button>
        <!-- a subagent's chip opens its chat too -->
        <SubagentOpenLink :run="run.id" :fn="run.fn" />
        <button
          v-if="!isSettled(run.status)" type="button" class="more" :aria-label="`Stop or pause ${fnLabel(run.fn)}`" :title="`Stop or pause ${fnLabel(run.fn)}`"
          aria-haspopup="dialog" :aria-expanded="menu === run.id ? 'true' : 'false'" data-testid="background-menu" :data-menu-run="run.id" @click="toggleMenu(run.id)"
        >
          <UiIcon name="more" :size="14" />
        </button>
      </li>
      <li v-if="compact && expanded && runs.length > 1">
        <button type="button" class="chip less" aria-label="Fold the background runs" @click="expanded = false"><UiIcon name="chevron-down" :size="12" /></button>
      </li>
    </ul>
    <button
      v-if="wait !== undefined" type="button" class="wait" :class="{ on: wait }" data-testid="background-wait" :aria-pressed="wait ? 'true' : 'false'" :title="waitTitle"
      @click="emit('update:wait', !wait)"
    >
      <UiIcon :name="wait ? 'check' : 'clock'" :size="12" />
      <span>{{ wait ? 'Next message waits' : 'Wait for these' }}</span>
    </button>
    <UiPopover v-model:open="menuOpen" :anchor="menu === undefined ? undefined : anchors.get(menu)" side="top" align="start" :label="menuRun ? fnLabel(menuRun.fn) : 'Background run'">
      <div v-if="menuRun" class="menu" data-testid="background-run-menu" :data-menu-run="menuRun.id">
        <p class="menu-title"><RunDot :status="shownStatus(menuRun)" /><span>{{ fnLabel(menuRun.fn) }}</span></p>
        <p class="menu-status">{{ runText(menuRun) }}</p>
        <RunWatch :run="menuRun" compact />
        <RunControlsBar :run="menuRun.id" :status="menuRun.status" :stopped="menuRun.stopped" compact explain />
        <UiButton size="sm" variant="ghost" icon="arrow-right" data-testid="background-go" @click="goTo(menuRun.id)">Go to it</UiButton>
      </div>
    </UiPopover>
  </div>
</template>

<style scoped>
.strip { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.label { flex: none; color: var(--text-faint); font-size: var(--text-xs); text-transform: uppercase; letter-spacing: 0.04em; }
.runs { display: flex; gap: var(--space-1); min-width: 0; margin: 0; padding: 2px; overflow-x: auto; list-style: none; scrollbar-width: none; }
.wrap .runs { flex-wrap: wrap; overflow-x: visible; }
.chip {
  display: inline-flex; align-items: center; gap: var(--space-2); max-width: 240px; height: 30px; padding: 0 var(--space-3); border: 1px solid var(--border);
  border-radius: var(--radius-full); background: var(--surface); color: var(--text); font-size: var(--text-sm); white-space: nowrap; cursor: pointer;
}
.chip:hover { background: var(--surface-2); }
.chip:focus-visible { outline: none; box-shadow: var(--ring); }
.chip.less { padding: 0 var(--space-2); color: var(--text-dim); }
.name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.time { color: var(--text-faint); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.item { display: flex; align-items: center; }
.more {
  display: grid; place-items: center; width: 26px; height: 26px; margin-left: 2px; border: 0; border-radius: var(--radius-full);
  background: transparent; color: var(--text-dim); cursor: pointer;
}
.more:hover { background: var(--surface-2); color: var(--text); }
.more:focus-visible { outline: none; box-shadow: var(--ring); }
.wait {
  display: inline-flex; flex: none; align-items: center; gap: var(--space-1); height: 26px; margin-left: auto; padding: 0 var(--space-2); border: 1px dashed var(--border);
  border-radius: var(--radius-full); background: transparent; color: var(--text-dim); font-size: var(--text-xs); white-space: nowrap; cursor: pointer;
}
.wait:hover { background: var(--surface-2); color: var(--text); }
.wait:focus-visible { outline: none; box-shadow: var(--ring); }
.wait.on { border-style: solid; border-color: var(--accent); background: var(--accent-soft, var(--surface-2)); color: var(--text); }
.menu { display: grid; gap: var(--space-2); width: min(300px, calc(100vw - 32px)); padding: var(--space-3); }
.menu-title { display: flex; align-items: center; gap: var(--space-2); margin: 0; font-weight: var(--weight-medium); }
.menu-status { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.menu > :deep(.ui-button) { justify-self: start; }
</style>
