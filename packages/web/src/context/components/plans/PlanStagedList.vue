<script setup lang="ts">
/**
 * A plan's Staged context tab: what its research found and staged, waiting for the person, in sections New / Updates /
 * Conflicts / Duplicates. Each row has a tick, its title and text, its sources as chips (a page's host, a file and its
 * lines), the items it matched, and for an update or a conflict the choice Keep old / Use new / Keep both (Keep old by
 * default). A row a re-check flagged (its source or class changed since it was staged) says so with the diff, and is
 * approved as it is now when ticked again. The footer approves the ticked items, every new one, or every one with its
 * default; the approval runs as the person's own run (`hub/plan_approve`, undone with its turn). Items already
 * decided are listed below, each with what became of it.
 *
 * From the plan's people-only notes (`notes`, read for the viewer): each item's quotes and attachments, and for an
 * update or a conflict the item beside the one it matched, field by field (the proposal diff's rows: what context has
 * now and what the plan found). A re-check's diff is kept in the notes, so it shows again after a reload. After an
 * approval its toast offers Undo, which undoes the approval's turn (every item it added or hid goes back).
 */
import { Json, PlanApproveResult, type PlanApproveArgs, type PlanApproveChoice, type PlanNotesStaged, type PlanRechecked, type PlanStaged, type QualifiedName, type RunId, type TurnId } from '@fnloom/core';
import { HUB_FNS } from '../../../chat/logic/hub-fns.ts';
import { computed, onBeforeUnmount, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../../app/routes.ts';
import { useStores } from '../../../state/stores.ts';
import { PersonRuns, runsDeps } from '../../../system-pages/runs.ts';
import { UiBadge, UiBanner, UiButton, UiEmpty, UiSegmented } from '../../../ui/index.ts';
import {
  approvedLine, approveSelected, asksChoice, decidedStaged, provenanceChip, STAGED_CHOICE_OPTIONS, STAGED_STATE_WORDS, stagedSections,
} from '../../logic/plans.ts';
import { fieldWords, stagedBeside } from '../../logic/plan-notes.ts';
import PlanAttachments from './PlanAttachments.vue';

const props = withDefaults(defineProps<{ run: RunId; staged: readonly PlanStaged[]; notes?: ReadonlyMap<QualifiedName, PlanNotesStaged> }>(), { notes: () => new Map() });
const emit = defineEmits<{ approved: [] }>();

const { chat, context, toasts } = useStores();
const runs = new PersonRuns(runsDeps(chat));
onBeforeUnmount(() => { runs.close(); });

const sections = computed(() => stagedSections({ staged: props.staged }));
const decided = computed(() => decidedStaged({ staged: props.staged }));
const ticked = ref<ReadonlySet<QualifiedName>>(new Set());
const choices = ref<ReadonlyMap<QualifiedName, 'keep_old' | 'use_new' | 'keep_both'>>(new Map());
/** The last approval's re-checks, by item (their diffs; the plan keeps only the flag). */
const rechecked = ref<ReadonlyMap<QualifiedName, PlanRechecked>>(new Map());
const busy = ref<'' | 'selected' | 'new' | 'all'>('');
const waiting = computed(() => sections.value.reduce((sum, section) => sum + section.items.length, 0));
const newCount = computed(() => sections.value.find((section) => section.kind === 'new')?.items.length ?? 0);

function tick(name: QualifiedName, on: boolean): void {
  const next = new Set(ticked.value);
  if (on) next.add(name); else next.delete(name);
  ticked.value = next;
}

function onTick(name: QualifiedName, event: Event): void {
  if (event.target instanceof HTMLInputElement) tick(name, event.target.checked);
}

function choose(name: QualifiedName, choice: 'keep_old' | 'use_new' | 'keep_both'): void {
  choices.value = new Map([...choices.value, [name, choice]]);
}

/** A flagged item: by the last approval (with its diff), or by the plan's own mark with the diff its notes keep. */
function flagged(item: PlanStaged): PlanRechecked | undefined {
  const known = rechecked.value.get(item.name);
  if (known !== undefined) return known.applied ? undefined : known;
  if (item.recheck?.changed !== true) return undefined;
  const diff = props.notes.get(item.name)?.notes?.recheck?.diff;
  return { name: item.name, changed: true, applied: false, ...(diff === undefined ? {} : { diff }) };
}

/** An update or a conflict beside each item it matched that the person may see. */
function beside(item: PlanStaged): Array<{ readonly name: QualifiedName; readonly title: string; readonly rows: ReturnType<typeof stagedBeside> }> {
  if (item.class !== 'updates' && item.class !== 'conflicts') return [];
  const said = props.notes.get(item.name);
  return (said?.matched ?? []).map((match) => ({ name: match.name, title: match.title, rows: stagedBeside(item, said, match) })).filter((one) => one.rows.length > 0);
}

/** Undo an approval: its turn is undone (what it added goes back to staged, what it hid comes back). */
async function undoApproval(turn: TurnId): Promise<void> {
  try {
    await chat.runs.undoTurn.call({ turn });
    toasts.ok('Approval undone');
  } catch (error) {
    toasts.error("Couldn't undo the approval", error instanceof Error ? error.message : undefined);
  }
  await context.plans.show(props.run);
}

async function approve(kind: 'selected' | 'new' | 'all'): Promise<void> {
  if (busy.value !== '') return;
  const confirm = props.staged.filter((item) => flagged(item) !== undefined).map((item) => item.name);
  const picked = new Map<QualifiedName, PlanApproveChoice>(choices.value);
  const args: PlanApproveArgs = kind === 'selected' ? approveSelected(props.run, { staged: props.staged }, ticked.value, picked, confirm) : { run: props.run, all: kind };
  if (kind === 'selected' && (args.items ?? []).length === 0) return;
  busy.value = kind;
  try {
    const outcome = await runs.run(HUB_FNS.plan_approve, Json.parse(args));
    if (!outcome.ok) { toasts.error("Couldn't approve the plan", outcome.problem); return; }
    const result = PlanApproveResult.safeParse(outcome.output);
    if (!result.success) { toasts.error("Couldn't read what the approval did"); return; }
    rechecked.value = new Map(result.data.rechecked.map((one) => [one.name, one]));
    ticked.value = new Set([...ticked.value].filter((name) => result.data.rechecked.some((one) => one.name === name && !one.applied)));
    const turn = runs.lastStarted.value?.turn;
    toasts.push({ tone: 'ok', title: 'Plan approved', body: approvedLine(result.data), ...(turn === undefined ? {} : { action: { label: 'Undo', run: () => { void undoApproval(turn); } } }), duration: 10_000 });
    await context.plans.show(props.run);
    emit('approved');
  } finally {
    busy.value = '';
  }
}
</script>

<template>
  <div class="staged" data-testid="plan-staged">
    <UiEmpty v-if="staged.length === 0" icon="search" title="Nothing staged yet" body="Research on this plan stages the context it finds here, for you to approve." data-testid="plan-staged-empty" />
    <template v-else>
      <p v-if="waiting === 0" class="hint" data-testid="plan-staged-done">Everything staged has been decided.</p>
      <section v-for="section in sections" :key="section.kind" class="section" :data-testid="`plan-staged-${section.kind}`">
        <header class="head"><h3>{{ section.title }} <span class="count">{{ section.items.length }}</span></h3><span class="hint">{{ section.hint }}</span></header>
        <ul class="rows">
          <li v-for="item in section.items" :key="item.name" class="row" data-testid="plan-staged-item" :data-name="item.name" :data-class="item.class">
            <label class="tick">
              <input type="checkbox" :checked="ticked.has(item.name)" :aria-label="`Approve ${item.title}`" data-testid="plan-staged-tick" @change="onTick(item.name, $event)" />
              <span class="title">{{ item.title }}</span>
            </label>
            <UiBanner v-if="flagged(item)" tone="warn" icon="warning" class="flag" data-testid="plan-staged-recheck">
              Re-checked: {{ flagged(item)?.class === undefined ? 'its source changed since it was staged' : `it now ${flagged(item)?.class === 'new' ? 'is new' : `reads as ${flagged(item)?.class}`}` }}. Tick it and approve again to add it as it is now.
              <pre v-if="flagged(item)?.diff" class="diff" data-testid="plan-staged-diff">{{ flagged(item)?.diff }}</pre>
            </UiBanner>
            <p v-if="notes.get(item.name)?.text" class="said" data-testid="plan-staged-text">{{ notes.get(item.name)?.text }}</p>
            <blockquote v-for="(quote, index) in notes.get(item.name)?.notes?.quotes ?? []" :key="`q-${index}`" class="quote" data-testid="plan-staged-quote">{{ quote }}</blockquote>
            <PlanAttachments :attachments="notes.get(item.name)?.notes?.attachments ?? []" />
            <div v-for="pair in beside(item)" :key="pair.name" class="beside" data-testid="plan-staged-beside">
              <table>
                <thead><tr><th scope="col" class="field-col"><span class="sr">Field</span></th><th scope="col">Context has now: {{ pair.title }}</th><th scope="col">The plan found</th></tr></thead>
                <tbody>
                  <tr v-for="row in pair.rows" :key="row.field" :data-field="row.field">
                    <th scope="row" class="field-col">{{ fieldWords(row) }}</th>
                    <td class="before">{{ row.before || '—' }}</td>
                    <td class="after">{{ row.after || '—' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div class="chips">
              <template v-for="(source, index) in item.sources" :key="index">
                <a v-if="provenanceChip(source).href" class="chip" :href="provenanceChip(source).href" :title="provenanceChip(source).title" target="_blank" rel="noopener noreferrer" data-testid="plan-staged-source">{{ provenanceChip(source).label }}</a>
                <span v-else class="chip" :title="provenanceChip(source).title" data-testid="plan-staged-source">{{ provenanceChip(source).label }}</span>
              </template>
              <RouterLink v-for="match in item.matches" :key="match.name" class="chip match" :to="links.contextItem(match.name)" :title="match.reason ?? `Matches ${match.name}`" data-testid="plan-staged-match">
                {{ match.class === 'duplicate' ? 'same as' : match.class === 'updates' ? 'updates' : 'conflicts with' }} {{ match.name }}
              </RouterLink>
            </div>
            <UiSegmented
              v-if="asksChoice(item)" :model-value="choices.get(item.name) ?? 'keep_old'" :options="STAGED_CHOICE_OPTIONS" :label="`What to do with ${item.title}`"
              class="choice" data-testid="plan-staged-choice" @update:model-value="choose(item.name, $event)"
            />
          </li>
        </ul>
      </section>
      <section v-if="decided.length > 0" class="section" data-testid="plan-staged-decided">
        <header class="head"><h3>Decided <span class="count">{{ decided.length }}</span></h3></header>
        <ul class="rows">
          <li v-for="item in decided" :key="item.name" class="row decided" data-testid="plan-staged-decided-item" :data-state="item.state">
            <RouterLink class="title" :to="links.contextItem(item.name)">{{ item.title }}</RouterLink>
            <UiBadge :tone="item.state === 'discarded' || item.state === 'kept_old' ? 'neutral' : item.state === 'pending_group' ? 'warn' : 'ok'">{{ STAGED_STATE_WORDS[item.state] }}</UiBadge>
          </li>
        </ul>
      </section>
    </template>
  </div>
  <div v-if="waiting > 0" class="actions" data-testid="plan-staged-actions">
    <UiButton variant="primary" icon="check" :disabled="ticked.size === 0" :loading="busy === 'selected'" data-testid="plan-approve-selected" @click="approve('selected')">
      Approve selected{{ ticked.size > 0 ? ` (${ticked.size})` : '' }}
    </UiButton>
    <UiButton :disabled="newCount === 0" :loading="busy === 'new'" data-testid="plan-approve-new" @click="approve('new')">Approve all new</UiButton>
    <UiButton variant="ghost" :loading="busy === 'all'" title="Every item with its default: new added, updates and conflicts keep the old item, duplicates dropped" data-testid="plan-approve-all" @click="approve('all')">Approve all</UiButton>
  </div>
</template>

<style scoped>
.staged { display: grid; gap: var(--space-3); min-width: 0; }
.section { display: grid; gap: var(--space-2); min-width: 0; }
.head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-2); }
.head h3 { margin: 0; font-size: var(--text-sm); font-weight: 600; }
.count { color: var(--text-dim); font-weight: 400; }
.hint { margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.rows { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); list-style: none; overflow: hidden; }
.row { display: grid; gap: var(--space-2); padding: var(--space-2) var(--space-3); border-top: 1px solid var(--border); min-width: 0; }
.row:first-child { border-top: 0; }
.row.decided { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.tick { display: flex; align-items: flex-start; gap: var(--space-2); cursor: pointer; min-width: 0; }
.tick input { flex: none; width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--accent); }
.title { font-weight: 500; overflow-wrap: anywhere; }
.chips { display: flex; flex-wrap: wrap; gap: var(--space-1); min-width: 0; }
.chip { max-width: 100%; padding: 1px var(--space-2); border: 1px solid var(--border); border-radius: 999px; color: var(--text-dim); font-size: var(--text-xs); text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip.match { border-style: dashed; }
a.chip:hover { color: var(--text); border-color: var(--text-dim); }
.choice { justify-self: start; max-width: 100%; }
.said { margin: 0; font-size: var(--text-sm); overflow-wrap: anywhere; }
.quote { margin: 0; padding: 2px var(--space-2); border-left: 3px solid var(--border-strong, var(--border)); color: var(--text-dim); font-size: var(--text-xs); font-style: italic; overflow-wrap: anywhere; }
.beside { min-width: 0; overflow-x: auto; }
.beside table { width: 100%; border-collapse: collapse; font-size: var(--text-xs); table-layout: fixed; }
.beside th, .beside td { padding: var(--space-1) var(--space-2); border: 1px solid var(--border); text-align: left; vertical-align: top; overflow-wrap: anywhere; }
.beside thead th { color: var(--text-dim); font-weight: var(--weight-medium); background: var(--surface-2); }
.beside .field-col { width: 5.5rem; color: var(--text-dim); font-weight: var(--weight-medium); }
.beside .before { background: color-mix(in srgb, var(--danger) 6%, transparent); }
.beside .after { background: color-mix(in srgb, var(--ok) 8%, transparent); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (max-width: 480px) {
  .beside table, .beside thead, .beside tbody, .beside tr, .beside th, .beside td { display: block; width: auto; }
  .beside thead { display: none; }
  .beside .before::before { content: 'Now: '; color: var(--text-dim); }
  .beside .after::before { content: 'Found: '; color: var(--text-dim); }
}
.flag { min-width: 0; }
.diff { max-height: 160px; margin: var(--space-2) 0 0; padding: var(--space-2); overflow: auto; border-radius: var(--radius); background: var(--surface-2, var(--bg)); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); justify-content: flex-end; padding-top: var(--space-2); }
@media (max-width: 480px) {
  .actions { justify-content: stretch; }
  .actions > * { flex: 1 1 100%; }
}
</style>
