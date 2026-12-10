<script setup lang="ts">
/**
 * Admin → Models → Budgets → Turns and subagents: every limit that applies now, with where it comes from (each default with its
 * env var and value, each ceiling "none" unless set), and the form that sets them (`LimitSettings`). Out of the box
 * there is no ceiling: an admin may set one (24 h, say), and then a person raises a chat's turn limits or a
 * subagent's only up to it, and a limit an agent asks for over it is lowered to it (the agent is told). Subagent
 * defaults left empty are the env vars' (`FNLOOM_SUBAGENT_TIME`, `FNLOOM_SUBAGENT_COST`); the subagent tool reads
 * these each time it starts one and states them to the model.
 */
import { effectiveLimitText, LIMIT_FIELDS, limitFieldUnit, LIMITS_DEFAULT, LIMITS_VERSION, type EffectiveSet, type LimitField, type LimitSettings, type LimitTriple } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { useStores } from '../../state/stores.ts';
import { UiButton, UiInput } from '../../ui/index.ts';

const { limits, toasts } = useStores();

/** One row of the form as typed: minutes, dollars, steps, tokens, calls; empty is unset. */
type Row = Record<LimitField, string>;
type Key = 'turn' | 'defaults' | 'ceilings';

const rows = ref<Record<Key, Row>>({ turn: rowOf(LIMITS_DEFAULT.turn.ceilings), defaults: rowOf(LIMITS_DEFAULT.subagent.defaults), ceilings: rowOf(LIMITS_DEFAULT.subagent.ceilings) });

function rowOf(triple: LimitTriple): Row {
  const text = (value: number | undefined): string => (value === undefined ? '' : String(value));
  return { time: triple.time === undefined ? '' : String(Math.round(triple.time / 60_000)), cost: text(triple.cost), steps: text(triple.steps), tokens: text(triple.tokens), calls: text(triple.calls) };
}

/** A row's values; undefined when one isn't valid. Empty fields are unset (no ceiling, or the hub's default). */
function tripleOf(row: Row): LimitTriple | undefined {
  const out: LimitTriple = {};
  for (const field of LIMIT_FIELDS) {
    const text = row[field].trim();
    if (text === '') { continue; }
    const value = Number(text);
    if (field === 'cost') {
      if (!(value > 0)) { return undefined; }
      out.cost = value;
    } else if (field === 'time') {
      if (!(value >= 1)) { return undefined; }
      out.time = Math.round(value * 60_000);
    } else {
      if (!(value >= 1 && Number.isInteger(value))) { return undefined; }
      out[field] = value;
    }
  }
  return out;
}

const value = computed<LimitSettings | undefined>(() => {
  const turn = tripleOf(rows.value.turn);
  const defaults = tripleOf(rows.value.defaults);
  const ceilings = tripleOf(rows.value.ceilings);
  return turn === undefined || defaults === undefined || ceilings === undefined ? undefined : { version: LIMITS_VERSION, turn: { ceilings: turn }, subagent: { defaults, ceilings } };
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

const NAMES: Readonly<Record<LimitField, string>> = { time: 'Time', cost: 'Spending', steps: 'Steps', tokens: 'Tokens', calls: 'Model calls' };
const LABELS: Readonly<Record<LimitField, string>> = { time: 'Time (minutes)', cost: 'Spending ($)', steps: 'Steps', tokens: 'Tokens', calls: 'Model calls' };

/** What applies now, one line per limit: "Time: 30 min (default, FNLOOM_SUBAGENT_TIME)", "Time ceiling: none". */
interface Line { readonly name: string; readonly text: string; readonly key: string }
function lines(set: EffectiveSet, fields: readonly LimitField[], ceiling: boolean, prefix: string): Line[] {
  return fields.map((field) => ({
    key: `${prefix}-${field}`,
    name: ceiling ? `${NAMES[field]} ceiling` : `${NAMES[field]} by default`,
    text: set[field].value === undefined ? (ceiling ? 'none' : field === 'steps' ? 'no step limit' : 'no limit') : effectiveLimitText(set[field], limitFieldUnit(field), ceiling),
  }));
}
const TURN_FIELDS: readonly LimitField[] = ['time', 'cost', 'steps'];
const inForce = computed(() => {
  const effective = limits.effective.value;
  return [
    { title: "A chat's turn", lines: [...lines(effective.turn.defaults, ['time', 'cost'], false, 'turn-default'), ...lines(effective.turn.ceilings, TURN_FIELDS, true, 'turn-ceiling')] },
    { title: 'A subagent', lines: [...lines(effective.subagent.defaults, LIMIT_FIELDS, false, 'subagent-default'), ...lines(effective.subagent.ceilings, LIMIT_FIELDS, true, 'subagent-ceiling')] },
  ];
});

/** A field's placeholder: what applies when it is left empty. */
function placeholder(key: Key, field: LimitField): string {
  if (key !== 'defaults') { return 'none'; }
  const set = limits.effective.value.subagent.defaults[field];
  if (set.from !== 'env' || set.value === undefined) { return 'none'; }
  return field === 'time' ? `${String(Math.round(set.value / 60_000))} (${set.setting ?? 'default'})` : `${String(set.value)} (${set.setting ?? 'default'})`;
}

const sections = [
  { key: 'turn', title: 'A chat\'s turn: the most a person may raise it to', hint: 'Empty: no ceiling. People raise their own chat\'s turn time, spending and steps up to what you set here; admins may go past it. A turn\'s own defaults are FNLOOM_TURN_TIME and FNLOOM_TURN_COST, or a per-turn budget.', fields: TURN_FIELDS },
  { key: 'defaults', title: 'A subagent: what it gets by default', hint: 'When the agent that starts it gives no limit. Empty: the env var\'s default (shown greyed), or no limit for steps, tokens and calls.', fields: LIMIT_FIELDS },
  { key: 'ceilings', title: 'A subagent: the most it may be given', hint: 'Empty: no ceiling, so it gets what is asked for. A limit asked over what you set is lowered to it, and the agent is told.', fields: LIMIT_FIELDS },
] as const;
</script>

<template>
  <section class="ceilings" data-testid="limit-ceilings">
    <div class="group in-force" data-testid="limits-in-force">
      <h3 class="title">What applies now</h3>
      <div v-for="part in inForce" :key="part.title" class="part">
        <h4 class="sub">{{ part.title }}</h4>
        <dl class="list">
          <template v-for="line in part.lines" :key="line.key">
            <dt>{{ line.name }}</dt>
            <dd :data-testid="`in-force-${line.key}`">{{ line.text }}</dd>
          </template>
        </dl>
      </div>
    </div>
    <div v-for="section in sections" :key="section.key" class="group">
      <h3 class="title">{{ section.title }}</h3>
      <p class="hint">{{ section.hint }}</p>
      <div class="fields">
        <UiInput
          v-for="field in section.fields" :key="field" v-model="rows[section.key][field]" type="number" :label="LABELS[field]" :placeholder="placeholder(section.key, field)"
          :data-testid="`ceiling-${section.key}-${field}`"
        />
      </div>
    </div>
    <div class="actions">
      <span v-if="value === undefined" class="problem" role="alert">Give each time in minutes, each spending above zero, and steps, tokens and calls as whole numbers, or leave them empty.</span>
      <UiButton variant="primary" :disabled="value === undefined || limits.saving.busy.value" data-testid="ceilings-save" @click="save">Save limits</UiButton>
    </div>
  </section>
</template>

<style scoped>
.ceilings { display: grid; gap: var(--space-5); max-width: 720px; }
.group { display: grid; gap: var(--space-2); }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-medium); }
.sub { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-medium); color: var(--text-dim); }
.part { display: grid; gap: var(--space-1); }
.list { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-1) var(--space-3); margin: 0; font-size: var(--text-sm); }
.list dt { color: var(--text-dim); }
.list dd { margin: 0; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.hint { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: var(--space-3); }
.actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-3); }
.problem { color: var(--danger); font-size: var(--text-sm); }
</style>
