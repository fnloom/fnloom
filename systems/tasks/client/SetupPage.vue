<script setup lang="ts">
/**
 * The tasks setup (`/s/tasks/setup/<tab>`): boards (name, colour, default type, spend cap, pause-all, and who is on
 * them with which role: viewer, editor or admin), task types (fields, measures, instructions, done checks and review,
 * in the app's editor for the type), categories (label and colour), players (people and services outside the hub),
 * executors (what does a task's work, and its limits; saving one saves its `tasks/executor` fn) and repeats (each series, with Stop). Each saves
 * with its setup fn as the person's own run, and Remove asks first. Only a board's admin changes a board.
 */
import { Json } from '@fnloom/core';
import type { PageViewOf } from '@fnloom/sdk';
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { BOARD_ROLES, type BoardMember, type TasksContract } from '../shared/index.ts';
import { provideTasks } from './context.ts';
import PromptDialog from './parts/PromptDialog.vue';
import { EXECUTOR_ARGS, problemText, readTasks, TYPE_ARGS, type ReadResult } from './state.ts';

const props = defineProps<PageViewOf<TasksContract>>();
const host = props.host;
const tasks = provideTasks(host);
const { setup, actions } = tasks;
const { Frame, Button, Input, Textarea, Select, Dialog, ValueEditor, LoadState, Empty, Badge } = host.components;
onBeforeUnmount(() => { actions.close(); });
watch(tasks.version, () => { void setup.load(); });

const TABS = [
  { key: 'boards', label: 'Boards' }, { key: 'types', label: 'Task types' }, { key: 'categories', label: 'Categories' }, { key: 'players', label: 'Players' }, { key: 'executors', label: 'Executors' }, { key: 'repeats', label: 'Repeats' },
] as const;
type Tab = (typeof TABS)[number]['key'];
const tab = computed((): Tab => TABS.find((t) => t.key === props.path[0])?.key ?? 'boards');
const goTab = (key: Tab) => { host.go({ page: 'setup', path: [key] }); };

// ── repeats ──────────────────────────────────────────────────────────────────
const series = shallowRef<ReadResult<'repeats'>['series']>([]);
const seriesProblem = ref('');
async function loadSeries(): Promise<void> {
  try { series.value = (await readTasks(host, 'repeats', {})).series; seriesProblem.value = ''; } catch (error) { seriesProblem.value = problemText(error, 'The repeats could not be read.'); }
}
watch([tab, tasks.version], () => { if (tab.value === 'repeats') { void loadSeries(); } }, { immediate: true });
async function stopSeries(id: string, name: string): Promise<void> {
  await actions.run('tasks/repeat_stop', { series: id }, `Stopped repeating ${name}`);
  tasks.changed();
}

/** Remove one, after asking. */
async function remove(kind: Exclude<Tab, 'repeats'>, id: string, name: string): Promise<void> {
  const sure = await tasks.ask(`Remove ${name}?`, 'Type "remove" to remove it', true);
  if (sure?.trim().toLowerCase() !== 'remove') { return; }
  await actions.run('tasks/setup_remove', { kind, id }, `Removed ${name}`);
  tasks.changed();
}

// ── boards ───────────────────────────────────────────────────────────────────
const boardOpen = ref(false);
const boardId = ref<string | undefined>(undefined);
const boardDraft = ref({ name: '', description: '', color: '#5b7bd5', defaultType: '', spendCap: '', paused: false });
const members = ref<BoardMember[]>([]);
function editBoard(id?: string): void {
  const b = setup.boards.value.find((one) => one.id === id)?.value;
  boardId.value = id;
  boardDraft.value = { name: b?.name ?? '', description: b?.description ?? '', color: b?.color ?? '#5b7bd5', defaultType: b?.defaultType ?? '', spendCap: b?.spendCap === undefined ? '' : String(b.spendCap), paused: b?.paused ?? false };
  members.value = (b?.members ?? []).map((m) => ({ ...m }));
  boardOpen.value = true;
}
async function saveBoard(): Promise<void> {
  const d = boardDraft.value;
  const cap = Number(d.spendCap);
  const outcome = await actions.run('tasks/board_save', {
    ...(boardId.value === undefined ? {} : { id: boardId.value }), name: d.name.trim(), description: d.description, color: d.color,
    ...(d.defaultType === '' ? {} : { defaultType: d.defaultType }), ...(d.spendCap.trim() !== '' && Number.isFinite(cap) ? { spendCap: cap } : {}), paused: d.paused,
    members: members.value.filter((m) => m.actor.trim() !== ''),
  }, boardId.value === undefined ? `Made ${d.name}` : `Saved ${d.name}`);
  if (outcome.ok) { boardOpen.value = false; }
  tasks.changed();
}
const typeChoices = computed(() => [{ value: '', label: 'None' }, ...setup.types.value.map((t) => ({ value: t.value.key, label: t.value.label }))]);
const roleChoices = BOARD_ROLES.map((r) => ({ value: r, label: r === 'viewer' ? 'Can look' : r === 'editor' ? 'Can change tasks' : 'Admin' }));
const kindChoices = [{ value: 'person', label: 'Person' }, { value: 'group', label: 'Group' }];

// ── types and executors: the app's editor for their fns' args ────────────────
const typeArgs = TYPE_ARGS;
const executorArgs = EXECUTOR_ARGS;
const editorOpen = ref(false);
const editorKind = ref<'types' | 'executors'>('types');
const editorValue = shallowRef<Json | undefined>(undefined);
function editType(id?: string): void {
  const t = setup.types.value.find((one) => one.id === id);
  const { owner: _owner, ...rest } = t?.value ?? { key: '', label: '', fields: [], measures: [], doneChecks: [], review: 'never' as const, owner: '' };
  editorKind.value = 'types';
  editorValue.value = Json.parse(JSON.parse(JSON.stringify({ ...(id === undefined ? {} : { id }), ...rest })));
  editorOpen.value = true;
}
function editExecutor(id?: string): void {
  const e = setup.executors.value.find((one) => one.id === id);
  const { owner: _owner, ...rest } = e?.value ?? { name: '', target: { kind: 'fn' as const }, trigger: 'on-request' as const, approval: 'each' as const, limits: {}, enabled: true, owner: '' };
  editorKind.value = 'executors';
  editorValue.value = Json.parse(JSON.parse(JSON.stringify({ ...(id === undefined ? {} : { id }), ...rest })));
  editorOpen.value = true;
}
async function saveEditor(): Promise<void> {
  if (editorValue.value === undefined || typeof editorValue.value !== 'object' || editorValue.value === null || Array.isArray(editorValue.value)) { return; }
  const fn = editorKind.value === 'types' ? 'tasks/type_save' : 'tasks/executor_save';
  const outcome = await actions.run(fn, editorValue.value, editorKind.value === 'types' ? 'Saved the task type' : 'Saved the executor');
  if (outcome.ok) { editorOpen.value = false; }
  tasks.changed();
}

// ── categories ───────────────────────────────────────────────────────────────
const catOpen = ref(false);
interface CategoryDraft { id: string | undefined; key: string; label: string; color: string; parent: string; board: string }
const catDraft = ref<CategoryDraft>({ id: undefined, key: '', label: '', color: '#5b7bd5', parent: '', board: '' });
function editCategory(id?: string): void {
  const c = setup.categories.value.find((one) => one.id === id)?.value;
  catDraft.value = { id, key: c?.key ?? '', label: c?.label ?? '', color: c?.color ?? '#5b7bd5', parent: c?.parent ?? '', board: c?.board ?? '' };
  catOpen.value = true;
}
async function saveCategory(): Promise<void> {
  const d = catDraft.value;
  const outcome = await actions.run('tasks/category_save', { ...(d.id === undefined ? {} : { id: d.id }), key: d.key.trim(), label: d.label.trim(), color: d.color, ...(d.parent === '' ? {} : { parent: d.parent }), ...(d.board === '' ? {} : { board: d.board }) }, `Saved ${d.label}`);
  if (outcome.ok) { catOpen.value = false; }
  tasks.changed();
}
const keyOk = (key: string) => /^[a-z0-9][a-z0-9-]*$/.test(key.trim());
const parentChoices = computed(() => [{ value: '', label: 'None' }, ...setup.categories.value.filter((c) => c.id !== catDraft.value.id).map((c) => ({ value: c.value.key, label: c.value.label }))]);
const boardChoices = computed(() => [{ value: '', label: 'Every board' }, ...setup.boards.value.filter((b) => b.role === 'admin').map((b) => ({ value: b.id, label: b.value.name }))]);

// ── players ──────────────────────────────────────────────────────────────────
const playerOpen = ref(false);
interface PlayerDraft { id: string | undefined; name: string; about: string; contact: string; notify: string }
const playerDraft = ref<PlayerDraft>({ id: undefined, name: '', about: '', contact: '', notify: '' });
function editPlayer(id?: string): void {
  const p = setup.players.value.find((one) => one.id === id)?.value;
  playerDraft.value = { id, name: p?.name ?? '', about: p?.about ?? '', contact: p?.contact ?? '', notify: p?.notify ?? '' };
  playerOpen.value = true;
}
async function savePlayer(): Promise<void> {
  const d = playerDraft.value;
  const outcome = await actions.run('tasks/player_save', { ...(d.id === undefined ? {} : { id: d.id }), name: d.name.trim(), about: d.about, contact: d.contact, notify: d.notify }, `Saved ${d.name}`);
  if (outcome.ok) { playerOpen.value = false; }
  tasks.changed();
}
const targetWords = (t: { kind: string; fn?: string | undefined; chat?: string | undefined; folder?: string | undefined }) => (t.kind === 'fn' ? `Runs ${t.fn ?? 'a fn'}` : t.kind === 'chat' ? `Asks the chat ${t.chat ?? ''}` : `Claude Code in ${t.folder ?? 'a folder'}`);
</script>

<template>
  <component :is="Frame" title="Task setup" description="Boards and who is on them, task types, categories, players and executors." width="wide">
    <template #crumb>
      <a :href="host.href({ page: 'home' })" @click.prevent="host.go({ page: 'home' })">Tasks</a>
    </template>
    <nav class="tabs" aria-label="Setup" data-testid="setup-tabs">
      <a v-for="t in TABS" :key="t.key" :href="host.href({ page: 'setup', path: [t.key] })" class="tab" :aria-current="tab === t.key ? 'page' : undefined" :data-testid="`setup-tab-${t.key}`" @click.prevent="goTab(t.key)">{{ t.label }}</a>
    </nav>
    <component :is="LoadState" :loading="!setup.loaded.value && setup.problem.value === ''" :problem="setup.problem.value" :ready="setup.loaded.value" :empty="false" @retry="setup.load()">
      <section v-if="tab === 'boards'" class="tab-body" data-testid="setup-boards">
        <div class="bar"><p>Every task is on one board. A board's people see its tasks; editors change them; admins change the board.</p><component :is="Button" variant="primary" icon="plus" data-testid="setup-add" @click="editBoard()">New board</component></div>
        <ul class="cards">
          <li v-for="b in setup.boards.value" :key="b.id" class="card">
            <div class="card-head"><span class="swatch" :style="{ background: b.value.color ?? 'var(--accent)' }" /><strong>{{ b.value.name }}</strong><component :is="Badge" :tone="b.role === 'admin' ? 'accent' : 'neutral'">{{ b.role === 'admin' ? 'Admin' : b.role === 'editor' ? 'Editor' : 'Viewer' }}</component><component :is="Badge" v-if="b.value.paused" tone="warn">Paused</component></div>
            <p v-if="b.value.description" class="dim">{{ b.value.description }}</p>
            <p class="dim">{{ b.value.members.length === 0 ? 'Only its owner' : `${b.value.members.length + 1} people and groups` }}<template v-if="b.value.spendCap !== undefined"> · spend cap ${{ b.value.spendCap }}</template></p>
            <div class="card-actions">
              <component :is="Button" size="sm" variant="ghost" icon="list" @click="host.go({ page: 'board', query: { board: b.id } })">Open</component>
              <component :is="Button" v-if="b.role === 'admin'" size="sm" variant="secondary" icon="edit" @click="editBoard(b.id)">Change</component>
              <component :is="Button" v-if="b.role === 'admin'" size="sm" variant="ghost" icon="trash" @click="remove('boards', b.id, b.value.name)">Remove</component>
            </div>
          </li>
        </ul>
      </section>

      <section v-else-if="tab === 'types'" class="tab-body" data-testid="setup-types">
        <div class="bar"><p>A type gives its tasks their own fields and measures, says how to do one, and what must hold before one is done.</p><component :is="Button" variant="primary" icon="plus" data-testid="setup-add" @click="editType()">New type</component></div>
        <component :is="Empty" v-if="setup.types.value.length === 0" title="No task types yet" body="Tasks work without one; add a type for work you do often." icon="layers" />
        <ul class="cards">
          <li v-for="t in setup.types.value" :key="t.id" class="card">
            <div class="card-head"><span class="swatch" :style="{ background: t.value.color ?? 'var(--text-faint)' }" /><strong>{{ t.value.label }}</strong><code>{{ t.value.key }}</code></div>
            <p v-if="t.value.description" class="dim">{{ t.value.description }}</p>
            <p class="dim">{{ t.value.fields.length }} fields · {{ t.value.measures.length }} measures · {{ t.value.doneChecks.length }} done checks · review {{ t.value.review === 'never' ? 'never' : t.value.review === 'agents' ? 'when an agent finishes it' : 'always' }}</p>
            <div class="card-actions">
              <component :is="Button" size="sm" variant="secondary" icon="edit" @click="editType(t.id)">Change</component>
              <component :is="Button" size="sm" variant="ghost" icon="trash" @click="remove('types', t.id, t.value.label)">Remove</component>
            </div>
          </li>
        </ul>
      </section>

      <section v-else-if="tab === 'categories'" class="tab-body" data-testid="setup-categories">
        <div class="bar"><p>Categories group and colour tasks; a task may have several.</p><component :is="Button" variant="primary" icon="plus" data-testid="setup-add" @click="editCategory()">New category</component></div>
        <ul class="cards">
          <li v-for="c in setup.categories.value" :key="c.id" class="card">
            <div class="card-head"><span class="swatch" :style="{ background: c.value.color ?? 'var(--text-faint)' }" /><strong>{{ c.value.label }}</strong><code>{{ c.value.key }}</code></div>
            <p class="dim">{{ c.value.board === undefined ? 'Every board' : setup.boardName(c.value.board) }}<template v-if="c.value.parent"> · under {{ setup.categoryName(c.value.parent) ?? c.value.parent }}</template></p>
            <div class="card-actions">
              <component :is="Button" size="sm" variant="secondary" icon="edit" @click="editCategory(c.id)">Change</component>
              <component :is="Button" size="sm" variant="ghost" icon="trash" @click="remove('categories', c.id, c.value.label)">Remove</component>
            </div>
          </li>
        </ul>
      </section>

      <section v-else-if="tab === 'players'" class="tab-body" data-testid="setup-players">
        <div class="bar"><p>Players are people or services outside the hub that work is assigned to; whoever holds a task updates it for them.</p><component :is="Button" variant="primary" icon="plus" data-testid="setup-add" @click="editPlayer()">New player</component></div>
        <ul class="cards">
          <li v-for="p in setup.players.value" :key="p.id" class="card">
            <div class="card-head"><strong>{{ p.value.name }}</strong></div>
            <p v-if="p.value.about" class="dim">{{ p.value.about }}</p>
            <p v-if="p.value.contact" class="dim">{{ p.value.contact }}</p>
            <div class="card-actions">
              <component :is="Button" size="sm" variant="secondary" icon="edit" @click="editPlayer(p.id)">Change</component>
              <component :is="Button" size="sm" variant="ghost" icon="trash" @click="remove('players', p.id, p.value.name)">Remove</component>
            </div>
          </li>
        </ul>
      </section>

      <section v-else-if="tab === 'repeats'" class="tab-body" data-testid="setup-repeats">
        <div class="bar"><p>Repeating tasks: each series makes a new task on the calendar or a while after the last one is done, and skips while the last is still open. Set one from a task's Repeat….</p></div>
        <p v-if="seriesProblem" class="dim">{{ seriesProblem }}</p>
        <component :is="Empty" v-else-if="series.length === 0" title="No repeats yet" body="Open a task and choose Repeat…, or tick Repeat it on a new task." icon="refresh" />
        <ul class="cards">
          <li v-for="one in series" :key="one.id" class="card">
            <div class="card-head"><strong>{{ one.name }}</strong><component :is="Badge" :tone="one.stopped ? 'neutral' : 'ok'">{{ one.stopped ? 'Stopped' : 'On' }}</component></div>
            <p class="dim">{{ one.anchor === 'calendar' ? 'On the calendar' : 'After the last one is done' }} · {{ setup.boardName(one.board) ?? one.board }}</p>
            <p class="dim">Made {{ one.made }}, skipped {{ one.skipped }}<template v-if="one.lastNote"> · {{ one.lastNote }}</template></p>
            <p v-if="one.condition" class="dim">Only when: {{ one.condition }}</p>
            <div class="card-actions">
              <component :is="Button" v-if="one.lastTask" size="sm" variant="ghost" icon="check" @click="host.go({ page: 'task', path: [one.lastTask] })">The last one</component>
              <component :is="Button" v-if="!one.stopped" size="sm" variant="ghost" icon="stop" @click="stopSeries(one.id, one.name)">Stop</component>
            </div>
          </li>
        </ul>
      </section>

      <section v-else class="tab-body" data-testid="setup-executors">
        <div class="bar"><p>An executor does a task's work (a fn or agent, a chat, or Claude Code in a folder) and reports to its assignee, within its limits.</p><component :is="Button" variant="primary" icon="plus" data-testid="setup-add" @click="editExecutor()">New executor</component></div>
        <ul class="cards">
          <li v-for="e in setup.executors.value" :key="e.id" class="card">
            <div class="card-head"><strong>{{ e.value.name }}</strong><component :is="Badge" :tone="e.value.enabled ? 'ok' : 'neutral'">{{ e.value.enabled ? 'On' : 'Off' }}</component></div>
            <p class="dim">{{ targetWords(e.value.target) }} · {{ e.value.trigger === 'when-ready' ? 'starts when ready' : e.value.trigger === 'on-request' ? 'starts when asked' : 'starts at the scheduled time' }} · asks {{ e.value.approval === 'each' ? 'before each run' : e.value.approval === 'once' ? 'once' : 'never' }}</p>
            <p class="dim"><template v-if="e.value.limits.spendPerRun !== undefined">${{ e.value.limits.spendPerRun }} a run · </template><template v-if="e.value.limits.runsPerDay !== undefined">{{ e.value.limits.runsPerDay }} runs a day · </template>{{ e.value.limits.concurrency ?? 1 }} at once</p>
            <div class="card-actions">
              <component :is="Button" size="sm" variant="secondary" icon="edit" @click="editExecutor(e.id)">Change</component>
              <component :is="Button" size="sm" variant="ghost" icon="trash" @click="remove('executors', e.id, e.value.name)">Remove</component>
            </div>
          </li>
        </ul>
      </section>
    </component>

    <component :is="Dialog" v-model:open="boardOpen" :title="boardId === undefined ? 'New board' : 'Change the board'" width="36rem" data-testid="board-dialog">
      <div class="form">
        <component :is="Input" v-model="boardDraft.name" label="Name" required />
        <component :is="Textarea" v-model="boardDraft.description" label="What it is for" :rows="2" />
        <div class="two">
          <label class="field">Colour<input v-model="boardDraft.color" type="color"></label>
          <component :is="Select" v-model="boardDraft.defaultType" :options="typeChoices" label="Default type" />
        </div>
        <div class="two">
          <component :is="Input" v-model="boardDraft.spendCap" type="number" label="Spend cap for its executors (USD)" />
          <label class="check"><input v-model="boardDraft.paused" type="checkbox">Pause all its executors</label>
        </div>
        <fieldset>
          <legend>People and groups</legend>
          <div v-for="(m, i) in members" :key="i" class="member">
            <component :is="Input" v-model="m.actor" label="Actor id" hide-label placeholder="Actor id" />
            <component :is="Select" v-model="m.kind" :options="kindChoices" label="Kind" hide-label size="sm" />
            <component :is="Select" v-model="m.role" :options="roleChoices" label="Role" hide-label size="sm" />
            <component :is="Button" size="sm" variant="ghost" icon="x" :aria-label="`Remove ${m.actor}`" @click="members.splice(i, 1)" />
          </div>
          <component :is="Button" size="sm" variant="ghost" icon="plus" @click="members.push({ actor: '', kind: 'person', role: 'editor' })">Add someone</component>
        </fieldset>
      </div>
      <template #footer>
        <component :is="Button" variant="ghost" @click="boardOpen = false">Cancel</component>
        <component :is="Button" variant="primary" :disabled="boardDraft.name.trim() === ''" @click="saveBoard">Save</component>
      </template>
    </component>

    <component :is="Dialog" v-model:open="editorOpen" :title="editorKind === 'types' ? 'Task type' : 'Executor'" width="44rem" data-testid="editor-dialog">
      <component :is="ValueEditor" v-model="editorValue" :type="editorKind === 'types' ? typeArgs : executorArgs" />
      <template #footer>
        <component :is="Button" variant="ghost" @click="editorOpen = false">Cancel</component>
        <component :is="Button" variant="primary" @click="saveEditor">Save</component>
      </template>
    </component>

    <component :is="Dialog" v-model:open="catOpen" :title="catDraft.id === undefined ? 'New category' : 'Change the category'" data-testid="category-dialog">
      <div class="form">
        <component :is="Input" v-model="catDraft.label" label="Name" required />
        <component :is="Input" v-model="catDraft.key" label="Key" hint="Lowercase words with dashes, such as follow-up." :error="catDraft.key !== '' && !keyOk(catDraft.key) ? 'Use lowercase letters, numbers and dashes.' : undefined" />
        <div class="two">
          <label class="field">Colour<input v-model="catDraft.color" type="color"></label>
          <component :is="Select" v-model="catDraft.parent" :options="parentChoices" label="Under" />
        </div>
        <component :is="Select" v-model="catDraft.board" :options="boardChoices" label="For" />
      </div>
      <template #footer>
        <component :is="Button" variant="ghost" @click="catOpen = false">Cancel</component>
        <component :is="Button" variant="primary" :disabled="catDraft.label.trim() === '' || !keyOk(catDraft.key)" @click="saveCategory">Save</component>
      </template>
    </component>

    <component :is="Dialog" v-model:open="playerOpen" :title="playerDraft.id === undefined ? 'New player' : 'Change the player'" data-testid="player-dialog">
      <div class="form">
        <component :is="Input" v-model="playerDraft.name" label="Name" required />
        <component :is="Textarea" v-model="playerDraft.about" label="About them" :rows="2" />
        <component :is="Input" v-model="playerDraft.contact" label="How to reach them" />
        <component :is="Input" v-model="playerDraft.notify" label="How they hear about their work" />
      </div>
      <template #footer>
        <component :is="Button" variant="ghost" @click="playerOpen = false">Cancel</component>
        <component :is="Button" variant="primary" :disabled="playerDraft.name.trim() === ''" @click="savePlayer">Save</component>
      </template>
    </component>
    <PromptDialog />
  </component>
</template>

<style scoped>
.tabs { display: flex; flex-wrap: wrap; gap: 0 var(--space-1); margin-bottom: var(--space-3); border-bottom: 1px solid var(--border); }
.tab { padding: var(--space-2) var(--space-3); color: var(--text-dim); text-decoration: none; border-bottom: 2px solid transparent; white-space: nowrap; }
.tab[aria-current='page'] { color: var(--text); border-bottom-color: var(--accent); }
.tab-body { display: grid; gap: var(--space-3); }
.bar { display: flex; flex-wrap: wrap; gap: var(--space-2); justify-content: space-between; align-items: center; }
.bar p { margin: 0; color: var(--text-dim); font-size: var(--text-sm); max-width: 44rem; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 18rem), 1fr)); gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.card { display: grid; align-content: start; gap: var(--space-1); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); min-width: 0; }
.card-head { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.card-head code { color: var(--text-dim); font-size: var(--text-xs); }
.card p { margin: 0; overflow-wrap: anywhere; }
.card-actions { display: flex; flex-wrap: wrap; gap: var(--space-1); margin-top: var(--space-1); }
.swatch { width: 12px; height: 12px; border-radius: 3px; }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.form { display: grid; gap: var(--space-3); }
.two { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: var(--space-3); align-items: end; }
.field { display: grid; gap: 4px; font-size: var(--text-sm); color: var(--text-dim); }
.field input { width: 4rem; height: 2rem; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-sm); background: none; }
.check { display: flex; gap: var(--space-2); align-items: center; font-size: var(--text-sm); }
fieldset { display: grid; gap: var(--space-2); border: 0; margin: 0; padding: 0; min-width: 0; }
legend { padding: 0; margin-bottom: var(--space-1); font-size: var(--text-sm); color: var(--text-dim); }
.member { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto; gap: var(--space-1); align-items: center; }
@media (max-width: 520px) { .member { grid-template-columns: minmax(0, 1fr) auto; } }
</style>
