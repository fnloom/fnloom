<script setup lang="ts">
/**
 * A subagent on its `hub/subagent` card: its limits (time, spend, steps) and what it has used of them, live while it
 * works (steps, model calls, spend, time) and the models its agent called, with quick raises ("+10 min", "+$1") that it goes on with at once; "Open"
 * opens its chat in the chat view. When it stopped at a limit it says which and offers to carry on with more
 * (`LimitNotice`); one that stopped otherwise (an error, the person) gets Continue. Its answer still goes back to the
 * chat that started it.
 */
import { durationWords, effectiveLimits, isSettled, LIMITS_DEFAULT, limitValueText, type LimitKind, type SubagentView } from '@fnloom/core';
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../../app/routes.ts';
import { useStoresIfAny } from '../../../state/stores.ts';
import { UiButton } from '../../../ui/index.ts';
import { bumpLabel, envSettingOf, limitFromText, mayChangeLimit, withCeiling, type LimitChoice } from '../../logic/limits.ts';
import type { RunView } from '../../logic/runs.ts';
import LimitNotice from './LimitNotice.vue';
import ModelName from '../ModelName.vue';

const props = withDefaults(defineProps<{ run: Pick<RunView, 'id' | 'status'> & Partial<Pick<RunView, 'progress'>>; now: number; /** Offer Open (not in its own chat). */ openable?: boolean }>(), { openable: true });
const stores = useStoresIfAny();
const view = shallowRef<SubagentView | undefined>(undefined);
const admin = computed(() => stores?.session.user.value?.role === 'admin');

/** How often a working subagent's card reads it again (its progress events read it at once too). */
const POLL = 5_000;
let timer: ReturnType<typeof setInterval> | undefined;

async function load(): Promise<void> {
  if (stores === undefined) { return; }
  view.value = await stores.limits.subagent({ run: props.run.id });
}

onMounted(() => {
  void load();
  timer = setInterval(() => { if (view.value === undefined || view.value.working || !isSettled(props.run.status)) { void load(); } }, POLL);
});
onBeforeUnmount(() => { if (timer !== undefined) { clearInterval(timer); } });
// its progress and status move: read it again
watch(() => [props.run.status, props.run.progress], () => { void load(); });

const limitsLine = computed(() => {
  const limits = view.value?.limits;
  if (limits === undefined) { return ''; }
  // each with where it comes from: asked for, the hub's default (its env var), an admin ceiling, raised
  const from = limits.from ?? {};
  return [
    `up to ${limitFromText(limits.timeout, 'ms', from.time, envSettingOf('subagent', 'time'))}`,
    `up to ${limitFromText(limits.maxSpend, 'usd', from.cost, envSettingOf('subagent', 'cost'))}`,
    limits.maxSteps === undefined ? 'no step limit' : limitFromText(limits.maxSteps, 'steps', from.steps),
    ...(limits.maxTokens === undefined ? [] : [limitFromText(limits.maxTokens, 'tokens', from.tokens)]),
    ...(limits.maxCalls === undefined ? [] : [limitFromText(limits.maxCalls, 'calls', from.calls)]),
  ].join(' · ');
});
const usedLine = computed(() => {
  const v = view.value;
  if (v === undefined) { return ''; }
  const time = v.working ? Math.max(0, props.now - v.startedAt) : v.used.time;
  return [limitValueText(v.used.steps, 'steps'), `${String(v.used.calls)} model call${v.used.calls === 1 ? '' : 's'}`, limitValueText(v.used.cost, 'usd'), durationWords(time)].join(' · ');
});
/** The models its agent called (none when the hub hides model names from the person). */
const models = computed(() => (view.value?.models ?? []).filter((use) => use.model !== ''));
const left = computed(() => {
  const ends = view.value?.endsAt;
  return ends === undefined ? '' : `${durationWords(Math.max(0, ends - props.now))} left`;
});
/** The limit it stopped at, with the most this person may raise it to. */
const stopped = computed(() => (view.value?.stopped === undefined ? undefined : withCeiling(view.value.stopped, stores?.limits.effective.value ?? effectiveLimits(LIMITS_DEFAULT), admin.value)));
const mayChange = computed(() => stopped.value === undefined || mayChangeLimit(stopped.value, { admin: admin.value, sends: true }));
const busy = computed(() => stores?.limits.changing.busy.value === true);

async function change(kind: LimitKind, value: number, carryOn: boolean): Promise<void> {
  if (stores === undefined) { return; }
  const outcome = await stores.limits.change({ kind, value, for: 'once', run: props.run.id, carryOn });
  if (outcome.ok) { stores.toasts.ok(outcome.value.message); void load(); } else { stores.toasts.error("Couldn't change the limit", stores.limits.changing.problem.value); }
}

/** A quick raise while it works: ten more minutes, a dollar more, half again as many steps. */
function raise(kind: 'subagent-time' | 'subagent-cost' | 'subagent-steps'): void {
  const limits = view.value?.limits;
  if (limits === undefined) { return; }
  const value = kind === 'subagent-time' ? limits.timeout + 600_000 : kind === 'subagent-cost' ? limits.maxSpend + 1 : (limits.maxSteps ?? 0) + Math.max(10, Math.ceil((limits.maxSteps ?? 0) / 2));
  void change(kind, value, false);
}

function apply(choice: LimitChoice): void {
  if (stopped.value !== undefined) { void change(stopped.value.kind, choice.value, choice.carryOn); }
}

/** Carry on one that stopped without a limit (an error, the person stopped it): its time again, from now. */
function carryOn(): void {
  const limits = view.value?.limits;
  if (limits !== undefined) { void change('subagent-time', limits.timeout, true); }
}

async function request(): Promise<void> {
  if (stores === undefined || stopped.value === undefined) { return; }
  const outcome = await stores.limits.request(stopped.value);
  if (outcome.ok) { stores.toasts.ok('Asked for more'); }
}
</script>

<template>
  <section v-if="view" class="subagent" data-testid="subagent-panel" :data-working="view.working ? 'yes' : 'no'">
    <p class="facts"><span class="dim">Limits</span> <span data-testid="subagent-limits">{{ limitsLine }}</span></p>
    <p class="facts"><span class="dim">Used</span> <span data-testid="subagent-used">{{ usedLine }}</span><span v-if="left" class="left" data-testid="subagent-left"> · {{ left }}</span></p>
    <p v-if="models.length > 0" class="facts"><span class="dim">Model</span> <span data-testid="subagent-models"><template v-for="(use, i) in models" :key="`${use.provider}/${use.model}/${use.routedTo ?? ''}`">{{ i > 0 ? ', ' : '' }}<ModelName :model="use.model" :provider="use.provider" :routed-to="use.routedTo" /></template></span></p>
    <LimitNotice v-if="stopped && !view.working" :limit="stopped" :may-change="mayChange" :admin="admin" :busy="busy" compact @apply="apply" @request="request" />
    <p v-else-if="view.reason && !view.working" class="reason" data-testid="subagent-reason">{{ view.reason }}</p>
    <div class="ops">
      <template v-if="view.working">
        <UiButton size="sm" variant="ghost" icon="plus" :disabled="busy" data-testid="subagent-more-time" @click="raise('subagent-time')">{{ bumpLabel('ms', 600_000) }}</UiButton>
        <UiButton size="sm" variant="ghost" icon="plus" :disabled="busy" data-testid="subagent-more-money" @click="raise('subagent-cost')">{{ bumpLabel('usd', 1) }}</UiButton>
        <UiButton v-if="view.limits.maxSteps !== undefined" size="sm" variant="ghost" icon="plus" :disabled="busy" data-testid="subagent-more-steps" @click="raise('subagent-steps')">More steps</UiButton>
      </template>
      <UiButton v-else-if="view.resumable && !stopped" size="sm" variant="primary" icon="play" :disabled="busy" data-testid="subagent-continue" @click="carryOn">Continue</UiButton>
      <RouterLink v-if="openable" class="open" :to="links.session(view.session)" data-testid="subagent-open">Open</RouterLink>
    </div>
  </section>
</template>

<style scoped>
.subagent { display: grid; gap: var(--space-1); min-width: 0; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); font-size: var(--text-sm); }
.facts { margin: 0; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.dim { color: var(--text-faint); margin-right: var(--space-1); }
.left { color: var(--text-dim); }
.reason { margin: 0; color: var(--text-dim); overflow-wrap: anywhere; }
.ops { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.open { margin-left: auto; color: var(--accent); font-size: var(--text-sm); font-weight: var(--weight-medium); }
</style>
