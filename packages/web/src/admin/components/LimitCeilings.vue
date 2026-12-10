<script setup lang="ts">
/**
 * Admin → Models → Budgets → Turns and subagents: how far a person may raise a chat's turn limits (time, spending, steps), and for
 * subagents what they get when their caller says nothing and the most a caller may give one (`LimitSettings`). The
 * subagent tool reads these each time it starts one and states them to the model; a limit asked over a ceiling is
 * lowered to it, and the caller is told.
 */
import { LIMITS_DEFAULT, type LimitSettings, type LimitTriple } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { useStores } from '../../state/stores.ts';
import { UiButton, UiInput } from '../../ui/index.ts';

const { limits, toasts } = useStores();

/** One row of the form: minutes, dollars and steps as typed. */
interface Row { minutes: string; dollars: string; steps: string; tokens: string; calls: string }

const rows = ref<{ turn: Row; defaults: Row; ceilings: Row }>({ turn: rowOf(LIMITS_DEFAULT.turn.ceilings), defaults: rowOf(LIMITS_DEFAULT.subagent.defaults), ceilings: rowOf(LIMITS_DEFAULT.subagent.ceilings) });

function rowOf(triple: LimitTriple): Row {
  const text = (value: number | undefined): string => (value === undefined ? '' : String(value));
  return { minutes: String(Math.round(triple.time / 60_000)), dollars: String(triple.cost), steps: text(triple.steps), tokens: text(triple.tokens), calls: text(triple.calls) };
}

function tripleOf(row: Row): LimitTriple | undefined {
  const minutes = Number(row.minutes);
  const dollars = Number(row.dollars);
  const whole = (text: string): number | undefined | false => {
    if (text.trim() === '') { return undefined; }
    const value = Number(text);
    return value >= 1 && Number.isInteger(value) ? value : false;
  };
  const steps = whole(row.steps);
  const tokens = whole(row.tokens);
  const calls = whole(row.calls);
  if (!(minutes >= 1) || !(dollars > 0) || steps === false || tokens === false || calls === false) { return undefined; }
  return { time: Math.round(minutes * 60_000), cost: dollars, ...(steps === undefined ? {} : { steps }), ...(tokens === undefined ? {} : { tokens }), ...(calls === undefined ? {} : { calls }) };
}

const value = computed<LimitSettings | undefined>(() => {
  const turn = tripleOf(rows.value.turn);
  const defaults = tripleOf(rows.value.defaults);
  const ceilings = tripleOf(rows.value.ceilings);
  return turn === undefined || defaults === undefined || ceilings === undefined ? undefined : { turn: { ceilings: turn }, subagent: { defaults, ceilings } };
});

watch(() => limits.view.value, (view) => {
  if (view === undefined) { return; }
  rows.value = { turn: rowOf(view.value.turn.ceilings), defaults: rowOf(view.value.subagent.defaults), ceilings: rowOf(view.value.subagent.ceilings) };
}, { immediate: true });
onMounted(() => { void limits.load(); });

async function save(): Promise<void> {
  if (value.value === undefined) { return; }
  const outcome = await limits.set(value.value);
  if (outcome.ok) { toasts.ok('Limits saved'); } else { toasts.error("Couldn't save the limits", limits.saving.problem.value); }
}

const sections = [
  { key: 'turn', title: 'A chat\'s turn: the most a person may raise it to', hint: 'People raise their own chat\'s turn time, spending and steps up to these; admins may go past them.', stepsHint: 'Steps per turn' },
  { key: 'defaults', title: 'A subagent: what it gets by default', hint: 'When the agent that starts it gives no limit. Leave steps empty for no step limit: time and spending bound it.', stepsHint: 'Steps (empty: none)' },
  { key: 'ceilings', title: 'A subagent: the most it may be given', hint: 'A limit asked over these is lowered to them, and the agent is told. Size them for real work: hours and dollars, hundreds of steps.', stepsHint: 'Steps (empty: no ceiling)' },
] as const;
</script>

<template>
  <section class="ceilings" data-testid="limit-ceilings">
    <div v-for="section in sections" :key="section.key" class="group">
      <h3 class="title">{{ section.title }}</h3>
      <p class="hint">{{ section.hint }}</p>
      <div class="fields">
        <UiInput v-model="rows[section.key].minutes" type="number" label="Time (minutes)" :data-testid="`ceiling-${section.key}-time`" />
        <UiInput v-model="rows[section.key].dollars" type="number" label="Spending ($)" :data-testid="`ceiling-${section.key}-cost`" />
        <UiInput v-model="rows[section.key].steps" type="number" :label="section.stepsHint" :data-testid="`ceiling-${section.key}-steps`" />
        <template v-if="section.key !== 'turn'">
          <UiInput v-model="rows[section.key].tokens" type="number" label="Tokens (empty: none)" :data-testid="`ceiling-${section.key}-tokens`" />
          <UiInput v-model="rows[section.key].calls" type="number" label="Model calls (empty: none)" :data-testid="`ceiling-${section.key}-calls`" />
        </template>
      </div>
    </div>
    <div class="actions">
      <span v-if="value === undefined" class="problem" role="alert">Give each time in whole minutes, each spending above zero, and steps as a whole number or empty.</span>
      <UiButton variant="primary" :disabled="value === undefined || limits.saving.busy.value" data-testid="ceilings-save" @click="save">Save limits</UiButton>
    </div>
  </section>
</template>

<style scoped>
.ceilings { display: grid; gap: var(--space-5); max-width: 720px; }
.group { display: grid; gap: var(--space-2); }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-medium); }
.hint { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: var(--space-3); }
.actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-3); }
.problem { color: var(--danger); font-size: var(--text-sm); }
</style>
