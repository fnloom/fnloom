<script setup lang="ts">
/**
 * Make a task, or change one (`edit`): its name and details, board, type, categories, priority, who it is for, its
 * executor, estimate (with Suggest, from similar finished tasks), dates, and its type's own fields (text, number,
 * yes/no, date or a choice, as the type declares them, required ones marked). A new task may go under a parent and
 * wait for other tasks, picked with the app's record picker. Making runs `tasks/create`; changing runs `tasks/update`
 * with the version read, so a change someone made meanwhile is refused rather than overwritten.
 */
import { computed, ref, watch } from 'vue';
import { PRIORITIES, type Assignee, type FieldDef, type TaskValue } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { assigneeLabel, durationWords } from '../logic/format.ts';
import { readTasks } from '../state.ts';
import { NEW_REPEAT, repeatArgs, repeatProblem, repeatWords, WEEKDAYS, type RepeatDraft } from '../logic/repeat.ts';
import AssignDialog from './AssignDialog.vue';

const props = defineProps<{ edit?: { id: string; version: number; task: TaskValue } | undefined; board?: string | undefined; parent?: string | undefined }>();
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ made: [id: string] }>();
const tasks = useTasks();
const { host, setup, me, actions } = tasks;
const { Dialog, Input, Textarea, Select, Button, RecordPicker } = host.components;

const HOUR = 3_600_000;
const name = ref('');
const details = ref('');
const boardId = ref('');
const type = ref('');
const categories = ref<string[]>([]);
const priority = ref('normal');
const assignee = ref<Assignee | undefined>(undefined);
const executor = ref('');
const hours = ref('');
const cost = ref('');
const due = ref('');
const start = ref('');
const scheduled = ref('');
const parentPick = ref<readonly string[]>([]);
const blockedBy = ref<readonly string[]>([]);
const fields = ref<Record<string, string | boolean>>({});
const suggestion = ref('');
const assigning = ref(false);
const problem = ref('');
/** A new task may repeat instead: then `tasks/repeat_set` makes it (now, or when the schedule first fires). */
const repeats = ref(false);
const repeat = ref<RepeatDraft>({ ...NEW_REPEAT });
const setRepeat = (patch: Partial<RepeatDraft>) => { repeat.value = { ...repeat.value, ...patch }; };
const toggleDay = (day: number) => { setRepeat({ weekdays: repeat.value.weekdays.includes(day) ? repeat.value.weekdays.filter((d) => d !== day) : [...repeat.value.weekdays, day] }); };

const day = (d: Date | undefined) => { if (d === undefined) { return ''; } const p = (n: number) => String(n).padStart(2, '0'); return `${String(d.getFullYear())}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const minute = (d: Date | undefined) => { if (d === undefined) { return ''; } const p = (n: number) => String(n).padStart(2, '0'); return `${day(d)}T${p(d.getHours())}:${p(d.getMinutes())}`; };

watch(open, (now) => {
  if (!now) { return; }
  const t = props.edit?.task;
  name.value = t?.name ?? '';
  details.value = t?.details ?? '';
  const editable = setup.boards.value.filter((b) => b.role !== 'viewer');
  boardId.value = t?.board ?? props.board ?? editable[0]?.id ?? '';
  type.value = t?.type ?? setup.typeIdFor(setup.boards.value.find((b) => b.id === boardId.value)?.value.defaultType, boardId.value) ?? '';
  categories.value = [...(t?.categories ?? [])];
  priority.value = t?.priority ?? 'normal';
  assignee.value = t?.assignee;
  executor.value = t?.executor ?? '';
  hours.value = t?.estimate?.time === undefined ? '' : String(Math.round((t.estimate.time / HOUR) * 100) / 100);
  cost.value = t?.estimate?.cost === undefined ? '' : String(t.estimate.cost);
  due.value = day(t?.due);
  start.value = day(t?.start);
  scheduled.value = minute(t?.scheduled);
  parentPick.value = props.parent === undefined ? [] : [props.parent];
  blockedBy.value = [];
  fields.value = Object.fromEntries((t?.fields ?? []).map((f) => [f.field, typeof f.value === 'boolean' ? f.value : String(f.value)]));
  suggestion.value = '';
  problem.value = '';
  repeats.value = false;
  repeat.value = { ...NEW_REPEAT };
});

const boards = computed(() => setup.boards.value.filter((b) => b.role !== 'viewer').map((b) => ({ value: b.id, label: b.value.name })));
const types = computed(() => [{ value: '', label: 'No type' }, ...setup.types.value.filter((t) => t.value.board === undefined || t.value.board === boardId.value).map((t) => ({ value: t.id, label: t.value.label }))]);
const typeDef = computed(() => setup.typeOf(type.value === '' ? undefined : type.value));
const executors = computed(() => [{ value: '', label: 'None' }, ...setup.executors.value.filter((e) => e.value.board === undefined || e.value.board === boardId.value).map((e) => ({ value: e.id, label: e.value.name }))]);
const priorities = PRIORITIES.map((p) => ({ value: p, label: setup.look('priority', p).label }));
const cats = computed(() => setup.categories.value.filter((c) => c.value.board === undefined || c.value.board === boardId.value));
const toggleCategory = (key: string) => { categories.value = categories.value.includes(key) ? categories.value.filter((k) => k !== key) : [...categories.value, key]; };
const choices = (field: FieldDef) => [{ value: '', label: '—' }, ...(field.choices ?? []).map((c) => ({ value: c, label: c }))];
const missing = computed(() => (typeDef.value?.fields ?? []).filter((f) => f.required === true && f.kind !== 'bool' && (fields.value[f.key] ?? '') === '').map((f) => f.label));
const ready = computed(() => (!repeats.value || repeatProblem(repeat.value) === undefined) && name.value.trim() !== '' && boardId.value !== '' && missing.value.length === 0 && actions.phase.value === 'idle');

/** The type's field values as the fns take them (empty ones left out; numbers as numbers). */
function fieldValues(): { field: string; value: string | number | boolean }[] {
  return (typeDef.value?.fields ?? []).flatMap((f): { field: string; value: string | number | boolean }[] => {
    const value = fields.value[f.key];
    if (value === undefined || value === '') { return []; }
    if (f.kind === 'number') { const n = Number(value); return Number.isFinite(n) ? [{ field: f.key, value: n }] : []; }
    if (f.kind === 'bool') { return [{ field: f.key, value: value === true }]; }
    return [{ field: f.key, value: String(value) }];
  });
}

/** An input's value from its event. */
const inputValue = (event: Event): string => (event.target instanceof HTMLInputElement ? event.target.value : '');

/** The estimate given: hours and dollars. */
function estimate(): { time?: number; cost?: number } | undefined {
  const h = Number(hours.value); const c = Number(cost.value);
  const time = hours.value.trim() !== '' && Number.isFinite(h) && h >= 0 ? Math.round(h * HOUR) : undefined;
  const money = cost.value.trim() !== '' && Number.isFinite(c) && c >= 0 ? c : undefined;
  return time === undefined && money === undefined ? undefined : { ...(time === undefined ? {} : { time }), ...(money === undefined ? {} : { cost: money }) };
}

async function suggest(): Promise<void> {
  try {
    const answer = await readTasks(host, 'estimate', { name: name.value.trim() || 'Task', ...(details.value.trim() === '' ? {} : { details: details.value }), ...(type.value === '' ? {} : { type: type.value }), ...(assignee.value === undefined ? {} : { assignee: assignee.value }) });
    const time = answer.suggestions.find((s) => s.measure === 'time');
    if (time?.value === undefined) { suggestion.value = 'Not enough finished tasks like it yet.'; return; }
    hours.value = String(Math.round((time.value / HOUR) * 10) / 10);
    suggestion.value = `Similar tasks took ${durationWords(time.value)}${time.low !== undefined && time.high !== undefined ? ` (${durationWords(time.low)} to ${durationWords(time.high)})` : ''}, from ${String(time.basedOn)} finished like it.`;
  } catch {
    suggestion.value = 'No suggestion now.';
  }
}

async function save(): Promise<void> {
  const est = estimate();
  const common = {
    ...(details.value.trim() === '' ? {} : { details: details.value }),
    ...(type.value === '' ? {} : { type: type.value }),
    categories: categories.value,
    priority: priority.value,
    ...(assignee.value === undefined ? {} : { assignee: assignee.value }),
    ...(executor.value === '' ? {} : { executor: executor.value }),
    ...(est === undefined ? {} : { estimate: est }),
    ...(due.value === '' ? {} : { due: due.value }),
    ...(start.value === '' ? {} : { start: start.value }),
    ...(scheduled.value === '' ? {} : { scheduled: scheduled.value }),
    ...(fieldValues().length === 0 ? {} : { fields: fieldValues() }),
  };
  if (props.edit === undefined && repeats.value) {
    const outcome = await actions.run('tasks/repeat_set', repeatArgs({ name: name.value.trim(), board: boardId.value, ...common }, repeat.value), `${name.value.trim()} repeats`);
    if (!outcome.ok) { problem.value = outcome.problem; return; }
  } else if (props.edit === undefined) {
    const outcome = await actions.run('tasks/create', { tasks: [{ name: name.value.trim(), board: boardId.value, ...common, ...(parentPick.value[0] === undefined ? {} : { parent: parentPick.value[0] }), ...(blockedBy.value.length === 0 ? {} : { blockedBy: [...blockedBy.value] }) }] }, `Made ${name.value.trim()}`);
    if (!outcome.ok) { problem.value = outcome.problem; return; }
    const made = typeof outcome.output === 'object' && outcome.output !== null && !Array.isArray(outcome.output) ? outcome.output['created'] : undefined;
    const first = Array.isArray(made) ? made[0] : undefined;
    const id = typeof first === 'object' && first !== null && !Array.isArray(first) ? first['id'] : undefined;
    if (typeof id === 'string') { emit('made', id); }
  } else {
    const t = props.edit.task;
    const clear = [
      ...(details.value.trim() === '' && t.details !== undefined ? ['details'] : []), ...(type.value === '' && t.type !== undefined ? ['type'] : []),
      ...(assignee.value === undefined && t.assignee !== undefined ? ['assignee'] : []), ...(executor.value === '' && t.executor !== undefined ? ['executor'] : []),
      ...(est === undefined && t.estimate !== undefined ? ['estimate'] : []), ...(due.value === '' && t.due !== undefined ? ['due'] : []),
      ...(start.value === '' && t.start !== undefined ? ['start'] : []), ...(scheduled.value === '' && t.scheduled !== undefined ? ['scheduled'] : []),
    ];
    const outcome = await actions.run('tasks/update', { tasks: [{ id: props.edit.id, expect: props.edit.version, name: name.value.trim(), ...(boardId.value === t.board ? {} : { board: boardId.value }), ...common, ...(clear.length === 0 ? {} : { clear }) }] }, 'Saved the task');
    if (!outcome.ok) { problem.value = outcome.problem; return; }
  }
  open.value = false;
  tasks.changed();
}
</script>

<template>
  <component :is="Dialog" v-model:open="open" :title="edit ? 'Change the task' : 'New task'" width="40rem" data-testid="task-form">
    <form class="form" @submit.prevent="ready && save()">
      <component :is="Input" v-model="name" label="What is to be done" placeholder="Write the launch post" required data-testid="form-name" />
      <component :is="Textarea" v-model="details" label="Details" hint="What it involves and how to know it is done." :rows="3" />
      <div class="two">
        <component :is="Select" v-model="boardId" :options="boards" label="Board" data-testid="form-board" />
        <component :is="Select" v-model="type" :options="types" label="Type" data-testid="form-type" />
      </div>
      <fieldset v-if="cats.length > 0">
        <legend>Categories</legend>
        <div class="chips">
          <button v-for="c in cats" :key="c.id" type="button" class="chip" :aria-pressed="categories.includes(c.id)" @click="toggleCategory(c.id)"><span class="dot" :style="{ background: c.value.color ?? 'var(--text-faint)' }" />{{ c.value.label }}</button>
        </div>
      </fieldset>
      <div class="two">
        <component :is="Select" v-model="priority" :options="priorities" label="Priority" />
        <div class="who">
          <span class="label">Assigned to</span>
          <div class="who-row"><span>{{ assigneeLabel(assignee, me) }}</span><component :is="Button" size="sm" variant="secondary" type="button" data-testid="form-assign" @click="assigning = true">Choose</component></div>
        </div>
      </div>
      <component :is="Select" v-if="executors.length > 1" v-model="executor" :options="executors" label="Executor (does the work)" />
      <div class="two">
        <component :is="Input" v-model="hours" type="number" label="Estimate (hours)" data-testid="form-hours" />
        <component :is="Input" v-model="cost" type="number" label="Estimated cost (USD)" />
      </div>
      <div class="suggest">
        <component :is="Button" size="sm" variant="ghost" icon="sparkles" type="button" data-testid="form-suggest" @click="suggest">Suggest an estimate</component>
        <span v-if="suggestion" class="hint">{{ suggestion }}</span>
      </div>
      <div class="three">
        <label class="field">Due<input v-model="due" type="date" data-testid="form-due"></label>
        <label class="field">Start<input v-model="start" type="date"></label>
        <label class="field">Scheduled for<input v-model="scheduled" type="datetime-local"></label>
      </div>
      <fieldset v-if="(typeDef?.fields.length ?? 0) > 0" class="type-fields" data-testid="form-type-fields">
        <legend>{{ typeDef?.label }} fields</legend>
        <template v-for="field in typeDef?.fields ?? []" :key="field.key">
          <label v-if="field.kind === 'bool'" class="check"><input type="checkbox" :checked="fields[field.key] === true" @change="fields = { ...fields, [field.key]: !(fields[field.key] === true) }">{{ field.label }}</label>
          <component :is="Select" v-else-if="field.kind === 'choice'" :model-value="String(fields[field.key] ?? '')" :options="choices(field)" :label="field.label" :hint="field.docs" :required="field.required" @update:model-value="(v: string) => fields = { ...fields, [field.key]: v }" />
          <label v-else-if="field.kind === 'date'" class="field">{{ field.label }}{{ field.required ? ' *' : '' }}<input type="date" :value="String(fields[field.key] ?? '')" @change="(e) => fields = { ...fields, [field.key]: inputValue(e) }"></label>
          <component :is="Input" v-else :model-value="String(fields[field.key] ?? '')" :type="field.kind === 'number' ? 'number' : 'text'" :label="field.label" :hint="field.docs" :required="field.required" @update:model-value="(v: string) => fields = { ...fields, [field.key]: v }" />
        </template>
      </fieldset>
      <template v-if="!edit">
        <component :is="RecordPicker" v-model="parentPick" type="tasks/Task" label="Part of (its parent)" :max="1" placeholder="Search tasks" testid="form-parent" />
        <component :is="RecordPicker" v-model="blockedBy" type="tasks/Task" label="Waits for" placeholder="Search tasks" testid="form-blocked-by" />
        <label class="check"><input v-model="repeats" type="checkbox" data-testid="form-repeats">Repeat it</label>
        <fieldset v-if="repeats" class="type-fields" data-testid="form-repeat">
          <legend>Repeats</legend>
          <component :is="Select" :model-value="repeat.anchor" :options="[{ value: 'calendar', label: 'On the calendar' }, { value: 'after-done', label: 'After the last one is done' }]" label="Make the next one" @update:model-value="(v: string) => setRepeat({ anchor: v === 'after-done' ? 'after-done' : 'calendar' })" />
          <template v-if="repeat.anchor === 'calendar'">
            <div class="chips" role="group" aria-label="Days of the week">
              <button v-for="(wd, i) in WEEKDAYS" :key="wd" type="button" class="chip" :aria-pressed="repeat.weekdays.includes(i)" @click="toggleDay(i)">{{ wd }}</button>
            </div>
            <label class="field">At<input type="time" :value="repeat.time" @change="(e) => setRepeat({ time: inputValue(e) || repeat.time })"></label>
          </template>
          <component :is="Input" v-else :model-value="String(repeat.days)" type="number" label="Days after the last one is done" @update:model-value="(v: string) => setRepeat({ days: Number(v) })" />
          <p class="hint">{{ repeatProblem(repeat) ?? `${repeatWords(repeat)}. Parents and links aren't kept on repeats.` }}</p>
        </fieldset>
      </template>
      <p v-if="missing.length > 0" class="hint">Still needed: {{ missing.join(', ') }}.</p>
      <p v-if="problem" class="problem" role="alert">{{ problem }}</p>
    </form>
    <AssignDialog v-model:open="assigning" :task-name="name || 'the task'" :current="assignee" @assign="(a) => assignee = a" />
    <template #footer>
      <component :is="Button" variant="ghost" @click="open = false">Cancel</component>
      <component :is="Button" variant="primary" :disabled="!ready" :loading="actions.phase.value !== 'idle'" data-testid="form-save" @click="save">{{ edit ? 'Save' : 'Make it' }}</component>
    </template>
  </component>
</template>

<style scoped>
.form { display: grid; gap: var(--space-3); min-width: 0; }
.two { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: var(--space-3); }
.three { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); gap: var(--space-3); }
.field { display: grid; gap: 4px; font-size: var(--text-sm); color: var(--text-dim); }
.field input { padding: 7px 8px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); font: inherit; min-width: 0; }
fieldset { display: grid; gap: var(--space-2); border: 0; margin: 0; padding: 0; min-width: 0; }
legend { padding: 0; margin-bottom: var(--space-1); font-size: var(--text-sm); color: var(--text-dim); }
.chips { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--surface); color: var(--text); font: inherit; font-size: var(--text-sm); cursor: pointer; }
.chip[aria-pressed='true'] { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.dot { width: 8px; height: 8px; border-radius: 50%; }
.who { display: grid; gap: 4px; }
.label { font-size: var(--text-sm); color: var(--text-dim); }
.who-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: var(--control); }
.suggest { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.hint { color: var(--text-dim); font-size: var(--text-sm); margin: 0; }
.check { display: flex; gap: var(--space-2); align-items: center; font-size: var(--text-sm); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }
.type-fields { padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); }
</style>
