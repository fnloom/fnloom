<script setup lang="ts">
/**
 * Make a task repeat (`tasks/repeat_set`): on the calendar (every day, some weekdays, or a day of the month, at a time;
 * the person approves the schedule) or some days after the last one is done, with a condition in words if wanted. A
 * new repeat is skipped, and noted, while the last one is still open. `v-model:open`; the template is the task's own.
 */
import { computed, ref, watch } from 'vue';
import { useTasks } from '../context.ts';
import { NEW_REPEAT, repeatArgs, repeatProblem, repeatWords, WEEKDAYS, type RepeatDraft } from '../logic/repeat.ts';

const props = defineProps<{ template: Record<string, unknown>; name: string }>();
const open = defineModel<boolean>('open', { required: true });
const tasks = useTasks();
const { Dialog, Select, Input, Button } = tasks.host.components;
const draft = ref<RepeatDraft>({ ...NEW_REPEAT });
watch(open, (now) => { if (now) { draft.value = { ...NEW_REPEAT }; } });
const set = (patch: Partial<RepeatDraft>) => { draft.value = { ...draft.value, ...patch }; };
const anchors = [{ value: 'calendar', label: 'On the calendar' }, { value: 'after-done', label: 'After the last one is done' }];
const everies = [{ value: 'day', label: 'Every day' }, { value: 'weekdays', label: 'On some days of the week' }, { value: 'month', label: 'On a day of the month' }];
/** An input's value from its event. */
const valueOf = (event: Event): string | undefined => (event.target instanceof HTMLInputElement ? event.target.value : undefined);
const problem = computed(() => repeatProblem(draft.value));
const toggleDay = (day: number) => { set({ weekdays: draft.value.weekdays.includes(day) ? draft.value.weekdays.filter((d) => d !== day) : [...draft.value.weekdays, day] }); };

async function save(): Promise<void> {
  const outcome = await tasks.actions.run('tasks/repeat_set', repeatArgs(props.template, draft.value), `${props.name} repeats`);
  if (outcome.ok) { open.value = false; }
  tasks.changed();
}
</script>

<template>
  <component :is="Dialog" v-model:open="open" :title="`Repeat ${name}`" data-testid="repeat-dialog">
    <div class="form">
      <component :is="Select" :model-value="draft.anchor" :options="anchors" label="Make the next one" @update:model-value="(v: string) => set({ anchor: v === 'after-done' ? 'after-done' : 'calendar' })" />
      <template v-if="draft.anchor === 'calendar'">
        <component :is="Select" :model-value="draft.every" :options="everies" label="When" @update:model-value="(v: string) => set({ every: v === 'day' ? 'day' : v === 'month' ? 'month' : 'weekdays' })" />
        <div v-if="draft.every === 'weekdays'" class="days" role="group" aria-label="Days of the week">
          <button v-for="(day, i) in WEEKDAYS" :key="day" type="button" class="chip" :aria-pressed="draft.weekdays.includes(i)" @click="toggleDay(i)">{{ day }}</button>
        </div>
        <component :is="Input" v-if="draft.every === 'month'" :model-value="String(draft.dayOfMonth)" type="number" label="Day of the month" @update:model-value="(v: string) => set({ dayOfMonth: Number(v) })" />
        <label class="field">At<input type="time" :value="draft.time" @change="(e) => set({ time: valueOf(e) ?? draft.time })"></label>
      </template>
      <component :is="Input" v-else :model-value="String(draft.days)" type="number" label="Days after the last one is done" @update:model-value="(v: string) => set({ days: Number(v) })" />
      <component :is="Input" :model-value="draft.condition" label="Only when (optional)" placeholder="only on school days" hint="In plain words; it is checked each time." @update:model-value="(v: string) => set({ condition: v })" />
      <p class="summary">{{ problem ?? repeatWords(draft) }}<template v-if="!problem">. A new one is skipped while the last is still open.</template></p>
    </div>
    <template #footer>
      <component :is="Button" variant="ghost" @click="open = false">Cancel</component>
      <component :is="Button" variant="primary" :disabled="problem !== undefined" data-testid="repeat-save" @click="save">Repeat it</component>
    </template>
  </component>
</template>

<style scoped>
.form { display: grid; gap: var(--space-3); }
.days { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.chip { padding: 4px 10px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--surface); color: var(--text); font: inherit; font-size: var(--text-sm); cursor: pointer; }
.chip[aria-pressed='true'] { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.field { display: grid; gap: 4px; font-size: var(--text-sm); color: var(--text-dim); }
.field input { justify-self: start; padding: 6px 8px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); font: inherit; }
.summary { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
