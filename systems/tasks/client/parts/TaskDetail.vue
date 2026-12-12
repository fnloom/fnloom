<script setup lang="ts">
/**
 * One task in full, as a view's side panel (`?task=`) and as its own page: every field; its relations by kind (what it
 * is part of, its steps, what it waits for, what waits for it, related, duplicates, repeats, found while doing), each
 * opening its task, with Add a relation (the app's record picker) and remove; comments with a box to add one;
 * attachments; the history of its state changes; its estimate against what it took, with the suggestion learned from
 * similar finished tasks; and the runs that worked on it with what they spent. A board editor changes the name,
 * priority and due date in place and the rest with Edit; a viewer only reads.
 */
import { computed, ref, shallowRef, watch } from 'vue';
import { RunId } from '@fnloom/core';
import { normalRelation, RELATION_KINDS, RELATION_WORDS, TASK_STATES, type Direction, type RelationKind, type TaskBrief } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { nextStates } from '../logic/board.ts';
import { assigneeLabel, dateWords, dueWords, durationWords, PRIORITY_LABELS, STATE_LABELS, usd } from '../logic/format.ts';
import { problemText, readTasks, type ReadResult } from '../state.ts';
import AssignDialog from './AssignDialog.vue';
import StateBadge from './StateBadge.vue';
import RepeatDialog from './RepeatDialog.vue';
import TaskForm from './TaskForm.vue';

const props = defineProps<{ id: string; panel?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const tasks = useTasks();
const { host, setup, me, now, actions, version } = tasks;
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

// ── inline edits ─────────────────────────────────────────────────────────────
async function change(fields: Record<string, unknown>, label: string): Promise<void> {
  const v = view.value;
  if (v === undefined) { return; }
  await actions.run('tasks/update', { tasks: [{ id: v.id, expect: v.version, ...fields }] }, label);
  tasks.changed();
}
const naming = ref(false);
const name = ref('');
const startName = () => { name.value = task.value?.name ?? ''; naming.value = true; };
async function saveName(): Promise<void> {
  naming.value = false;
  const next = name.value.trim();
  if (next !== '' && next !== task.value?.name) { await change({ name: next }, 'Renamed the task'); }
}
const priorities = Object.entries(PRIORITY_LABELS).map(([value, label]) => ({ value, label }));
const dueDay = computed(() => { const d = task.value?.due; if (d === undefined) { return ''; } const p = (n: number) => String(n).padStart(2, '0'); return `${String(d.getFullYear())}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; });
function setDue(event: Event): void {
  const value = event.target instanceof HTMLInputElement ? event.target.value : '';
  void change(value === '' ? { clear: ['due'] } : { due: value }, value === '' ? 'Cleared the due date' : 'Changed the due date');
}
const moves = computed(() => [{ value: '', label: 'Move to…' }, ...(task.value === undefined ? [] : nextStates(task.value.state, setup.statesOf(task.value.type)).map((s) => ({ value: s, label: STATE_LABELS[s] })))]);
async function move(value: string): Promise<void> {
  const b = brief.value;
  const state = TASK_STATES.find((s) => s === value);
  if (b !== undefined && state !== undefined) { await tasks.move(b, state); }
}
const assigning = ref(false);
const editing = ref(false);

// ── executors and repeats ────────────────────────────────────────────────────
const executorName = (id: string) => setup.executors.value.find((e) => e.id === id)?.value.name ?? id;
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

// ── comments and attachments ─────────────────────────────────────────────────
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
  return keys.map((key) => {
    const label = key === 'time' ? 'Time' : key === 'cost' ? 'Cost' : type.value?.measures.find((m) => m.key === key)?.label ?? key;
    const estimate = key === 'time' ? t.estimate?.time : key === 'cost' ? t.estimate?.cost : custom(t.estimate?.custom, key);
    const actual = key === 'time' ? t.actual?.time : key === 'cost' ? (t.actual?.cost ?? 0) + (t.spent ?? 0) || undefined : custom(t.actual?.custom, key);
    const s = suggestion.value.find((one) => one.measure === key);
    const suggested = s?.value === undefined ? undefined : `${words(key, s.value)}${s.low !== undefined && s.high !== undefined ? ` (${words(key, s.low)} to ${words(key, s.high)})` : ''}, from ${String(s.basedOn)} like it`;
    return { key, label, estimate: words(key, estimate), actual: words(key, actual), over: estimate !== undefined && actual !== undefined && actual > estimate, suggested };
  });
});
const fieldValue = (key: string) => task.value?.fields?.find((f) => f.field === key)?.value;
const facts = computed(() => {
  const t = task.value;
  if (t === undefined) { return []; }
  return [
    ['Board', setup.boardName(t.board) ?? t.board],
    ['Type', t.type === undefined ? 'None' : setup.typeName(t.type) ?? t.type],
    ['Executor', t.executor === undefined ? 'None' : setup.executors.value.find((e) => e.id === t.executor)?.value.name ?? t.executor],
    ['Start', t.start === undefined ? '—' : dateWords(t.start, now.value, { time: true })],
    ['Scheduled', t.scheduled === undefined ? '—' : dateWords(t.scheduled, now.value, { time: true })],
    ['Started', t.startedAt === undefined ? '—' : dateWords(t.startedAt, now.value, { time: true })],
    ['Done', t.doneAt === undefined ? '—' : dateWords(t.doneAt, now.value, { time: true })],
    ['Made by', `${t.createdBy.by === 'agent' ? 'An agent' : t.createdBy.by === 'system' ? 'The system' : 'A person'} (${t.createdBy.actor})`],
    ['How it came', t.source.how === 'made' ? 'Made' : t.source.how === 'repeat' ? 'A repeat' : t.source.how === 'split' ? 'Split from another' : t.source.how === 'discovered' ? 'Found while doing another' : 'Imported'],
    ...(view.value?.slack === undefined ? [] : [['Slack', durationWords(view.value.slack)]]),
    ...(view.value?.claimedBy === undefined ? [] : [['Claimed by', `${view.value.claimedBy}${view.value.claimedUntil === undefined ? '' : ` until ${dateWords(view.value.claimedUntil, now.value, { time: true })}`}`]]),
  ];
});
const color = (key: string) => setup.category(key)?.color ?? 'var(--text-faint)';
const open = (id: string) => { tasks.openTask(id); };
const runOf = (run: string) => RunId.safeParse(run);
const runHref = (run: string) => { const id = runOf(run); return id.success ? host.runHref(id.data) : undefined; };
const goRun = (run: string) => { const id = runOf(run); if (id.success) { host.goRun(id.data); } };
</script>

<template>
  <article class="detail" :class="{ panel }" data-testid="task-detail">
    <component :is="LoadState" :loading="loading" :problem="problem" :ready="task !== undefined" :empty="false" @retry="load">
      <template v-if="task && view">
        <header class="head">
          <div class="title">
            <input v-if="naming" v-model="name" class="name-input" aria-label="Task name" data-testid="detail-name-input" @keydown.enter="saveName" @keydown.esc="naming = false" @blur="saveName">
            <h2 v-else class="name" data-testid="detail-name">
              {{ task.name }}
              <button v-if="editable" type="button" class="icon-btn" aria-label="Rename" @click="startName"><component :is="Icon" name="edit" :size="14" /></button>
            </h2>
            <StateBadge :state="task.state" :blocked="view.blockedBy.length > 0" :ready="view.ready" :critical="view.critical" />
          </div>
          <div class="head-actions">
            <component :is="Button" v-if="panel" size="sm" variant="ghost" icon="external" data-testid="detail-page" @click="host.go({ page: 'task', path: [view.id] })">Open page</component>
            <component :is="Button" v-if="panel" size="sm" variant="ghost" icon="x" aria-label="Close" data-testid="detail-close" @click="emit('close')" />
          </div>
        </header>
        <div v-if="editable" class="actions" data-testid="detail-actions">
          <component :is="Select" model-value="" :options="moves" label="Move to" hide-label size="sm" data-testid="detail-move" @update:model-value="move" />
          <component :is="Button" v-if="view.ready && task.state === 'open' && !view.claimedBy" size="sm" variant="secondary" icon="hand" @click="brief && tasks.claim(brief)">Claim</component>
          <component :is="Button" size="sm" variant="secondary" icon="user" @click="assigning = true">Assign</component>
          <component :is="Button" size="sm" variant="secondary" icon="edit" data-testid="detail-edit" @click="editing = true">Edit</component>
          <component :is="Button" v-if="canRun" size="sm" variant="secondary" icon="play" data-testid="detail-run" @click="runNow">Run</component>
          <component :is="Button" v-if="!history?.series || history.series.stopped" size="sm" variant="ghost" icon="refresh" data-testid="detail-repeat" @click="repeating = true">Repeat…</component>
        </div>
        <p v-else class="note">You can look at this board's tasks; its admin can make you an editor.</p>

        <dl class="facts">
          <dt>Assigned to</dt><dd>{{ assigneeLabel(task.assignee, me) }}<span v-if="task.assignee" class="dim"> ({{ task.assignee.kind }})</span></dd>
          <dt>Priority</dt>
          <dd>
            <component :is="Select" v-if="editable" :model-value="task.priority" :options="priorities" label="Priority" hide-label size="sm" @update:model-value="(p: string) => change({ priority: p }, 'Changed the priority')" />
            <template v-else>{{ PRIORITY_LABELS[task.priority] }}</template>
          </dd>
          <dt>Due</dt>
          <dd>
            <input v-if="editable" type="date" class="date" :value="dueDay" aria-label="Due date" @change="setDue">
            <span v-if="dueWords(task, now)" :class="{ late: dueWords(task, now)?.late }"> {{ dueWords(task, now)?.text }}</span>
            <template v-if="!editable && !task.due">No due date</template>
          </dd>
          <dt>Categories</dt>
          <dd><span v-for="c in task.categories" :key="c" class="cat"><span class="dot" :style="{ background: color(c) }" />{{ setup.categoryName(c) ?? c }}</span><template v-if="task.categories.length === 0">None</template></dd>
          <template v-for="[label, value] in facts" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></template>
          <template v-for="field in type?.fields ?? []" :key="field.key"><dt>{{ field.label }}</dt><dd>{{ fieldValue(field.key) === undefined ? '—' : String(fieldValue(field.key)) }}</dd></template>
        </dl>

        <section v-if="task.details" class="block"><h3>Details</h3><component :is="Markdown" :source="task.details" /></section>
        <section v-if="task.result" class="block"><h3>Result</h3><component :is="Markdown" :source="task.result" /></section>
        <section v-if="task.reason" class="block"><h3>Why</h3><p>{{ task.reason }}</p></section>
        <section v-if="type?.instructions" class="block"><h3>How to do a {{ type.label.toLowerCase() }}</h3><component :is="Markdown" :source="type.instructions" /></section>

        <section class="block" data-testid="detail-estimates">
          <h3>Estimate and what it took</h3>
          <table class="measures">
            <thead><tr><th scope="col" /><th scope="col">Estimate</th><th scope="col">So far</th><th scope="col">Similar tasks took</th></tr></thead>
            <tbody>
              <tr v-for="m in measures" :key="m.key"><th scope="row">{{ m.label }}</th><td>{{ m.estimate }}</td><td :class="{ late: m.over }">{{ m.actual }}</td><td class="dim">{{ m.suggested ?? 'Not enough finished tasks like it yet' }}</td></tr>
            </tbody>
          </table>
        </section>

        <section class="block" data-testid="detail-relations">
          <div class="block-head">
            <h3>Related tasks</h3>
            <component :is="Button" v-if="editable" size="sm" variant="ghost" icon="link" data-testid="detail-relate" @click="relating = !relating">Add a link</component>
          </div>
          <div v-if="relating" class="relate">
            <component :is="Select" v-model="relateKind" :options="RELATE_CHOICES" label="How it relates" />
            <component :is="RecordPicker" v-model="relateTo" type="tasks/Task" label="Which task" :max="1" placeholder="Search tasks" testid="detail-relate-picker" />
            <component :is="Button" size="sm" variant="primary" :disabled="relateTo.length === 0" @click="relate">Link</component>
          </div>
          <p v-if="groups.length === 0" class="dim">No links to other tasks.</p>
          <div v-for="group in groups" :key="group.direction" class="rel-group">
            <h4>{{ DIRECTION_LABELS[group.direction] }}</h4>
            <ul>
              <li v-for="other in group.tasks" :key="other.id">
                <button type="button" class="link" @click="open(other.id)">{{ other.name }}</button>
                <StateBadge :state="other.state" />
                <button v-if="editable && relationOf(group.direction, other.id)" type="button" class="icon-btn" :aria-label="`Remove the link to ${other.name}`" @click="unrelate(group.direction, other)"><component :is="Icon" name="x" :size="14" /></button>
              </li>
            </ul>
          </div>
        </section>

        <section class="block" data-testid="detail-comments">
          <h3>Comments</h3>
          <div v-if="editable" class="add-comment">
            <component :is="Textarea" v-model="comment" label="Add a comment" hide-label placeholder="Add a comment" :rows="2" />
            <component :is="Button" size="sm" variant="secondary" :disabled="comment.trim() === ''" data-testid="detail-comment" @click="addComment">Comment</component>
          </div>
          <p v-if="comments.length === 0" class="dim">No comments yet.</p>
          <ul class="comments">
            <li v-for="c in comments" :key="c.id">
              <p class="by"><component :is="Icon" :name="c.byKind === 'agent' ? 'cpu' : 'user'" :size="13" /> {{ c.byName ?? c.by }} · {{ dateWords(c.at, now, { time: true }) }}</p>
              <component :is="Markdown" :source="c.body" />
            </li>
          </ul>
        </section>

        <section class="block" data-testid="detail-attachments">
          <div class="block-head">
            <h3>Attachments</h3>
            <component :is="Button" v-if="editable" size="sm" variant="ghost" icon="paperclip" @click="attaching = !attaching">Attach</component>
          </div>
          <div v-if="attaching" class="relate">
            <component :is="Input" v-model="attachName" label="Name" />
            <component :is="Input" v-model="attachUri" label="Where it is (a link or a hub resource)" />
            <component :is="Button" size="sm" variant="primary" :disabled="attachName.trim() === '' || attachUri.trim() === ''" @click="attach">Attach</component>
          </div>
          <p v-if="(got?.attachments.length ?? 0) === 0" class="dim">Nothing attached.</p>
          <ul class="plain">
            <li v-for="a in got?.attachments ?? []" :key="a.uri"><component :is="Icon" name="paperclip" :size="13" /> <a :href="a.uri.startsWith('http') ? a.uri : undefined" target="_blank" rel="noopener">{{ a.name }}</a> <span class="dim">{{ a.uri }}</span></li>
          </ul>
        </section>

        <section v-if="running || (history?.executions?.length ?? 0) > 0 || task.executor" class="block" data-testid="detail-runs">
          <h3>Executor runs</h3>
          <p v-if="task.executor" class="dim">Done by {{ executorName(task.executor) }}<template v-if="running">: {{ execWords(running.status).label.toLowerCase() }} now</template>.</p>
          <ul class="plain">
            <li v-for="(e, i) in history?.executions ?? []" :key="i" class="exec">
              <component :is="Badge" :tone="execWords(e.status).tone" :dot="true" :live="e.status === 'running'">{{ execWords(e.status).label }}</component>
              <span>{{ executorName(e.executor) }}</span>
              <span class="dim">{{ dateWords(e.started, now, { time: true }) }}<template v-if="e.spent > 0"> · {{ usd(e.spent) }}</template></span>
              <a v-if="e.run && runHref(e.run)" :href="runHref(e.run)" @click.prevent="goRun(e.run)">Open the run</a>
              <span v-if="e.note" class="dim note-line">{{ e.note }}</span>
            </li>
          </ul>
        </section>

        <section v-if="history?.series" class="block" data-testid="detail-series">
          <h3>Repeats</h3>
          <p>Part of the series "{{ history.series.name }}", made {{ history.series.anchor === 'calendar' ? 'on the calendar' : 'after the last one is done' }}<template v-if="history.series.stopped">; stopped</template>.</p>
          <component :is="Button" v-if="editable && !history.series.stopped" size="sm" variant="ghost" icon="stop" data-testid="detail-repeat-stop" @click="stopRepeat">Stop repeating</component>
        </section>

        <section class="block" data-testid="detail-history">
          <h3>History</h3>
          <ol class="timeline">
            <li v-for="(t, i) in history?.transitions ?? []" :key="i">
              <span class="when">{{ dateWords(t.at, now, { time: true }) }}</span>
              <span>{{ t.from === undefined ? `Made as ${STATE_LABELS[t.to].toLowerCase()}` : `${STATE_LABELS[t.from]} → ${STATE_LABELS[t.to]}` }} <span class="dim">by {{ t.by }}</span></span>
              <span v-if="t.note" class="dim">{{ t.note }}</span>
            </li>
          </ol>
          <template v-if="(history?.runs.length ?? 0) > 0">
            <h4>Runs that worked on it</h4>
            <ul class="plain">
              <li v-for="r in history?.runs ?? []" :key="r.run"><a :href="runHref(r.run)" @click.prevent="goRun(r.run)">{{ r.run }}</a></li>
            </ul>
            <p class="dim">They spent {{ usd(history?.spent ?? 0) }} in all.</p>
          </template>
        </section>
        <RepeatDialog v-model:open="repeating" :template="template" :name="task.name" />
        <AssignDialog v-model:open="assigning" :task-name="task.name" :current="task.assignee" @assign="(a) => brief && tasks.assign(brief, a)" />
        <TaskForm v-model:open="editing" :edit="{ id: view.id, version: view.version, task }" />
      </template>
    </component>
  </article>
</template>

<style scoped>
.detail { display: grid; gap: var(--space-3); min-width: 0; }
.head { display: flex; justify-content: space-between; gap: var(--space-2); align-items: start; }
.title { display: grid; gap: var(--space-1); min-width: 0; }
.name { display: flex; gap: var(--space-1); align-items: center; margin: 0; font-size: var(--text-xl); overflow-wrap: anywhere; }
.panel .name { font-size: var(--text-lg); }
.name-input { font: inherit; font-size: var(--text-lg); padding: 4px 8px; border: 1px solid var(--accent); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); width: 100%; }
.head-actions { display: flex; gap: var(--space-1); flex-shrink: 0; }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.actions :deep(select) { max-width: 10rem; }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-1) var(--space-3); margin: 0; font-size: var(--text-sm); align-items: center; }
.facts dt { color: var(--text-dim); }
.facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.facts :deep(select) { max-width: 10rem; }
.date { padding: 3px 6px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); font: inherit; }
.cat { display: inline-flex; align-items: center; gap: 4px; margin-inline-end: var(--space-2); }
.dot { width: 8px; height: 8px; border-radius: 50%; }
.block { display: grid; gap: var(--space-2); min-width: 0; padding-top: var(--space-3); border-top: 1px solid var(--border); }
.block h3 { margin: 0; font-size: var(--text-md); }
.block h4 { margin: 0; font-size: var(--text-sm); color: var(--text-dim); font-weight: var(--weight-medium); }
.block p { margin: 0; }
.block-head { display: flex; justify-content: space-between; align-items: center; gap: var(--space-2); }
.measures { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.measures th, .measures td { padding: 4px var(--space-2) 4px 0; text-align: start; border-bottom: 1px solid var(--border); vertical-align: top; }
.measures thead th { color: var(--text-dim); font-weight: var(--weight-medium); }
.relate { display: grid; gap: var(--space-2); padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.relate > :last-child { justify-self: start; }
.rel-group ul, .comments, .plain { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.rel-group li { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; font-size: var(--text-sm); }
.link { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; text-align: start; cursor: pointer; overflow-wrap: anywhere; }
.link:hover { text-decoration: underline; }
.icon-btn { display: inline-grid; place-items: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: var(--radius-sm); background: none; color: var(--text-dim); cursor: pointer; }
.icon-btn:hover { background: var(--surface-2); color: var(--text); }
.add-comment { display: grid; gap: var(--space-1); }
.add-comment > :last-child { justify-self: end; }
.comments li { padding: var(--space-2); border-radius: var(--radius); background: var(--surface-2); min-width: 0; overflow-wrap: anywhere; }
.by { display: flex; align-items: center; gap: 4px; color: var(--text-dim); font-size: var(--text-xs); }
.plain li { font-size: var(--text-sm); overflow-wrap: anywhere; }
.timeline { display: grid; gap: var(--space-2); margin: 0; padding: 0 0 0 var(--space-3); list-style: none; border-inline-start: 2px solid var(--border); font-size: var(--text-sm); }
.timeline li { display: grid; gap: 2px; position: relative; }
.timeline li::before { content: ''; position: absolute; left: calc(-1 * var(--space-3) - 6px); top: 5px; width: 10px; height: 10px; border-radius: 50%; background: var(--accent); }
.when { color: var(--text-dim); font-size: var(--text-xs); }
.dim { color: var(--text-dim); }
.exec { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-2); align-items: center; }
.note-line { flex-basis: 100%; }
.late { color: var(--danger); font-weight: var(--weight-medium); }
</style>
