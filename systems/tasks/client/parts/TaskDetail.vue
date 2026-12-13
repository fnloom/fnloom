<script setup lang="ts">
/**
 * One task in full, as a view's side panel (`?task=`) and as its own page. Its fields are a grid of cells (a small
 * label above each value; several to a row on a wide screen, two on a phone); a board editor clicks a value to change
 * it in place: the state (along the allowed moves), who it is assigned to, priority, due, start and scheduled dates,
 * categories, type and its own fields, estimate, executor, parent and board; the name and description too. Facts
 * nobody changes (who made it, when it started and was done, its slack, its claim) are plain cells, people by name.
 * Beside them on a wide screen (under them on a narrow one): the runs that worked on it (executors' runs as rows with
 * their status, how long ago and what they spent), its relations by kind with Add a link, attachments, repeats and
 * the history of its state changes; under the fields, the description, its estimate against what it took, and
 * comments. A viewer only reads.
 */
import { computed, ref, shallowRef, watch } from 'vue';
import { RunId } from '@fnloom/core';
import { normalRelation, PRIORITIES, RELATION_KINDS, RELATION_WORDS, TASK_STATES, type Direction, type FieldDef, type RelationKind, type TaskBrief, type TaskState } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { nextStates } from '../logic/board.ts';
import { assigneeLabel, dateWords, dueWords, durationWords, isAgentAssignee, usd } from '../logic/format.ts';
import { problemText, readTasks, type ReadResult } from '../state.ts';
import AssignDialog from './AssignDialog.vue';
import FieldCell from './FieldCell.vue';
import StateBadge from './StateBadge.vue';
import RepeatDialog from './RepeatDialog.vue';
import TaskForm from './TaskForm.vue';

const props = defineProps<{ id: string; panel?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const tasks = useTasks();
const { host, setup, me, now, actions, version, names } = tasks;
const { Button, LoadState, Markdown, Select, Textarea, Input, RecordPicker, Icon, Badge } = host.components;

const got = shallowRef<ReadResult<'get'> | undefined>(undefined);
const related = shallowRef<ReadResult<'related'>['groups']>([]);
const comments = shallowRef<ReadResult<'comments'>['comments']>([]);
const history = shallowRef<ReadResult<'history'> | undefined>(undefined);
const suggestion = shallowRef<ReadResult<'estimate'>['suggestions']>([]);
const loading = ref(true);
const problem = ref('');

const DIRECTION_LABELS: Readonly<Record<Direction, string>> = {
  parent: 'Part of', ancestors: 'Above it', children: 'Its steps', descendants: 'Under it', dependencies: 'Waits for', dependents: 'Needed by',
  related: 'Related', duplicates: 'Duplicates', repeats: 'Repeats', discovered: 'Found while doing',
};
const SHOWN: readonly Direction[] = ['parent', 'children', 'dependencies', 'dependents', 'related', 'duplicates', 'repeats', 'discovered'];

async function load(): Promise<void> {
  const id = props.id;
  try {
    const [view, rel, com, hist] = await Promise.all([
      readTasks(host, 'get', { task: id }),
      readTasks(host, 'related', { task: id, directions: [...SHOWN], depth: 1 }),
      readTasks(host, 'comments', { task: id, limit: 50 }),
      readTasks(host, 'history', { task: id }).catch(() => undefined),
    ]);
    if (id !== props.id) { return; }
    got.value = view; related.value = rel.groups; comments.value = com.comments; history.value = hist;
    problem.value = '';
    void names.want([view.view.task.createdBy.actor, ...(view.view.claimedBy === undefined ? [] : [view.view.claimedBy]), ...(hist?.transitions ?? []).map((t) => t.by)]);
    readTasks(host, 'estimate', { task: id }).then((answer) => { if (id === props.id) { suggestion.value = answer.suggestions; } }).catch(() => { suggestion.value = []; });
  } catch (error) {
    problem.value = problemText(error, 'The task could not be read.');
  } finally {
    loading.value = false;
  }
}
watch([() => props.id, version], () => { void load(); }, { immediate: true });

const view = computed(() => got.value?.view);
const task = computed(() => view.value?.task);
const editable = computed(() => task.value !== undefined && setup.canEdit(task.value.board));
const type = computed(() => got.value?.type);
const brief = computed(() => (view.value === undefined || task.value === undefined ? undefined : { id: view.value.id, name: task.value.name, state: task.value.state, board: task.value.board, type: task.value.type, assignee: task.value.assignee, ready: view.value.ready, claimedBy: view.value.claimedBy }));
const busy = computed(() => actions.phase.value !== 'idle');

// ── editing in place: one cell at a time ─────────────────────────────────────
/** The cell being changed ('' for none). */
const edit = ref('');
watch(() => props.id, () => { edit.value = ''; });
const close = () => { edit.value = ''; };
/** Focus an editor's first input when it opens. */
const vFocus = { mounted: (el: HTMLElement) => { (el.matches('input, textarea, select, button') ? el : el.querySelector<HTMLElement>('input, textarea, select, button'))?.focus(); } };
async function change(fields: Record<string, unknown>, label: string): Promise<void> {
  const v = view.value;
  if (v === undefined) { return; }
  close();
  await actions.run('tasks/update', { tasks: [{ id: v.id, expect: v.version, ...fields }] }, label);
  tasks.changed();
}
const inputValue = (event: Event): string => (event.target instanceof HTMLInputElement ? event.target.value : '');
const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (d: Date | undefined) => (d === undefined ? '' : `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
const minuteOf = (d: Date | undefined) => (d === undefined ? '' : `${dayOf(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`);

const naming = ref(false);
const name = ref('');
const startName = () => { name.value = task.value?.name ?? ''; naming.value = true; };
async function saveName(): Promise<void> {
  if (!naming.value) { return; }
  naming.value = false;
  const next = name.value.trim();
  if (next !== '' && next !== task.value?.name) { await change({ name: next }, 'Renamed the task'); }
}

// the state, along the allowed moves
const moves = computed((): TaskState[] => (task.value === undefined ? [] : nextStates(task.value.state, setup.statesOf(task.value.type))));
async function moveTo(state: TaskState): Promise<void> {
  close();
  const b = brief.value;
  if (b !== undefined && TASK_STATES.includes(state)) { await tasks.move(b, state); }
}
const assigning = ref(false);
const editing = ref(false);

// dates
type WhenKey = 'due' | 'start' | 'scheduled';
const WHEN_LABELS: Readonly<Record<WhenKey, string>> = { due: 'due date', start: 'start date', scheduled: 'scheduled time' };
function setWhen(key: WhenKey, value: string): void {
  if (value === '' && task.value?.[key] === undefined) { close(); return; }
  void change(value === '' ? { clear: [key] } : { [key]: value }, value === '' ? `Cleared the ${WHEN_LABELS[key]}` : `Changed the ${WHEN_LABELS[key]}`);
}
/** A date and time in short words: the time alone today, else the day and time. */
function whenWords(at: Date | undefined, time = true): string {
  if (at === undefined) { return '—'; }
  const today = new Date(now.value).toDateString() === at.toDateString();
  return today && time ? at.toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit' }) : dateWords(at, now.value, { time });
}
const ago = (at: Date) => host.format.relativeTime(at.getTime(), now.value);

// categories
const pickedCategories = ref<string[]>([]);
const openCategories = () => { pickedCategories.value = [...(task.value?.categories ?? [])]; edit.value = 'categories'; };
const toggleCategory = (key: string) => { pickedCategories.value = pickedCategories.value.includes(key) ? pickedCategories.value.filter((k) => k !== key) : [...pickedCategories.value, key]; };
const color = (key: string) => setup.category(key)?.color ?? 'var(--text-faint)';

// type, executor, board
/** The categories the task's board may use. */
const pickable = computed(() => setup.categories.value.filter((c) => c.value.board === undefined || c.value.board === task.value?.board));
const typeChoices = computed(() => [{ value: '', label: 'No type' }, ...setup.types.value.filter((t) => t.value.board === undefined || t.value.board === task.value?.board).map((t) => ({ value: t.id, label: t.value.label }))]);
const executorName = (id: string) => setup.executors.value.find((e) => e.id === id)?.value.name ?? id;
const executorChoices = computed(() => [{ value: '', label: 'None' }, ...setup.executors.value.filter((e) => e.id === task.value?.executor || (e.value.enabled && (e.value.board === undefined || e.value.board === task.value?.board))).map((e) => ({ value: e.id, label: e.value.name }))]);
const boardChoices = computed(() => setup.boards.value.filter((b) => b.role !== 'viewer').map((b) => ({ value: b.id, label: b.value.name })));

// the type's own fields
const fieldValue = (key: string) => task.value?.fields?.find((f) => f.field === key)?.value;
const fieldWords = (field: FieldDef): string => {
  const value = fieldValue(field.key);
  if (value === undefined || value === '') { return '—'; }
  if (field.kind === 'bool') { return value === true ? 'Yes' : 'No'; }
  if (field.kind === 'date' && typeof value === 'string') { const d = new Date(value); return Number.isNaN(d.getTime()) ? value : dateWords(d, now.value); }
  return String(value);
};
const fieldDraft = ref('');
const openField = (field: FieldDef) => { const v = fieldValue(field.key); fieldDraft.value = v === undefined ? '' : String(v); edit.value = `field:${field.key}`; };
function setField(field: FieldDef, raw: string | boolean): void {
  const value = typeof raw === 'boolean' ? raw : field.kind === 'number' ? (raw.trim() === '' ? undefined : Number(raw)) : raw.trim() === '' ? undefined : raw.trim();
  if (typeof value === 'number' && !Number.isFinite(value)) { return; }
  const rest = (task.value?.fields ?? []).filter((f) => f.field !== field.key);
  const next = value === undefined ? rest : [...rest, { field: field.key, value }];
  void change(next.length === 0 ? { clear: ['fields'] } : { fields: next }, `Changed ${field.label.toLowerCase()}`);
}

// the estimate (time and cost; the type's own measures stay as they are)
const HOUR = 3_600_000;
const hoursDraft = ref('');
const costDraft = ref('');
const openEstimate = () => {
  const e = task.value?.estimate;
  hoursDraft.value = e?.time === undefined ? '' : String(Math.round((e.time / HOUR) * 100) / 100);
  costDraft.value = e?.cost === undefined ? '' : String(e.cost);
  edit.value = 'estimate';
};
const estimateProblem = computed(() => {
  const bad = (text: string) => text.trim() !== '' && !(Number(text) >= 0);
  return bad(hoursDraft.value) ? 'Hours are a number, 0 or more.' : bad(costDraft.value) ? 'The cost is a number, 0 or more.' : '';
});
function saveEstimate(): void {
  if (estimateProblem.value !== '') { return; }
  const hours = hoursDraft.value.trim(); const cost = costDraft.value.trim();
  const custom = task.value?.estimate?.custom;
  if (hours === '' && cost === '' && (custom === undefined || custom.length === 0)) { void change({ clear: ['estimate'] }, 'Cleared the estimate'); return; }
  void change({ estimate: { ...(hours === '' ? {} : { time: Math.round(Number(hours) * HOUR) }), ...(cost === '' ? {} : { cost: Number(cost) }), ...(custom === undefined ? {} : { custom }) } }, 'Changed the estimate');
}
const estimateWords = computed(() => {
  const e = task.value?.estimate;
  const parts = [...(e?.time === undefined ? [] : [durationWords(e.time)]), ...(e?.cost === undefined ? [] : [usd(e.cost)])];
  return parts.join(' · ');
});

// the parent (a relation: the old one goes, the new one comes)
const parentTask = computed(() => related.value.find((g) => g.direction === 'parent')?.tasks[0]);
const parentPick = ref<readonly string[]>([]);
const openParent = () => { parentPick.value = parentTask.value === undefined ? [] : [parentTask.value.id]; edit.value = 'parent'; };
async function saveParent(): Promise<void> {
  const next = parentPick.value[0];
  const old = parentTask.value?.id;
  close();
  if (next === old) { return; }
  if (next === props.id) { host.notify.error('A task can\'t be its own parent'); return; }
  if (old !== undefined) { await actions.run('tasks/unrelate', { from: old, kind: 'parent', to: props.id }, 'Took it out of its parent', { quiet: next !== undefined }); }
  if (next !== undefined) { await actions.run('tasks/relate', { from: next, kind: 'parent', to: props.id }, 'Moved it under another task'); }
  tasks.changed();
}

// ── facts nobody changes ─────────────────────────────────────────────────────
/** A name for an actor id: the assignee's own name when it is them, else the hub's. */
const who = (actor: string): string => names.nameOf(actor, task.value?.assignee?.id === actor ? task.value.assignee.name : setup.executors.value.find((e) => e.value.target.kind === 'fn' && 'fn' in e.value.target && e.value.target.fn === actor)?.value.name);
const madeBy = computed(() => {
  const t = task.value;
  if (t === undefined) { return ''; }
  return t.createdBy.by === 'system' ? 'The system' : names.fullName(t.createdBy.actor, task.value?.assignee?.id === t.createdBy.actor ? task.value.assignee.name : undefined);
});
const HOW_WORDS = { made: 'Made', repeat: 'A repeat', split: 'Split from another', discovered: 'Found while doing another', import: 'Imported' } as const;
const claimWords = computed(() => {
  const v = view.value;
  if (v?.claimedBy === undefined) { return undefined; }
  return `${who(v.claimedBy)}${v.claimedUntil === undefined ? '' : `, until ${whenWords(v.claimedUntil)}`}`;
});

// ── executors and repeats ────────────────────────────────────────────────────
const EXEC_WORDS: Readonly<Record<string, { label: string; tone: 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' }>> = {
  starting: { label: 'Starting', tone: 'accent' }, running: { label: 'Running', tone: 'accent' }, sent: { label: 'Sent to the chat', tone: 'accent' },
  done: { label: 'Done', tone: 'ok' }, failed: { label: 'Failed', tone: 'danger' }, cancelled: { label: 'Cancelled', tone: 'neutral' }, refused: { label: "Didn't start", tone: 'warn' },
};
const execWords = (status: string) => EXEC_WORDS[status] ?? { label: status, tone: 'neutral' as const };
const running = computed(() => history.value?.executions?.find((e) => ['starting', 'running', 'sent'].includes(e.status)));
const canRun = computed(() => task.value !== undefined && !['done', 'cancelled'].includes(task.value.state) && (task.value.executor !== undefined || setup.executors.value.some((e) => e.value.enabled)) && running.value === undefined);
async function runNow(): Promise<void> {
  const t = task.value;
  if (t === undefined) { return; }
  const executor = t.executor ?? setup.executors.value.find((e) => e.value.enabled && (e.value.board === undefined || e.value.board === t.board))?.id;
  await actions.run('tasks/run', { task: props.id, ...(t.executor === undefined && executor !== undefined ? { executor } : {}) }, `Asked to run ${t.name}`);
  tasks.changed();
}
/** The runs that worked on it beyond its executors' own (a chat's, a person's). */
const otherRuns = computed(() => {
  const mine = new Set((history.value?.executions ?? []).flatMap((e) => (e.run === undefined ? [] : [e.run])));
  return (history.value?.runs ?? []).filter((r) => !mine.has(r.run));
});
const tookMinutes = (started: Date, ended: Date | undefined) => (ended === undefined ? undefined : durationWords(ended.getTime() - started.getTime()));
const repeating = ref(false);
/** The task's own fields, as a repeat's template. */
const template = computed((): Record<string, unknown> => {
  const t = task.value;
  if (t === undefined) { return {}; }
  return {
    name: t.name, board: t.board, priority: t.priority, ...(t.categories.length === 0 ? {} : { categories: t.categories }),
    ...(t.details === undefined ? {} : { details: t.details }), ...(t.type === undefined ? {} : { type: t.type }),
    ...(t.assignee === undefined ? {} : { assignee: t.assignee }), ...(t.executor === undefined ? {} : { executor: t.executor }),
    ...(t.estimate === undefined ? {} : { estimate: t.estimate }),
  };
});
async function stopRepeat(): Promise<void> {
  const series = history.value?.series;
  if (series === undefined) { return; }
  await actions.run('tasks/repeat_stop', { series: series.id }, `Stopped repeating ${series.name}`);
  tasks.changed();
}

// ── relations ────────────────────────────────────────────────────────────────
const groups = computed(() => related.value.filter((g) => g.tasks.length > 0));
/** The relation behind a task in a direction, to remove it (only the direct, removable ones). */
function relationOf(direction: Direction, other: string): { from: string; kind: RelationKind; to: string } | undefined {
  const id = props.id;
  switch (direction) {
    case 'parent': return { from: other, kind: 'parent', to: id };
    case 'children': return { from: id, kind: 'parent', to: other };
    case 'dependencies': return { from: other, kind: 'blocks', to: id };
    case 'dependents': return { from: id, kind: 'blocks', to: other };
    case 'related': return normalRelation({ from: id, kind: 'related', to: other });
    case 'ancestors': case 'descendants': case 'duplicates': case 'repeats': case 'discovered': return undefined;
  }
}
async function unrelate(direction: Direction, other: TaskBrief): Promise<void> {
  const relation = relationOf(direction, other.id);
  if (relation === undefined) { return; }
  await actions.run('tasks/unrelate', relation, `Removed the link to ${other.name}`);
  tasks.changed();
}
const RELATE_CHOICES: readonly { value: string; label: string }[] = [
  { value: 'blocked-by', label: 'Waits for (it blocks this one)' }, { value: 'blocks', label: 'Blocks (it waits for this one)' },
  { value: 'parent-of', label: 'Is a step of this one' }, { value: 'child-of', label: 'Is the parent of this one' },
  ...RELATION_KINDS.filter((k) => !['blocks', 'parent'].includes(k)).map((k) => ({ value: k, label: `This one ${RELATION_WORDS[k]} it` })),
];
const relating = ref(false);
const relateKind = ref('blocked-by');
const relateTo = ref<readonly string[]>([]);
async function relate(): Promise<void> {
  const other = relateTo.value[0];
  if (other === undefined) { return; }
  const id = props.id;
  const kind = relateKind.value;
  const relation = kind === 'blocked-by' ? { from: other, kind: 'blocks', to: id } : kind === 'blocks' ? { from: id, kind: 'blocks', to: other }
    : kind === 'parent-of' ? { from: id, kind: 'parent', to: other } : kind === 'child-of' ? { from: other, kind: 'parent', to: id } : { from: id, kind, to: other };
  relating.value = false;
  relateTo.value = [];
  await actions.run('tasks/relate', relation, 'Linked the tasks');
  tasks.changed();
}

// ── description, comments and attachments ────────────────────────────────────
const describing = ref(false);
const description = ref('');
const startDescription = () => { description.value = task.value?.details ?? ''; describing.value = true; };
async function saveDescription(): Promise<void> {
  describing.value = false;
  const next = description.value.trim();
  if (next === (task.value?.details ?? '')) { return; }
  await change(next === '' ? { clear: ['details'] } : { details: next }, next === '' ? 'Cleared the description' : 'Changed the description');
}
const comment = ref('');
async function addComment(): Promise<void> {
  const body = comment.value.trim();
  if (body === '') { return; }
  const outcome = await actions.run('tasks/comment', { task: props.id, body }, 'Commented', { quiet: true });
  if (outcome.ok) { comment.value = ''; }
  tasks.changed();
}
const attaching = ref(false);
const attachName = ref('');
const attachUri = ref('');
async function attach(): Promise<void> {
  const outcome = await actions.run('tasks/attach', { task: props.id, name: attachName.value.trim(), uri: attachUri.value.trim() }, 'Attached');
  if (outcome.ok) { attaching.value = false; attachName.value = ''; attachUri.value = ''; }
  tasks.changed();
}

// ── estimates and actuals ────────────────────────────────────────────────────
const measures = computed(() => {
  const t = task.value;
  if (t === undefined) { return []; }
  const custom = (list: readonly { measure: string; amount: number }[] | undefined, key: string) => list?.find((m) => m.measure === key)?.amount;
  const words = (key: string, amount: number | undefined) => (amount === undefined ? '—' : key === 'time' ? durationWords(amount) : key === 'cost' ? usd(amount) : String(amount));
  const keys = ['time', 'cost', ...(type.value?.measures ?? []).map((m) => m.key)];
  return keys.flatMap((key) => {
    const label = key === 'time' ? 'Time' : key === 'cost' ? 'Cost' : type.value?.measures.find((m) => m.key === key)?.label ?? key;
    const estimate = key === 'time' ? t.estimate?.time : key === 'cost' ? t.estimate?.cost : custom(t.estimate?.custom, key);
    const actual = key === 'time' ? t.actual?.time : key === 'cost' ? (t.actual?.cost ?? 0) + (t.spent ?? 0) || undefined : custom(t.actual?.custom, key);
    const s = suggestion.value.find((one) => one.measure === key);
    const suggested = s?.value === undefined ? undefined : `${words(key, s.value)}${s.low !== undefined && s.high !== undefined ? ` (${words(key, s.low)} to ${words(key, s.high)})` : ''}, from ${String(s.basedOn)} like it`;
    // time always; the rest only when there is something to say
    if (key !== 'time' && estimate === undefined && actual === undefined && suggested === undefined) { return []; }
    return [{ key, label, estimate: words(key, estimate), actual: words(key, actual), over: estimate !== undefined && actual !== undefined && actual > estimate, suggested }];
  });
});
const open = (id: string) => { tasks.openTask(id); };
const runOf = (run: string) => RunId.safeParse(run);
const runHref = (run: string) => { const id = runOf(run); return id.success ? host.runHref(id.data) : undefined; };
const goRun = (run: string) => { const id = runOf(run); if (id.success) { host.goRun(id.data); } };
/** The look of a state or priority, as a pill's tint. */
const tint = (kind: 'state' | 'priority', key: string) => ({ '--tint': setup.look(kind, key).color });

// ── the sub-status: one of its state's, or none ─────────────────────────────
const subChoices = computed(() => (task.value === undefined ? [] : setup.subStatusesOf(task.value.state)));
const canSub = computed(() => editable.value && (subChoices.value.length > 0 || task.value?.subStatus !== undefined));
async function setSub(text: string | undefined): Promise<void> {
  close();
  const t = task.value;
  if (t === undefined || text === t.subStatus) { return; }
  await actions.run('tasks/set_sub_status', { task: props.id, ...(text === undefined ? {} : { subStatus: text }) }, text === undefined ? 'Took the sub-status off' : `Sub-status: ${text}`);
  tasks.changed();
}
const subWords = (from: string | undefined, to: string | undefined): string => (from === to ? '' : to === undefined ? `no sub-status (was ${from ?? ''})` : `sub-status ${to}`);
</script>

<template>
  <article class="detail" :class="{ panel }" data-testid="task-detail">
    <component :is="LoadState" :loading="loading" :problem="problem" :ready="task !== undefined" :empty="false" @retry="load">
      <template v-if="task && view">
        <header class="head">
          <div class="title">
            <input v-if="naming" v-model="name" v-focus class="name-input" aria-label="Task name" data-testid="detail-name-input" @keydown.enter="saveName" @keydown.esc="naming = false" @blur="saveName">
            <h2 v-else class="name" data-testid="detail-name">
              <button v-if="editable" type="button" class="name-btn" aria-label="Rename the task" @click="startName">{{ task.name }}<span class="pen"><component :is="Icon" name="edit" :size="14" /></span></button>
              <template v-else>{{ task.name }}</template>
            </h2>
          </div>
          <div v-if="panel" class="head-actions">
            <component :is="Button" size="sm" variant="ghost" icon="external" aria-label="Open its page" title="Open its page" data-testid="detail-page" @click="host.go({ page: 'task', path: [view.id] })" />
            <component :is="Button" size="sm" variant="ghost" icon="x" aria-label="Close" title="Close" data-testid="detail-close" @click="emit('close')" />
          </div>
        </header>
        <div v-if="editable" class="actions" data-testid="detail-actions">
          <component :is="Button" v-if="view.ready && task.state === 'open' && !view.claimedBy" size="sm" variant="secondary" icon="hand" :disabled="busy" data-testid="detail-claim" @click="brief && tasks.claim(brief)">Claim</component>
          <component :is="Button" v-if="canRun" size="sm" variant="secondary" icon="play" :disabled="busy" data-testid="detail-run" @click="runNow">Run</component>
          <component :is="Button" v-if="!history?.series || history.series.stopped" size="sm" variant="ghost" icon="refresh" data-testid="detail-repeat" @click="repeating = true">Repeat…</component>
          <component :is="Button" size="sm" variant="ghost" icon="edit" data-testid="detail-edit" @click="editing = true">Edit all</component>
        </div>
        <p v-if="!editable" class="note">You can look at this board's tasks; its admin can make you an editor.</p>

        <div class="layout">
          <div class="main">
            <section class="cells" aria-label="Fields" data-testid="detail-fields">
              <FieldCell label="State" :editable="editable && moves.length > 0" :editing="edit === 'state'" testid="cell-state" @open="edit = 'state'" @close="close">
                <StateBadge :state="task.state" :blocked="view.blockedBy.length > 0" :ready="view.ready" :critical="view.critical" />
                <template #edit>
                  <div class="choices" role="group" aria-label="Move to">
                    <button v-for="s in moves" :key="s" v-focus type="button" class="choice tinted" :style="tint('state', s)" :data-testid="`move-${s}`" @click="moveTo(s)">{{ setup.stateLabel(s) }}</button>
                  </div>
                  <button type="button" class="cancel" @click="close">Cancel</button>
                </template>
              </FieldCell>

              <FieldCell v-if="canSub || task.subStatus" label="Sub-status" :editable="canSub" :editing="edit === 'sub'" :empty="!task.subStatus" testid="cell-sub-status" @open="edit = 'sub'" @close="close">
                <StateBadge v-if="task.subStatus" :state="task.state" hide-state :sub-status="task.subStatus" :unlisted="view.subStatusUnlisted" />
                <template v-else>None</template>
                <template #edit>
                  <div class="choices" role="group" aria-label="Sub-status">
                    <button v-for="sub in subChoices" :key="sub.text" v-focus type="button" class="choice tinted" :style="{ '--tint': setup.look('subStatus', sub.text, task.state).color }" :aria-pressed="task.subStatus === sub.text" :data-testid="`sub-${sub.text}`" @click="setSub(sub.text)">{{ sub.text }}</button>
                    <button type="button" class="choice" :aria-pressed="!task.subStatus" @click="setSub(undefined)">None</button>
                  </div>
                  <p v-if="view.subStatusUnlisted" class="hint">“{{ task.subStatus }}” is no longer listed for {{ setup.stateLabel(task.state).toLowerCase() }} tasks; it goes when you pick another or the state changes.</p>
                  <button type="button" class="cancel" @click="close">Cancel</button>
                </template>
              </FieldCell>

              <FieldCell label="Assigned to" :editable="editable" :empty="!task.assignee" testid="cell-assignee" @open="assigning = true">
                <component :is="Icon" :name="isAgentAssignee(task.assignee) ? 'cpu' : 'user'" :size="13" />{{ task.assignee ? assigneeLabel(task.assignee, me) : 'Nobody' }}
              </FieldCell>

              <FieldCell label="Priority" :editable="editable" :editing="edit === 'priority'" testid="cell-priority" @open="edit = 'priority'" @close="close">
                <span class="pill" :style="tint('priority', task.priority)"><component :is="Icon" v-if="setup.look('priority', task.priority).icon" :name="setup.look('priority', task.priority).icon" :size="12" />{{ setup.look('priority', task.priority).label }}</span>
                <template #edit>
                  <div class="choices" role="group" aria-label="Priority">
                    <button v-for="p in PRIORITIES" :key="p" v-focus type="button" class="choice" :aria-pressed="task.priority === p" :data-testid="`priority-${p}`" @click="p === task.priority ? close() : change({ priority: p }, 'Changed the priority')">{{ setup.look('priority', p).label }}</button>
                  </div>
                </template>
              </FieldCell>

              <FieldCell label="Due" :editable="editable" :editing="edit === 'due'" :empty="!task.due" testid="cell-due" @open="edit = 'due'" @close="close">
                <template v-if="task.due"><span>{{ dateWords(task.due, now, { time: !task.dueAllDay }) }}</span><span v-if="dueWords(task, now)" class="sub" :class="{ late: dueWords(task, now)?.late }">{{ dueWords(task, now)?.text }}</span></template>
                <template v-else>{{ editable ? 'Add a due date' : '—' }}</template>
                <template #edit>
                  <input v-focus type="date" class="field-input" :value="dayOf(task.due)" aria-label="Due date" data-testid="detail-due-input" @change="setWhen('due', inputValue($event))">
                  <div class="row-btns"><button v-if="task.due" type="button" class="cancel" @click="setWhen('due', '')">Clear</button><button type="button" class="cancel" @click="close">Cancel</button></div>
                </template>
              </FieldCell>

              <FieldCell label="Start" :editable="editable" :editing="edit === 'start'" :empty="!task.start" testid="cell-start" @open="edit = 'start'" @close="close">
                {{ task.start ? dateWords(task.start, now) : editable ? 'Add a start date' : '—' }}
                <template #edit>
                  <input v-focus type="date" class="field-input" :value="dayOf(task.start)" aria-label="Start date" @change="setWhen('start', inputValue($event))">
                  <div class="row-btns"><button v-if="task.start" type="button" class="cancel" @click="setWhen('start', '')">Clear</button><button type="button" class="cancel" @click="close">Cancel</button></div>
                </template>
              </FieldCell>

              <FieldCell label="Scheduled" :editable="editable" :editing="edit === 'scheduled'" :empty="!task.scheduled" testid="cell-scheduled" @open="edit = 'scheduled'" @close="close">
                {{ task.scheduled ? whenWords(task.scheduled) : editable ? 'Schedule it' : '—' }}
                <template #edit>
                  <input v-focus type="datetime-local" class="field-input" :value="minuteOf(task.scheduled)" aria-label="Scheduled for" @change="setWhen('scheduled', inputValue($event))">
                  <div class="row-btns"><button v-if="task.scheduled" type="button" class="cancel" @click="setWhen('scheduled', '')">Clear</button><button type="button" class="cancel" @click="close">Cancel</button></div>
                </template>
              </FieldCell>

              <FieldCell label="Estimate" :editable="editable" :editing="edit === 'estimate'" :empty="estimateWords === ''" testid="cell-estimate" @open="openEstimate" @close="close">
                {{ estimateWords || (editable ? 'Add an estimate' : '—') }}
                <template #edit>
                  <div class="pair">
                    <label class="mini">Hours<input v-model="hoursDraft" v-focus type="number" min="0" step="0.25" inputmode="decimal" class="field-input" data-testid="detail-estimate-hours" @keydown.enter="saveEstimate"></label>
                    <label class="mini">Cost ($)<input v-model="costDraft" type="number" min="0" step="0.01" inputmode="decimal" class="field-input" @keydown.enter="saveEstimate"></label>
                  </div>
                  <p v-if="estimateProblem" class="problem">{{ estimateProblem }}</p>
                  <div class="row-btns"><button type="button" class="save" :disabled="estimateProblem !== ''" @click="saveEstimate">Save</button><button type="button" class="cancel" @click="close">Cancel</button></div>
                </template>
              </FieldCell>

              <FieldCell label="Categories" wide :editable="editable" :editing="edit === 'categories'" :empty="task.categories.length === 0" testid="cell-categories" @open="openCategories" @close="close">
                <span v-for="c in task.categories" :key="c" class="cat"><span class="dot" :style="{ background: color(c) }" />{{ setup.categoryName(c) ?? c }}</span>
                <template v-if="task.categories.length === 0">{{ editable ? 'Add categories' : 'None' }}</template>
                <template #edit>
                  <div class="choices" role="group" aria-label="Categories">
                    <button v-for="c in pickable" :key="c.id" v-focus type="button" class="choice" :aria-pressed="pickedCategories.includes(c.id)" @click="toggleCategory(c.id)"><span class="dot" :style="{ background: color(c.id) }" />{{ c.value.label }}</button>
                  </div>
                  <div class="row-btns"><button type="button" class="save" data-testid="detail-categories-save" @click="change({ categories: pickedCategories }, 'Changed the categories')">Save</button><button type="button" class="cancel" @click="close">Cancel</button></div>
                </template>
              </FieldCell>

              <FieldCell label="Type" :editable="editable" :editing="edit === 'type'" :empty="!task.type" testid="cell-type" @open="edit = 'type'" @close="close">
                {{ task.type === undefined ? 'No type' : setup.typeName(task.type) ?? task.type }}
                <template #edit>
                  <component :is="Select" v-focus :model-value="task.type ?? ''" :options="typeChoices" label="Type" hide-label size="sm" @update:model-value="(v: string) => v === (task?.type ?? '') ? close() : change(v === '' ? { clear: ['type'] } : { type: v }, 'Changed the type')" />
                  <button type="button" class="cancel" @click="close">Cancel</button>
                </template>
              </FieldCell>

              <FieldCell
                v-for="field in type?.fields ?? []" :key="field.key" :label="field.label" :editable="editable" :editing="edit === `field:${field.key}`" :empty="fieldValue(field.key) === undefined"
                :testid="`cell-field-${field.key}`" @open="openField(field)" @close="close"
              >
                {{ fieldWords(field) }}
                <template #edit>
                  <div v-if="field.kind === 'bool'" class="choices" role="group" :aria-label="field.label">
                    <button v-focus type="button" class="choice" :aria-pressed="fieldValue(field.key) === true" @click="setField(field, true)">Yes</button>
                    <button type="button" class="choice" :aria-pressed="fieldValue(field.key) === false" @click="setField(field, false)">No</button>
                  </div>
                  <div v-else-if="field.kind === 'choice' && (field.choices?.length ?? 0) <= 6" class="choices" role="group" :aria-label="field.label">
                    <button v-for="c in field.choices ?? []" :key="c" v-focus type="button" class="choice" :aria-pressed="fieldValue(field.key) === c" @click="setField(field, c)">{{ c }}</button>
                  </div>
                  <component :is="Select" v-else-if="field.kind === 'choice'" v-focus :model-value="fieldDraft" :options="[{ value: '', label: '—' }, ...(field.choices ?? []).map((c) => ({ value: c, label: c }))]" :label="field.label" hide-label size="sm" @update:model-value="(v: string) => setField(field, v)" />
                  <input v-else-if="field.kind === 'date'" v-focus type="date" class="field-input" :value="fieldDraft.slice(0, 10)" :aria-label="field.label" @change="setField(field, inputValue($event))">
                  <input v-else v-model="fieldDraft" v-focus :type="field.kind === 'number' ? 'number' : 'text'" class="field-input" :aria-label="field.label" @keydown.enter="setField(field, fieldDraft)">
                  <div class="row-btns">
                    <button v-if="field.kind === 'text' || field.kind === 'number'" type="button" class="save" @click="setField(field, fieldDraft)">Save</button>
                    <button v-if="fieldValue(field.key) !== undefined && field.kind !== 'text' && field.kind !== 'number'" type="button" class="cancel" @click="setField(field, '')">Clear</button>
                    <button type="button" class="cancel" @click="close">Cancel</button>
                  </div>
                </template>
              </FieldCell>

              <FieldCell label="Executor" :editable="editable" :editing="edit === 'executor'" :empty="!task.executor" testid="cell-executor" @open="edit = 'executor'" @close="close">
                <template v-if="task.executor"><component :is="Icon" name="cpu" :size="13" />{{ executorName(task.executor) }}</template>
                <template v-else>None</template>
                <template #edit>
                  <component :is="Select" v-focus :model-value="task.executor ?? ''" :options="executorChoices" label="Executor" hide-label size="sm" @update:model-value="(v: string) => v === (task?.executor ?? '') ? close() : change(v === '' ? { clear: ['executor'] } : { executor: v }, 'Changed the executor')" />
                  <button type="button" class="cancel" @click="close">Cancel</button>
                </template>
              </FieldCell>

              <FieldCell label="Part of" :editable="editable" :editing="edit === 'parent'" :empty="!parentTask" testid="cell-parent" @open="openParent" @close="close">
                {{ parentTask?.name ?? (editable ? 'Put it under a task' : 'Nothing') }}
                <template #edit>
                  <component :is="RecordPicker" v-model="parentPick" type="tasks/Task" label="Parent task" hide-label :max="1" placeholder="Search tasks" testid="detail-parent-picker" />
                  <div class="row-btns"><button type="button" class="save" @click="saveParent">Save</button><button type="button" class="cancel" @click="close">Cancel</button></div>
                </template>
              </FieldCell>

              <FieldCell label="Board" :editable="editable && boardChoices.length > 1" :editing="edit === 'board'" testid="cell-board" @open="edit = 'board'" @close="close">
                {{ setup.boardName(task.board) ?? 'A board you can’t see' }}
                <template #edit>
                  <component :is="Select" v-focus :model-value="task.board" :options="boardChoices" label="Board" hide-label size="sm" @update:model-value="(v: string) => v === task?.board ? close() : change({ board: v }, 'Moved it to another board')" />
                  <button type="button" class="cancel" @click="close">Cancel</button>
                </template>
              </FieldCell>

              <FieldCell label="Made by" testid="cell-made-by">{{ madeBy }}<span class="sub">{{ HOW_WORDS[task.source.how] === 'Made' ? '' : HOW_WORDS[task.source.how] }}</span></FieldCell>
              <FieldCell label="Started" :empty="!task.startedAt" testid="cell-started">{{ task.startedAt ? whenWords(task.startedAt) : 'Not yet' }}</FieldCell>
              <FieldCell v-if="task.doneAt" label="Done" testid="cell-done">{{ whenWords(task.doneAt) }}</FieldCell>
              <FieldCell v-if="view.slack !== undefined" label="Slack" testid="cell-slack">{{ view.slack === 0 ? 'None (critical)' : durationWords(view.slack) }}</FieldCell>
              <FieldCell v-if="claimWords" label="Claimed by" testid="cell-claimed">{{ claimWords }}</FieldCell>
            </section>

            <section class="block" data-testid="detail-description">
              <div class="block-head">
                <h3>Description</h3>
                <component :is="Button" v-if="editable && !describing && task.details" size="sm" variant="ghost" icon="edit" data-testid="detail-describe" @click="startDescription">Edit</component>
              </div>
              <template v-if="describing">
                <component :is="Textarea" v-model="description" label="Description" hide-label :rows="5" placeholder="What is to be done, and anything that helps" />
                <div class="row-btns"><component :is="Button" size="sm" variant="primary" data-testid="detail-describe-save" @click="saveDescription">Save</component><component :is="Button" size="sm" variant="ghost" @click="describing = false">Cancel</component></div>
              </template>
              <component :is="Markdown" v-else-if="task.details" :source="task.details" />
              <button v-else-if="editable" type="button" class="add-line" data-testid="detail-describe" @click="startDescription"><component :is="Icon" name="plus" :size="14" />Add a description</button>
              <p v-else class="dim">No description.</p>
            </section>
            <section v-if="task.result" class="block"><h3>Result</h3><component :is="Markdown" :source="task.result" /></section>
            <section v-if="task.reason" class="block"><h3>Why</h3><p>{{ task.reason }}</p></section>
            <section v-if="type?.instructions" class="block"><h3>How to do a {{ type.label.toLowerCase() }}</h3><component :is="Markdown" :source="type.instructions" /></section>

            <section class="block" data-testid="detail-estimates">
              <h3>Estimate and what it took</h3>
              <div class="measures">
                <div class="m-head"><span /><span>Estimate</span><span>So far</span></div>
                <div v-for="m in measures" :key="m.key" class="m-row">
                  <span class="m-label">{{ m.label }}</span><span>{{ m.estimate }}</span><span :class="{ late: m.over }">{{ m.actual }}</span>
                  <span class="m-similar">{{ m.suggested ? `Similar tasks took ${m.suggested}` : 'Not enough finished tasks like it yet' }}</span>
                </div>
              </div>
            </section>

            <section class="block" data-testid="detail-comments">
              <h3>Comments <span v-if="comments.length" class="count">{{ comments.length }}</span></h3>
              <div v-if="editable" class="add-comment">
                <component :is="Textarea" v-model="comment" label="Add a comment" hide-label placeholder="Add a comment" :rows="2" />
                <component :is="Button" v-if="comment.trim() !== ''" size="sm" variant="secondary" data-testid="detail-comment" @click="addComment">Comment</component>
              </div>
              <p v-if="comments.length === 0" class="dim">No comments yet.</p>
              <ul class="comments">
                <li v-for="c in comments" :key="c.id">
                  <p class="by"><component :is="Icon" :name="c.byKind === 'agent' ? 'cpu' : 'user'" :size="13" /> <strong>{{ c.by === me ? 'You' : c.byName ?? names.nameOf(c.by) }}</strong> <span :title="host.format.fullTime(c.at.getTime())">{{ ago(c.at) }}</span></p>
                  <component :is="Markdown" :source="c.body" />
                </li>
              </ul>
            </section>
          </div>

          <aside class="side">
            <section v-if="running || (history?.executions?.length ?? 0) > 0 || task.executor || otherRuns.length > 0" class="block card" data-testid="detail-runs">
              <h3>Runs <span v-if="(history?.spent ?? 0) > 0 || (task.spent ?? 0) > 0" class="count">{{ usd(Math.max(history?.spent ?? 0, task.spent ?? 0)) }} spent</span></h3>
              <p v-if="task.executor && !(history?.executions?.length)" class="dim">{{ executorName(task.executor) }} does it; it hasn't run yet.</p>
              <ol class="runs">
                <li v-for="(e, i) in history?.executions ?? []" :key="i" class="run" data-testid="detail-run-row">
                  <component :is="Badge" :tone="execWords(e.status).tone" :dot="true" :live="e.status === 'running'">{{ execWords(e.status).label }}</component>
                  <span class="run-who">{{ executorName(e.executor) }}</span>
                  <span class="run-when" :title="host.format.fullTime(e.started.getTime())">{{ ago(e.started) }}<template v-if="tookMinutes(e.started, e.ended)"> · took {{ tookMinutes(e.started, e.ended) }}</template><template v-if="e.spent > 0"> · {{ usd(e.spent) }}</template></span>
                  <a v-if="e.run && runHref(e.run)" class="run-open" :href="runHref(e.run)" @click.prevent="goRun(e.run)">Open<component :is="Icon" name="chevron-right" :size="13" /></a>
                  <span v-if="e.note" class="run-note">{{ e.note }}</span>
                </li>
                <li v-for="(r, i) in otherRuns" :key="r.run" class="run">
                  <component :is="Badge" tone="neutral">Chat run</component>
                  <span class="run-who">Run {{ i + 1 }}</span>
                  <span class="run-when" />
                  <a v-if="runHref(r.run)" class="run-open" :href="runHref(r.run)" @click.prevent="goRun(r.run)">Open<component :is="Icon" name="chevron-right" :size="13" /></a>
                </li>
              </ol>
            </section>

            <section class="block card" data-testid="detail-relations">
              <div class="block-head">
                <h3>Linked tasks</h3>
                <component :is="Button" v-if="editable" size="sm" variant="ghost" icon="link" data-testid="detail-relate" @click="relating = !relating">Add a link</component>
              </div>
              <div v-if="relating" class="relate">
                <component :is="Select" v-model="relateKind" :options="RELATE_CHOICES" label="How it relates" size="sm" />
                <component :is="RecordPicker" v-model="relateTo" type="tasks/Task" label="Which task" :max="1" placeholder="Search tasks" testid="detail-relate-picker" />
                <component :is="Button" size="sm" variant="primary" :disabled="relateTo.length === 0" @click="relate">Link</component>
              </div>
              <p v-if="groups.length === 0" class="dim">No links to other tasks.</p>
              <div v-for="group in groups" :key="group.direction" class="rel-group">
                <h4>{{ DIRECTION_LABELS[group.direction] }}</h4>
                <ul>
                  <li v-for="other in group.tasks" :key="other.id">
                    <span class="state-dot" :style="{ background: setup.look('state', other.state).color }" :title="setup.stateLabel(other.state)" />
                    <button type="button" class="link" @click="open(other.id)">{{ other.name }}</button>
                    <button v-if="editable && relationOf(group.direction, other.id)" type="button" class="icon-btn" :aria-label="`Remove the link to ${other.name}`" @click="unrelate(group.direction, other)"><component :is="Icon" name="x" :size="14" /></button>
                  </li>
                </ul>
              </div>
            </section>

            <section class="block card" data-testid="detail-attachments">
              <div class="block-head">
                <h3>Attachments</h3>
                <component :is="Button" v-if="editable" size="sm" variant="ghost" icon="paperclip" @click="attaching = !attaching">Attach</component>
              </div>
              <div v-if="attaching" class="relate">
                <component :is="Input" v-model="attachName" label="Name" size="sm" />
                <component :is="Input" v-model="attachUri" label="Where it is (a link or a hub resource)" size="sm" />
                <component :is="Button" size="sm" variant="primary" :disabled="attachName.trim() === '' || attachUri.trim() === ''" @click="attach">Attach</component>
              </div>
              <p v-if="(got?.attachments.length ?? 0) === 0" class="dim">Nothing attached.</p>
              <ul class="plain">
                <li v-for="a in got?.attachments ?? []" :key="a.uri"><component :is="Icon" name="paperclip" :size="13" /> <a :href="a.uri.startsWith('http') ? a.uri : undefined" target="_blank" rel="noopener" :title="a.uri">{{ a.name }}</a></li>
              </ul>
            </section>

            <section v-if="history?.series" class="block card" data-testid="detail-series">
              <h3>Repeats</h3>
              <p>Part of "{{ history.series.name }}", made {{ history.series.anchor === 'calendar' ? 'on the calendar' : 'after the last one is done' }}<template v-if="history.series.stopped">; stopped</template>.</p>
              <component :is="Button" v-if="editable && !history.series.stopped" size="sm" variant="ghost" icon="stop" data-testid="detail-repeat-stop" @click="stopRepeat">Stop repeating</component>
            </section>

            <section class="block card" data-testid="detail-history">
              <h3>History</h3>
              <ol class="timeline">
                <li v-for="(t, i) in history?.transitions ?? []" :key="i">
                  <span>{{ t.from === undefined ? `Made as ${setup.stateLabel(t.to).toLowerCase()}` : t.from === t.to ? setup.stateLabel(t.to) : `${setup.stateLabel(t.from)} → ${setup.stateLabel(t.to)}` }}<span v-if="subWords(t.fromSubStatus, t.subStatus)" class="dim"> · {{ subWords(t.fromSubStatus, t.subStatus) }}</span></span>
                  <span class="when"><span :title="host.format.fullTime(t.at.getTime())">{{ ago(t.at) }}</span> · {{ who(t.by) }}</span>
                  <span v-if="t.note" class="dim">{{ t.note }}</span>
                </li>
              </ol>
            </section>
          </aside>
        </div>
        <RepeatDialog v-model:open="repeating" :template="template" :name="task.name" />
        <AssignDialog v-model:open="assigning" :task-name="task.name" :current="task.assignee" @assign="(a) => brief && tasks.assign(brief, a)" />
        <TaskForm v-model:open="editing" :edit="{ id: view.id, version: view.version, task }" />
      </template>
    </component>
  </article>
</template>

<style scoped>
.detail { display: grid; gap: var(--space-3); min-width: 0; container: detail / inline-size; }
.head { display: flex; justify-content: space-between; gap: var(--space-2); align-items: start; min-width: 0; }
.title { display: grid; gap: var(--space-1); min-width: 0; flex: 1 1 auto; }
.name { margin: 0; font-size: var(--text-xl); line-height: 1.25; overflow-wrap: anywhere; }
.panel .name { font-size: var(--text-lg); }
.name-btn { display: inline; padding: 0; border: 0; border-radius: var(--radius-sm); background: none; color: inherit; font: inherit; text-align: start; cursor: text; }
.name-btn:hover { background: var(--surface-2); }
.name-btn .pen { display: inline-flex; margin-inline-start: 8px; color: var(--text-faint); vertical-align: middle; }
.name-input { font: inherit; font-size: var(--text-lg); font-weight: var(--weight-semibold, 600); padding: 4px 8px; border: 1px solid var(--accent); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); width: 100%; }
.head-actions { display: flex; gap: var(--space-1); flex: 0 0 auto; }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-1); margin-top: calc(-1 * var(--space-1)); }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.layout { display: grid; gap: var(--space-4); min-width: 0; }
.main, .side { display: grid; align-content: start; gap: var(--space-4); min-width: 0; }
.side { gap: var(--space-3); }
@container detail (min-width: 54rem) {
  .layout { grid-template-columns: minmax(0, 1fr) minmax(17rem, 22rem); align-items: start; }
}
.cells { display: grid; grid-template-columns: repeat(auto-fill, minmax(9.25rem, 1fr)); grid-auto-flow: row dense; gap: var(--space-2); }
@container detail (max-width: 20rem) { .cells { grid-template-columns: minmax(0, 1fr); } }
.sub { color: var(--text-dim); font-size: var(--text-xs); }
.choices { display: flex; flex-wrap: wrap; gap: 4px; }
.choice { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--surface); color: var(--text); font: inherit; font-size: var(--text-xs); cursor: pointer; }
.choice:hover { border-color: var(--border-strong); }
.choice:focus-visible { outline: none; box-shadow: var(--ring); }
.choice[aria-pressed='true'] { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.choice.tinted { border-color: color-mix(in srgb, var(--tint) 50%, var(--border)); }
.choice.tinted[aria-pressed='true'] { background: color-mix(in srgb, var(--tint) 16%, transparent); color: color-mix(in srgb, var(--tint) 72%, var(--text)); }
.pill { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: var(--radius-full); background: color-mix(in srgb, var(--tint) 16%, transparent); color: color-mix(in srgb, var(--tint) 72%, var(--text)); font-size: var(--text-xs); font-weight: var(--weight-medium); line-height: 1.6; }
.hint { margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.row-btns { display: flex; flex-wrap: wrap; gap: var(--space-1); align-items: center; }
.save, .cancel { padding: 2px 8px; border: 1px solid transparent; border-radius: var(--radius-sm); background: none; color: var(--text-dim); font: inherit; font-size: var(--text-xs); cursor: pointer; }
.save { border-color: var(--accent); background: var(--accent); color: var(--on-accent, #fff); }
.save:disabled { opacity: 0.5; cursor: default; }
.cancel:hover { color: var(--text); background: var(--surface-3); }
.cancel { justify-self: start; }
.field-input { width: 100%; min-width: 0; padding: 3px 6px; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); font: inherit; font-size: var(--text-sm); }
.field-input:focus { outline: none; border-color: var(--accent); box-shadow: var(--ring); }
.pair { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-1); }
.mini { display: grid; gap: 2px; color: var(--text-dim); font-size: var(--text-xs); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-xs); }
.cat { display: inline-flex; align-items: center; gap: 4px; }
.dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.block { display: grid; gap: var(--space-2); min-width: 0; }
.card { padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.block h3 { display: flex; align-items: baseline; gap: var(--space-2); margin: 0; font-size: var(--text-md); }
.block h4 { margin: 0; font-size: var(--text-xs); color: var(--text-dim); font-weight: var(--weight-medium); text-transform: uppercase; letter-spacing: 0.04em; }
.block p { margin: 0; }
.count { color: var(--text-dim); font-size: var(--text-xs); font-weight: var(--weight-normal, 400); }
.block-head { display: flex; justify-content: space-between; align-items: center; gap: var(--space-2); }
.add-line { display: inline-flex; align-items: center; gap: 6px; justify-self: start; padding: 4px 0; border: 0; background: none; color: var(--accent); font: inherit; font-size: var(--text-sm); cursor: pointer; }
.add-line:hover { text-decoration: underline; }
.measures { display: grid; font-size: var(--text-sm); }
.m-head, .m-row { display: grid; grid-template-columns: minmax(4rem, 7rem) minmax(0, 1fr) minmax(0, 1fr); gap: 2px var(--space-2); padding: 6px 0; border-bottom: 1px solid var(--border); }
.m-head { padding-top: 0; color: var(--text-dim); font-size: var(--text-xs); }
.m-label { font-weight: var(--weight-medium); }
.m-similar { grid-column: 2 / -1; color: var(--text-dim); font-size: var(--text-xs); }
.relate { display: grid; gap: var(--space-2); padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.relate > :last-child { justify-self: start; }
.rel-group { display: grid; gap: 4px; }
.rel-group ul, .comments, .plain, .runs { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.rel-group li { display: flex; gap: var(--space-2); align-items: center; font-size: var(--text-sm); min-width: 0; }
.state-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: var(--text-faint); }
.link { flex: 1 1 auto; min-width: 0; padding: 0; border: 0; background: none; color: var(--text); font: inherit; text-align: start; cursor: pointer; overflow-wrap: anywhere; }
.link:hover { color: var(--accent); text-decoration: underline; }
.icon-btn { display: inline-grid; place-items: center; flex-shrink: 0; width: 24px; height: 24px; padding: 0; border: 0; border-radius: var(--radius-sm); background: none; color: var(--text-dim); cursor: pointer; }
.icon-btn:hover { background: var(--surface-2); color: var(--text); }
.add-comment { display: grid; gap: var(--space-1); }
.add-comment > :last-child:not(:first-child) { justify-self: end; }
.comments li { display: grid; gap: 4px; padding: var(--space-2) var(--space-3); border-radius: var(--radius); background: var(--surface-2); min-width: 0; overflow-wrap: anywhere; }
.by { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; color: var(--text-dim); font-size: var(--text-xs); }
.by strong { color: var(--text); font-weight: var(--weight-medium); }
.plain li { font-size: var(--text-sm); overflow-wrap: anywhere; }
.run { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 2px var(--space-2); padding: var(--space-2) 0; border-top: 1px solid var(--border); font-size: var(--text-sm); }
.run:first-child { border-top: 0; padding-top: 0; }
.run-who { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: var(--weight-medium); }
.run-open { grid-column: 3; grid-row: 1; display: inline-flex; align-items: center; color: var(--accent); text-decoration: none; font-size: var(--text-xs); }
.run-open:hover { text-decoration: underline; }
.run-when { grid-column: 1 / -1; color: var(--text-dim); font-size: var(--text-xs); }
.run-when:empty { display: none; }
.run-note { grid-column: 1 / -1; color: var(--text-dim); font-size: var(--text-xs); overflow-wrap: anywhere; }
.timeline { display: grid; gap: var(--space-2); margin: 0; padding: 0 0 0 var(--space-3); list-style: none; border-inline-start: 2px solid var(--border); font-size: var(--text-sm); }
.timeline li { display: grid; gap: 1px; position: relative; }
.timeline li::before { content: ''; position: absolute; left: calc(-1 * var(--space-3) - 6px); top: 5px; width: 10px; height: 10px; border-radius: 50%; background: var(--accent); }
.when { color: var(--text-dim); font-size: var(--text-xs); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.late { color: var(--danger); font-weight: var(--weight-medium); }
</style>
