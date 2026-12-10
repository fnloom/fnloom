<script setup lang="ts">
/**
 * A chat's turn limits in the status bar: how long a turn may run, what it may spend and how many steps it may take.
 * While a turn runs and has used 80% of its time or spend, the chip turns to a warning ("8 of 10 min") with a quick
 * raise ("+10 min", "+$1") that the turn goes on with. Clicking it opens this chat's limits from now on (each held to
 * a ceiling an admin set, for anyone but an admin; none out of the box), saved as the chat's own. Each limit says
 * where it comes from ("10 min (default, FNLOOM_TURN_TIME)", "set for this chat") and each field its ceiling.
 */
import { durationWords, limitValueText, type LimitTriple, type ResolvedLimits } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { UiButton, UiDialog, UiIcon, UiInput } from '../../../ui/index.ts';
import { ceilingText, envSettingOf, limitFromText } from '../../logic/limits.ts';

const props = withDefaults(defineProps<{
  /** The limits a turn here gets (the chat's own, else the hub's and the budgets'). */
  limits: ResolvedLimits['turn'] | undefined;
  /** Where each comes from (the env vars' defaults, a budget, the chat's own...). */
  from?: ResolvedLimits['turnFrom'] | undefined;
  /** Whose env vars the defaults are: a chat's turn's, or (in a subagent's chat) a subagent's. */
  envOf?: 'turn' | 'subagent';
  /** The agent's own step limit, when the chat sets none. */
  agentSteps?: number | undefined;
  /** A turn is running: since when, and what it has spent so far. */
  running: boolean;
  startedAt?: number | undefined;
  spent?: number;
  /** The steps the running turn has taken so far. */
  steps?: number;
  now: number;
  /** The most a person may set (the ceilings an admin set; none out of the box); none for an admin. */
  ceilings?: LimitTriple | undefined;
  compact?: boolean;
  busy?: boolean;
  /** The limits can be kept for the chat from now on (not in a subagent's chat, whose limits are its own). */
  keepable?: boolean;
  /** The person may change them (the chat's owner, or an admin); others see them and who can. */
  mayChange?: boolean;
}>(), { keepable: true, mayChange: true, agentSteps: undefined, from: undefined, envOf: 'turn', startedAt: undefined, spent: 0, steps: 0, ceilings: undefined, compact: false, busy: false });

const emit = defineEmits<{ raise: [kind: 'turn-time' | 'turn-cost' | 'turn-steps', value: number, scope: 'once' | 'always'] }>();

/** A running turn's share of its time and spend that turns the chip to a warning. */
const WARN_AT = 0.8;

const used = computed(() => (props.running && props.startedAt !== undefined ? Math.max(0, props.now - props.startedAt) : 0));
const timeShare = computed(() => (props.limits === undefined || props.limits.time <= 0 ? 0 : used.value / props.limits.time));
const costShare = computed(() => (props.limits === undefined || props.limits.cost <= 0 ? 0 : props.spent / props.limits.cost));
const steps = computed(() => props.limits?.steps ?? props.agentSteps);
const stepShare = computed(() => (steps.value === undefined || steps.value <= 0 ? 0 : props.steps / steps.value));
const warn = computed<'time' | 'cost' | 'steps' | undefined>(() => {
  if (!props.running) { return undefined; }
  if (timeShare.value >= WARN_AT) { return 'time'; }
  if (costShare.value >= WARN_AT) { return 'cost'; }
  return stepShare.value >= WARN_AT ? 'steps' : undefined;
});
/** Each limit with where it comes from: "10 min (default, FNLOOM_TURN_TIME) · $0.50 (default, FNLOOM_TURN_COST) · 24 steps (the agent's own)". */
const timeText = computed(() => (props.limits === undefined ? '' : limitFromText(props.limits.time, 'ms', props.from?.time, envSettingOf(props.envOf, 'time'))));
const costText = computed(() => (props.limits === undefined ? '' : limitFromText(props.limits.cost, 'usd', props.from?.cost, envSettingOf(props.envOf, 'cost'))));
const stepsText = computed(() => (steps.value === undefined ? 'no step limit' : limitFromText(steps.value, 'steps', props.limits?.steps === undefined ? 'agent' : props.from?.steps)));
const summary = computed(() => (props.limits === undefined ? '' : [timeText.value, costText.value, stepsText.value].join(' · ')));
const label = computed(() => {
  if (props.limits === undefined) { return ''; }
  if (warn.value === 'time') { return `${String(Math.floor(used.value / 60_000))} of ${durationWords(props.limits.time)}`; }
  if (warn.value === 'cost') { return `${limitValueText(props.spent, 'usd')} of ${limitValueText(props.limits.cost, 'usd')}`; }
  if (warn.value === 'steps') { return `${String(props.steps)} of ${limitValueText(steps.value ?? 0, 'steps')}`; }
  return durationWords(props.limits.time);
});

/** A quick raise while it runs: ten more minutes, or a dollar more. */
function bump(): void {
  if (props.limits === undefined || warn.value === undefined || !props.mayChange) { return; }
  if (warn.value === 'time') { emit('raise', 'turn-time', props.limits.time + 600_000, 'once'); return; }
  if (warn.value === 'cost') { emit('raise', 'turn-cost', props.limits.cost + 1, 'once'); return; }
  const now = steps.value ?? 0;
  emit('raise', 'turn-steps', now + Math.max(10, Math.ceil(now / 2)), 'once');
}

// ── this chat's limits from now on ───────────────────────────────────────────

const open = ref(false);
const minutes = ref('');
const dollars = ref('');
const stepCount = ref('');
watch(open, (now) => {
  if (!now || props.limits === undefined) { return; }
  minutes.value = String(Math.round(props.limits.time / 60_000));
  dollars.value = String(props.limits.cost);
  stepCount.value = steps.value === undefined ? '' : String(steps.value);
});

function parsed(text: string, max: number | undefined): number | undefined {
  const value = Number(text);
  return text.trim() === '' || !Number.isFinite(value) || value <= 0 || (max !== undefined && value > max) ? undefined : value;
}
const time = computed(() => parsed(minutes.value, props.ceilings?.time === undefined ? undefined : props.ceilings.time / 60_000));
const cost = computed(() => parsed(dollars.value, props.ceilings?.cost));
const stepValue = computed(() => (stepCount.value.trim() === '' ? undefined : parsed(stepCount.value, props.ceilings?.steps)));
const valid = computed(() => time.value !== undefined && cost.value !== undefined && (stepCount.value.trim() === '' || stepValue.value !== undefined));

function save(): void {
  if (!valid.value || props.limits === undefined || time.value === undefined || cost.value === undefined) { return; }
  const scope = props.keepable ? 'always' : 'once';
  if (time.value * 60_000 !== props.limits.time) { emit('raise', 'turn-time', Math.round(time.value * 60_000), scope); }
  if (cost.value !== props.limits.cost) { emit('raise', 'turn-cost', cost.value, scope); }
  if (stepValue.value !== undefined && stepValue.value !== steps.value) { emit('raise', 'turn-steps', Math.round(stepValue.value), scope); }
  open.value = false;
}
</script>

<template>
  <span v-if="limits" class="limits" :class="{ warn: warn !== undefined }" data-testid="turn-limits">
    <button type="button" class="item" :disabled="!mayChange" :title="!mayChange ? `Each turn here may take ${summary}. The chat's owner or an admin can change it.` : warn === undefined ? `Each turn here may take ${summary}. Change it for this chat.` : `This turn has used most of its ${warn === 'time' ? 'time' : warn === 'cost' ? 'spending' : 'steps'} (${summary})`" data-testid="turn-limits-open" @click="open = true">
      <UiIcon :name="warn === undefined ? 'clock' : 'warning'" :size="14" />
      <span v-if="!compact || warn !== undefined" class="text">{{ label }}</span>
    </button>
    <UiButton v-if="warn !== undefined && mayChange" size="sm" variant="ghost" :disabled="busy" data-testid="turn-limits-bump" @click="bump">{{ warn === 'time' ? '+10 min' : warn === 'cost' ? '+$1' : 'More steps' }}</UiButton>
    <UiDialog
      v-model:open="open" :title="keepable ? 'This chat\'s turn limits' : 'This subagent\'s limits'" width="420px"
      :description="keepable ? 'How long each message\'s turn may run, what it may spend and how many steps it may take, from now on.' : 'How long it may work, what it may spend and how many steps it may take.'"
    >
      <div class="form" data-testid="turn-limits-dialog">
        <UiInput v-model="minutes" type="number" label="Time (minutes)" :hint="`Now ${timeText}; ${ceilingText(ceilings?.time, 'ms')}`" :error="minutes !== '' && time === undefined ? 'Give a number in range.' : ''" data-testid="turn-limits-time" />
        <UiInput v-model="dollars" type="number" label="Spending ($)" :hint="`Now ${costText}; ${ceilingText(ceilings?.cost, 'usd')}`" :error="dollars !== '' && cost === undefined ? 'Give a number in range.' : ''" data-testid="turn-limits-cost" />
        <UiInput v-model="stepCount" type="number" label="Steps" :hint="`Now ${stepsText}; ${ceilingText(ceilings?.steps, 'steps')}`" :error="stepCount !== '' && stepValue === undefined ? 'Give a number in range.' : ''" data-testid="turn-limits-steps" />
      </div>
      <template #footer>
        <UiButton variant="ghost" @click="open = false">Cancel</UiButton>
        <UiButton variant="primary" :disabled="!valid || busy" data-testid="turn-limits-save" @click="save">{{ keepable ? 'Save for this chat' : 'Save' }}</UiButton>
      </template>
    </UiDialog>
  </span>
</template>

<style scoped>
.limits { display: inline-flex; flex: none; align-items: center; gap: 2px; }
.item {
  display: inline-flex; align-items: center; gap: 6px; min-width: 24px; height: 28px; padding: 0 var(--space-2); border: 0; border-radius: var(--radius-full);
  background: transparent; color: var(--text-faint); font-size: var(--text-xs); white-space: nowrap; font-variant-numeric: tabular-nums;
}
.item:hover { background: var(--surface-2); color: var(--text-dim); }
.item:focus-visible { outline: none; box-shadow: var(--ring); }
.warn .item { color: var(--warn); }
.text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.form { display: grid; gap: var(--space-3); }
</style>
